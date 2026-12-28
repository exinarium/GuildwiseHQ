import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepUpHost } from '../components/auth/StepUpDialog.tsx';
import { DesktopAppDownload, navigate } from '../components/workstations/DesktopAppDownload.tsx';

const ID = '0192f3a0-0000-7000-8000-000000000901';
const TOKEN = `gwpl_${'Qx7_-'.repeat(9)}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let available = true;
let status: Record<string, unknown>;
const visited: string[] = [];

const baseStatus = (over: Record<string, unknown> = {}) => ({
  id: ID,
  os: 'linux',
  state: 'waiting',
  result: null,
  expiresAt: '2026-12-17T09:30:00.000Z',
  workstationId: null,
  workstationName: null,
  steps: [],
  doctor: [],
  channel: 'desktop',
  downloadedAt: null,
  workstationConnected: false,
  ...over,
});

beforeEach(() => {
  available = true;
  visited.length = 0;
  status = baseStatus();
  vi.spyOn(navigate, 'to').mockImplementation((u: string) => {
    visited.push(u);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.startsWith('/api/desktop/release/'))
        return json(
          available
            ? { available: true, version: '0.2.0', size: 84_000_000, verified: true }
            : { available: false, version: null, size: null },
        );
      if ((init.method ?? 'GET') === 'POST' && url === '/api/workstations/desktop-links')
        return json(
          {
            id: ID,
            os: 'linux',
            expiresAt: '2026-12-17T09:30:00.000Z',
            downloadUrl: `https://hq.test/desktop/download/linux?token=${TOKEN}`,
            openUrl: `guildwise://connect?server=https%3A%2F%2Fhq.test&token=${TOKEN}`,
            release: { version: '0.2.0', size: 84_000_000 },
            code: { code: 'ABCD-EFGH', expiresAt: '2026-12-17T09:30:00.000Z' },
          },
          201,
        );
      if (url === `/api/workstations/installers/${ID}`) return json(status);
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DesktopAppDownload os="linux" onOsChange={() => {}} />
    </QueryClientProvider>,
  );

describe('the desktop app download', () => {
  it('shows the fr-03 card; Download and open mints a link and downloads, the token never in the page', async () => {
    const { container } = wrap();
    expect(await screen.findByText('Guildwise for Linux')).toBeTruthy();
    expect(screen.getByText('We think this computer runs Linux. 84 MB, signed by Guildwise.')).toBeTruthy();
    expect(screen.getByText('The download is tied to this sign-in. No code to copy.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Download and open' }));
    await screen.findByText('Waiting for the Guildwise app');
    expect(visited).toEqual([`https://hq.test/desktop/download/linux?token=${TOKEN}`]);
    expect(screen.getByText('This page follows along; you can close it.')).toBeTruthy();
    expect(screen.getByTestId('desktop-fallback').textContent).toContain('ABCD-EFGH');
    expect(container.innerHTML).not.toContain('gwpl_');
    await userEvent.click(screen.getByRole('button', { name: 'Open the Guildwise app' }));
    expect(visited[1]).toBe(`guildwise://connect?server=https%3A%2F%2Fhq.test&token=${TOKEN}`);
    expect(container.innerHTML).not.toContain('gwpl_');
  });

  it('turns to connected without a reload once the workstation connects', async () => {
    wrap();
    await userEvent.click(await screen.findByRole('button', { name: 'Download and open' }));
    await screen.findByText('Waiting for the Guildwise app');
    status = baseStatus({ state: 'paired', workstationName: 'desk', workstationId: ID });
    await screen.findByTestId('desktop-connecting', {}, { timeout: 4000 });
    status = baseStatus({
      state: 'paired',
      workstationName: 'desk',
      workstationId: ID,
      workstationConnected: true,
    });
    expect(await screen.findByText('desk is connected', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('Online')).toBeTruthy();
  });

  it('offers Download again when the link ran out', async () => {
    status = baseStatus({ state: 'expired' });
    wrap();
    await userEvent.click(await screen.findByRole('button', { name: 'Download and open' }));
    expect(await screen.findByText('This download link is older than 30 minutes.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download again' })).toBeTruthy();
  });

  it('a cancelled "Confirm it\'s you" shows no error and leaves the button usable (GWP-801)', async () => {
    const orig = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if ((init.method ?? 'GET') === 'POST' && url === '/api/workstations/desktop-links')
          return json(
            { error: { code: 'step_up_required', message: "confirm it's you", details: { method: 'totp' } } },
            403,
          );
        return orig(url, init);
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StepUpHost />
        <DesktopAppDownload os="linux" onOsChange={() => {}} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Download and open' }));
    await screen.findByText("Confirm it's you");
    await userEvent.click(
      within(screen.getByRole('dialog', { name: "Confirm it's you" })).getByRole('button', {
        name: 'Cancel',
      }),
    );
    await waitFor(() => expect(screen.queryByText("Confirm it's you")).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Download and open' })).toBeEnabled();
    expect(visited).toEqual([]);
  });

  it('is not shown when the server offers no desktop app', async () => {
    available = false;
    const { container } = wrap();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe('');
  });
});
