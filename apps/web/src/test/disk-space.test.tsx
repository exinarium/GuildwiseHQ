import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { SettingsComputers as Workstations } from '../pages/settings/SettingsComputers.tsx';

// Low disk space on the Workstations page: the pause banner, the warning line and the owner's limits.

const GB = 1024 ** 3;
const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const disk = (over: Record<string, unknown> = {}) => ({
  state: 'ok',
  freeBytes: 40 * GB,
  warnBytes: 15 * GB,
  stopBytes: 5 * GB,
  resumeBytes: 6 * GB,
  measuredAt: '2026-12-23T10:00:00.000Z',
  readingFailed: false,
  setting: { warnGb: null, stopGb: null },
  supported: true,
  ...over,
});
const ws = (d: unknown) => ({
  id: ID(10),
  userId: ID(1),
  name: 'Desk',
  platform: 'linux',
  hostname: 'desk.lan',
  runnerVersion: '1.0.0',
  status: 'active',
  connected: true,
  lastSeenAt: '2026-10-06T10:00:00.000Z',
  runtimes: [],
  repos: [],
  pairedAt: '2026-10-01T10:00:00.000Z',
  shifts: {
    running: 1,
    limit: 4,
    setting: null,
    unlimited: false,
    platformCap: 16,
    runnerLimit: 4,
    supported: true,
  },
  ...(d === undefined ? {} : { disk: d }),
});

let current: unknown;
const puts: unknown[] = [];
beforeEach(() => {
  puts.length = 0;
  current = disk();
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (url === '/api/auth/me')
        return json({
          user: {
            id: ID(1),
            email: 'me@example.test',
            displayName: 'Me',
            role: 'admin',
            status: 'active',
            createdAt: '2026-10-01T10:00:00.000Z',
            lastLoginAt: null,
          },
          isAdmin: false,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (method === 'PUT' && url === `/api/workstations/${ID(10)}/disk-limits`) {
        puts.push(JSON.parse(String(init.body)));
        return json({});
      }
      if (url === '/api/workstations') return json({ workstations: [ws(current)] });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const renderPage = async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <Workstations />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  const desk = await screen.findByTestId('workstation-Desk');
  return { user, desk };
};

describe('low disk space on the Workstations page', () => {
  it('shows the pause with the free space and the stop limit', async () => {
    current = disk({ state: 'paused', freeBytes: 3.5 * GB });
    const { desk } = await renderPage();
    const banner = within(desk).getByTestId('workstation-disk-paused');
    expect(banner).toHaveTextContent(
      'Not starting new shifts: low disk space. 3.5 GB free, stop limit 5 GB.',
    );
    expect(banner).toHaveTextContent('start again by themselves at 6 GB');
  });

  it('shows a quiet warning line below the warning limit', async () => {
    current = disk({ state: 'warning', freeBytes: 12 * GB });
    const { desk } = await renderPage();
    expect(within(desk).getByTestId('workstation-disk-warning')).toHaveTextContent(
      '12 GB free, warning limit 15 GB',
    );
    expect(within(desk).queryByTestId('workstation-disk-paused')).toBeNull();
  });

  it('shows nothing when the disk is fine, unknown, or not reported (an older server)', async () => {
    for (const d of [disk(), disk({ state: 'unknown', freeBytes: null }), undefined]) {
      current = d;
      const { desk } = await renderPage();
      expect(within(desk).queryByTestId('workstation-disk-paused')).toBeNull();
      expect(within(desk).queryByTestId('workstation-disk-warning')).toBeNull();
      document.body.innerHTML = '';
    }
  });
});

describe('disk limits editor', () => {
  const open = async () => {
    const r = await renderPage();
    await r.user.click(within(r.desk).getByRole('button', { name: 'Show details of Desk' }));
    return { ...r, form: await within(r.desk).findByRole('form', { name: 'Disk limits of Desk' }) };
  };

  it('saves both limits', async () => {
    const { user, form } = await open();
    await user.type(within(form).getByLabelText('Warn below (GB)'), '20');
    await user.type(within(form).getByLabelText('Stop below (GB)'), '8');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toEqual([{ warnGb: 20, stopGb: 8 }]));
  });

  it('refuses a stop limit at or above the warning limit, and non-numbers', async () => {
    const { user, form } = await open();
    await user.type(within(form).getByLabelText('Stop below (GB)'), '15');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByTestId('computer-disk-limits-error')).toHaveTextContent(
      'The stop limit (15 GB) must be lower than the warning limit (15 GB).',
    );
    await user.clear(within(form).getByLabelText('Stop below (GB)'));
    await user.type(within(form).getByLabelText('Stop below (GB)'), 'abc');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(within(form).getByTestId('computer-disk-limits-error')).toHaveTextContent(
      'Limits must be numbers',
    );
    expect(puts).toEqual([]);
  });

  it('resets to the defaults', async () => {
    current = disk({ setting: { warnGb: 20, stopGb: 8 } });
    const { user, form } = await open();
    expect(within(form).getByLabelText('Warn below (GB)')).toHaveValue('20');
    await user.click(within(form).getByRole('button', { name: 'Use defaults' }));
    await waitFor(() => expect(puts).toEqual([{ warnGb: null, stopGb: null }]));
  });
});
