import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsComputers as Workstations } from '../pages/settings/SettingsComputers.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ws = (n: number, name: string) => ({
  id: ID(n),
  userId: ID(1),
  name,
  platform: 'linux',
  hostname: `${name}.lan`,
  runnerVersion: '1.0.0',
  ...(name === 'Desk' ? { runnerBuild: 'a1b2c3d4', runnerBuiltAt: '2026-12-03T10:00:00.000Z' } : {}),
  status: 'active',
  connected: true,
  lastSeenAt: '2026-10-06T10:00:00.000Z',
  runtimes: [],
  repos: [{ projectRepoId: ID(50), localPath: '/home/me/toy', reportedAt: '2026-10-06T10:00:00.000Z' }],
  pairedAt: '2026-10-01T10:00:00.000Z',
  shifts: { running: 1, limit: 4 },
});

const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push(`${method} ${url}`);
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
          isAdmin: true,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (url === '/api/workstations') return json({ workstations: [ws(10, 'Desk'), ws(11, 'Laptop')] });
      if (url === `/api/workstations/${ID(10)}/unlink-impact`)
        return json({
          places: [
            {
              placeId: ID(60),
              placeName: 'Live site',
              kind: 'server',
              production: true,
              projectId: ID(61),
              projectName: 'Shop',
              environments: [{ env: 'production', label: 'Live site' }],
            },
            {
              placeId: ID(62),
              placeName: 'Test box',
              kind: 'computer',
              production: false,
              projectId: ID(61),
              projectName: 'Shop',
              environments: [],
            },
          ],
        });
      if (method === 'POST' && url.endsWith('/unlink')) return json({ ok: true });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (entry = '/workstations') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[entry]}>
        <Workstations />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('Workstations page', () => {
  it('shows the runner build next to the version, and the version alone when there is none', async () => {
    wrap();
    const desk = await screen.findByTestId('workstation-Desk');
    expect(desk).toHaveTextContent('Guildwise app 1.0.0 (build a1b2c3d4)');
    expect(within(screen.getByTestId('workstation-Laptop')).queryByText(/build/)).toBeNull();
    expect(screen.getByTestId('workstation-Laptop')).toHaveTextContent('Guildwise app 1.0.0');
  });

  it('is collapsed by default, expands per row and remembers it per user', async () => {
    const user = userEvent.setup();
    const first = wrap();
    const desk = await screen.findByTestId('workstation-Desk');
    expect(within(desk).queryByTestId('workstation-repos')).toBeNull();
    expect(within(screen.getByTestId('workstation-Laptop')).queryByTestId('workstation-repos')).toBeNull();
    await user.click(within(desk).getByRole('button', { name: 'Show details of Desk' }));
    expect(within(desk).getByTestId('workstation-repos')).toHaveTextContent('/home/me/toy');
    expect(within(screen.getByTestId('workstation-Laptop')).queryByTestId('workstation-repos')).toBeNull();
    first.unmount();

    // a new visit: Desk is still open, Laptop closed
    wrap();
    const again = await screen.findByTestId('workstation-Desk');
    await waitFor(() => expect(within(again).getByTestId('workstation-repos')).toBeInTheDocument());
    expect(within(screen.getByTestId('workstation-Laptop')).queryByTestId('workstation-repos')).toBeNull();
  });

  it('a ?devopsRequest link opens the workstation the request runs on, and only that one', async () => {
    const REQ = ID(70);
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== `/api/devops/requests/${REQ}`) return base(url, init);
      calls.push(`GET ${url}`);
      return json({ request: { id: REQ, workstationId: ID(11) }, messages: [], changes: [] });
    });
    wrap(`/workstations?devopsRequest=${REQ}`);
    const laptop = await screen.findByTestId('workstation-Laptop');
    await waitFor(() => expect(within(laptop).getByTestId('workstation-repos')).toBeInTheDocument());
    expect(within(screen.getByTestId('workstation-Desk')).queryByTestId('workstation-repos')).toBeNull();
    expect(calls.filter((c) => c === `GET /api/devops/requests/${REQ}`)).toHaveLength(1);
  });

  it('still works when storage is blocked', async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    wrap();
    const desk = await screen.findByTestId('workstation-Desk');
    await user.click(within(desk).getByRole('button', { name: 'Show details of Desk' }));
    expect(within(desk).getByTestId('workstation-repos')).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it('Unpair asks first, says what happens, then unpairs', async () => {
    const user = userEvent.setup();
    wrap();
    const desk = await screen.findByTestId('workstation-Desk');
    await user.click(within(desk).getByRole('button', { name: 'Unpair Desk' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Unpair Desk?');
    expect(dialog).toHaveTextContent('access key stops working');
    expect(dialog).toHaveTextContent('DevOps requests waiting for it fail');
    expect(within(dialog).getByTestId('unpair-uninstall-note')).toHaveTextContent(
      'does not remove Guildwise from the computer',
    );
    expect(within(dialog).getByRole('link', { name: /Settings > Computers/ })).toHaveAttribute(
      'href',
      `/settings/computers#computer-${ID(10)}`,
    );
    expect(calls.some((c) => c.endsWith('/unlink'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Unpair' }));
    await waitFor(() => expect(calls).toContain(`POST /api/workstations/${ID(10)}/unlink`));
  });

  it('Unpair lists the places and environments that will need another computer, and still unpairs', async () => {
    const user = userEvent.setup();
    wrap();
    const desk = await screen.findByTestId('workstation-Desk');
    await user.click(within(desk).getByRole('button', { name: 'Unpair Desk' }));
    const dialog = await screen.findByRole('dialog');
    const impact = await within(dialog).findByTestId('unpair-impact');
    expect(impact).toHaveTextContent('These will need another computer:');
    expect(within(impact).getByTestId('unpair-impact-Live site')).toHaveTextContent(
      'Live site (server, live) in Shop: Live site',
    );
    expect(within(impact).getByTestId('unpair-impact-Test box')).toHaveTextContent(
      'Test box (computer) in Shop',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Unpair' }));
    await waitFor(() => expect(calls).toContain(`POST /api/workstations/${ID(10)}/unlink`));
  });

  it('Unpair shows no list when nothing deploys from the computer', async () => {
    const user = userEvent.setup();
    wrap();
    const laptop = await screen.findByTestId('workstation-Laptop');
    await user.click(within(laptop).getByRole('button', { name: 'Unpair Laptop' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Unpair Laptop?');
    expect(within(dialog).queryByTestId('unpair-impact')).toBeNull();
  });
});
