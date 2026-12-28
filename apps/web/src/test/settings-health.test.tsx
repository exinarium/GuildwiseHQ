import type { HealthComputer, OrgHealthResponse, PreflightCheck } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHealthLines, fixFor, offlineSpan, whatWaits } from '../components/health/lines.ts';
import { reconnectStep, SettingsComputers } from '../pages/settings/SettingsComputers.tsx';
import { SETTINGS_NAV, SettingsLayout } from '../pages/settings/SettingsLayout.tsx';
import { SettingsOverview } from '../pages/settings/SettingsOverview.tsx';
import { LiveSocket } from '../ws/socket.ts';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const ok = (id: string, title = id, detail = 'Fine.') => ({ id, title, detail, state: 'ok' as const });
const computer = (over: Partial<HealthComputer> = {}): HealthComputer => ({
  id: U(1),
  name: 'Studio',
  platform: 'linux',
  mine: true,
  canManage: true,
  ownerName: 'Mia',
  cloudKind: null,
  connected: true,
  lastSeenAt: iso(0),
  runnerVersion: '1.12.0',
  preflight: {
    checkedAt: iso(60_000),
    checks: [
      ok('sandbox', 'Sandbox'),
      ok('ai-runtime-sign-in', 'Claude Code'),
      ok('git-host-sign-in', 'Code hosting', 'GitHub connected.'),
      ok('docker-daemon'),
      ok('approval-passkey'),
    ],
  },
  preflightSupport: 'yes',
  check: { state: 'idle', requestedAt: null },
  agentsWorking: 2,
  agentCount: 3,
  waiting: null,
  ...over,
});
const data = (computers: HealthComputer[], phones = 1): OrgHealthResponse => ({
  computers,
  devices: { phones, watches: 0 },
});

describe('buildHealthLines', () => {
  it('gives the drawn lines in order, all green with no fix (s-01)', () => {
    const lines = buildHealthLines(data([computer()]), NOW);
    expect(lines.map((l) => l.title)).toEqual([
      'Computer',
      'AI account',
      'Code hosting',
      'Tools',
      'Phone and watch',
      'Approval passkey',
    ]);
    expect(lines.every((l) => l.tone === 'ok' && !l.fix)).toBe(true);
    expect(lines[0]?.detail).toBe('Studio online, private space ready');
    expect(lines[1]?.detail).toBe('Claude Code signed in');
    expect(lines[2]?.detail).toBe('GitHub connected, checked 1 minutes ago');
    expect(lines[5]?.detail).toBe('Created on Studio');
  });

  it('counts off (optional) records as nothing to do, and a warning as a waiting line, never failing', () => {
    const off = (id: string, title: string, detail: string) => ({
      id,
      title,
      detail,
      state: 'optional' as const,
    });
    const quiet = computer();
    quiet.preflight?.checks.splice(
      3,
      1,
      off('docker-daemon', 'Docker', 'Off: this runner does not use Docker.'),
      off('repos', 'Repositories', 'No projects yet.'),
      off('pinned-fetch', 'Pinned downloads', 'gpg is not installed.'),
    );
    const lines = buildHealthLines(data([quiet]), NOW);
    expect(lines.every((l) => l.tone === 'ok' && !l.fix)).toBe(true);
    const warned = computer();
    warned.preflight?.checks.push({ id: 'sealing-key', title: 'Sealing key', detail: 'x', state: 'warning' });
    const tones = buildHealthLines(data([warned]), NOW).map((l) => l.tone);
    expect(tones).toContain('waiting');
    expect(tones).not.toContain('failing');
  });

  it('gives a failing line exactly one fix (s-02)', () => {
    const c = computer();
    c.preflight?.checks.splice(2, 1, {
      id: 'git-host-sign-in',
      title: 'Code hosting',
      detail: 'Not signed in.',
      state: 'needs_you',
      fixId: 'connect-code-hosting',
    });
    const code = buildHealthLines(data([c]), NOW).find((l) => l.key === 'code');
    expect(code).toMatchObject({
      tone: 'failing',
      detail: 'Not connected',
      fix: { label: 'Connect', to: '/settings/code' },
    });
  });

  it('adds a line per offline computer with since when and what waits', () => {
    const off = computer({
      id: U(2),
      name: 'Build box',
      connected: false,
      lastSeenAt: iso(2 * 86_400_000),
      waiting: {
        agents: [{ id: U(3), name: 'Dana' }],
        cards: [],
        places: [
          {
            placeId: U(4),
            placeName: 'Staging',
            projectId: U(5),
            projectKey: 'SHOP',
            projectName: 'Shop',
            production: false,
            environments: [{ env: 'staging', label: 'test site' }],
          },
        ],
      },
    });
    const line = buildHealthLines(data([computer(), off]), NOW).find((l) => l.key === `offline-${U(2)}`);
    expect(line).toMatchObject({
      title: 'Build box',
      detail: 'Offline for 2 days. 1 project release waits for it.',
      tone: 'failing',
      fix: { label: 'Fix', to: `/settings/computers#computer-${U(2)}` },
    });
  });

  it('shows the not-set-up words when there is no computer', () => {
    const lines = buildHealthLines(data([], 0), NOW);
    expect(lines.map((l) => [l.detail, l.fix?.label ?? null])).toEqual([
      ['No computer connected', 'Connect'],
      ['Not signed in', 'Sign in'],
      ['Not connected', 'Connect'],
      ['Installed when a project needs them', null],
      ['No phone yet. Decisions wait until you are at a computer.', 'Add'],
      ['Created when you connect a computer', null],
    ]);
  });

  it('says Checking… without a button while a computer has not reported', () => {
    const lines = buildHealthLines(
      data([computer({ preflight: null, check: { state: 'checking', requestedAt: iso(0) } })]),
      NOW,
    );
    const ai = lines.find((l) => l.key === 'ai');
    expect(ai).toMatchObject({ detail: 'Checking…', tone: 'waiting' });
    expect(ai?.fix).toBeUndefined();
  });

  it('asks to update a runner that cannot report, and to check again after a timeout', () => {
    const old = buildHealthLines(data([computer({ preflight: null, preflightSupport: 'unsupported' })]), NOW);
    expect(old.find((l) => l.key === `computer-${U(1)}`)).toMatchObject({
      detail: 'Studio cannot report its checks yet. Update Guildwise on it.',
      fix: { label: 'Update' },
    });
    const late = buildHealthLines(
      data([computer({ check: { state: 'timed_out', requestedAt: iso(300_000) } })]),
      NOW,
    );
    expect(late.find((l) => l.key === `computer-${U(1)}`)).toMatchObject({
      detail: 'Studio did not answer. Check again.',
      fix: { label: 'Check again' },
    });
  });

  it('maps every fix and phrases the waiting work', () => {
    expect(fixFor('free-disk-space', U(1)).to).toBe(`/settings/computers#computer-${U(1)}`);
    expect(fixFor('create-approval-passkey', U(1)).to).toBe(`/settings/computers/${U(1)}/approvals`);
    expect(fixFor('userns-bwrap', U(1))).toEqual({
      label: 'Fix',
      to: `/settings/computers#computer-${U(1)}`,
    });
    expect(fixFor('set-up-docker', U(1))).toEqual({
      label: 'Fix',
      to: `/settings/computers#computer-${U(1)}`,
    });
    expect(offlineSpan(iso(3 * 3_600_000), NOW)).toBe('3 hours');
    expect(offlineSpan(iso(60_000), NOW)).toBeNull();
    expect(whatWaits(computer({ waiting: { agents: [], cards: [], places: [] } }))).toBe(
      'Nothing waits for it.',
    );
    expect(reconnectStep({ platform: 'darwin', cloudKind: null })).toContain('com.guildwisehq.runner');
  });
});

const fetchMock = vi.fn();
let reply: OrgHealthResponse | 'fail' = data([computer()]);
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.includes('/org/health')) {
      if (reply === 'fail')
        return new Response(JSON.stringify({ error: { code: 'x', message: 'boom' } }), { status: 500 });
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/workstations'))
      return new Response(JSON.stringify({ workstations: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (u.includes('/move-targets'))
      return new Response(JSON.stringify({ workstations: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderAt(
  path: string,
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings" element={<SettingsLayout />}>
            <Route index element={<SettingsOverview />} />
            <Route path="computers" element={<SettingsComputers />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Settings overview screen', () => {
  it('shows the six sections in order and the green lines with chevrons only', async () => {
    reply = data([computer()]);
    renderAt('/settings');
    expect(SETTINGS_NAV.map((n) => n.label)).toEqual([
      'Overview',
      'Computers',
      'AI accounts',
      'Code hosting',
      'Tools',
      'Phones and watches',
      'Ada',
      'Organization',
    ]);
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('link', { name: /Computers/ })).toHaveAttribute(
      'href',
      '/settings/computers',
    );
    expect(screen.getByRole('heading', { name: 'Is everything working?' })).toBeInTheDocument();
    const lines = await screen.findByTestId('health-lines');
    expect(within(lines).getByRole('link', { name: 'Open Computer' })).toHaveAttribute(
      'href',
      '/settings/computers',
    );
    expect(within(screen.getByTestId('health-line-ai')).queryByRole('button')).toBeNull();
    expect(
      screen.getByText('This page replaces the Workstations box in the sidebar and the doctor command.'),
    ).toBeInTheDocument();
  });

  it('gives a failing line one fix and no chevron', async () => {
    reply = data([], 0);
    renderAt('/settings');
    const line = await screen.findByTestId('health-line-computer');
    expect(within(line).getAllByRole('link')).toHaveLength(1);
    expect(within(line).getByRole('link', { name: 'Connect' })).toBeInTheDocument();
  });

  it('says Could not check when the read fails', async () => {
    reply = 'fail';
    renderAt('/settings');
    expect(await screen.findByText('Could not check')).toBeInTheDocument();
  });
});

describe('Settings > Computers', () => {
  it('shows the empty card', async () => {
    reply = data([], 0);
    renderAt('/settings/computers');
    const empty = await screen.findByTestId('computers-empty');
    expect(empty).toHaveTextContent('No computer yet');
    expect(empty).toHaveTextContent('Agents need one to work on.');
    expect(within(empty).getByRole('button', { name: 'Connect this computer' })).toBeInTheDocument();
  });

  it('shows an offline computer with since when, its waiting work and Try to reconnect', async () => {
    reply = data([
      computer({
        connected: false,
        lastSeenAt: iso(2 * 86_400_000),
        waiting: {
          agents: [{ id: U(3), name: 'Dana' }],
          cards: [{ ref: 'SHOP-4', title: 'x', projectName: 'Shop' }],
          places: [],
        },
      }),
    ]);
    renderAt('/settings/computers');
    const panel = await screen.findByTestId(`offline-${U(1)}`);
    expect(panel).toHaveTextContent('The computer stopped answering on');
    expect(panel).toHaveTextContent('Most often it was restarted and Guildwise did not start again.');
    expect(panel).toHaveTextContent('1 card waits for it: SHOP-4.');
    expect(panel).toHaveTextContent('Dana work here.');
    expect(within(panel).getByRole('button', { name: 'Try to reconnect' })).toBeInTheDocument();
    await waitFor(() => expect(panel).toHaveTextContent('Connect another computer to move its work.'));
  });

  it("links a waiting release to its project's environments page, where it is moved", async () => {
    reply = data([
      computer({
        connected: false,
        lastSeenAt: iso(2 * 86_400_000),
        waiting: {
          agents: [],
          cards: [],
          places: [
            {
              placeId: U(4),
              placeName: 'Staging',
              projectId: U(5),
              projectKey: 'SHOP',
              projectName: 'Shop',
              production: false,
              environments: [{ env: 'staging', label: 'test site' }],
            },
          ],
        },
      }),
    ]);
    renderAt('/settings/computers');
    const panel = await screen.findByTestId(`offline-${U(1)}`);
    expect(panel).toHaveTextContent('Shop’s release to the test site waits for it.');
    expect(within(panel).getByRole('link', { name: 'Choose another computer' })).toHaveAttribute(
      'href',
      '/p/SHOP/environments',
    );
  });

  it('Move its work to <name> opens the existing move dialog with that computer chosen, and the line updates', async () => {
    const LAPTOP = U(9);
    const offline = computer({
      connected: false,
      lastSeenAt: iso(2 * 86_400_000),
      waiting: { agents: [{ id: U(3), name: 'Dana' }], cards: [], places: [] },
    });
    reply = data([offline]);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const moveResult = (dryRun: boolean) => ({
      dryRun,
      scope: 'all',
      source: { id: U(1), name: 'Studio', status: 'active', connected: false },
      target: { id: LAPTOP, name: 'Laptop' },
      moved: [{ agentId: U(3), name: 'Dana', releasedClaims: [] }],
      blocked: [],
    });
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/move-targets'))
        return json({
          current: { id: U(1), name: 'Studio', state: 'offline' },
          workstations: [
            {
              id: LAPTOP,
              name: 'Laptop',
              ownerUserId: U(7),
              ownerName: 'Mia',
              mine: true,
              connected: true,
              runtimes: [],
            },
          ],
        });
      if (u.includes('/move-agents/preview')) return json(moveResult(true));
      if (u.includes('/move-agents') && init?.method === 'POST') {
        reply = data([{ ...offline, agentCount: 0, waiting: { agents: [], cards: [], places: [] } }]);
        return json(moveResult(false));
      }
      return base?.(url, init) as Promise<Response>;
    });
    renderAt('/settings/computers');
    const panel = await screen.findByTestId(`offline-${U(1)}`);
    const move = await within(panel).findByRole('button', { name: 'Move its work to Laptop' });
    move.click();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Move to')).toHaveValue(LAPTOP);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes(`targetWorkstationId=${LAPTOP}`))).toBe(
        true,
      ),
    );
    (await within(dialog).findByRole('button', { name: 'Move 1 agent' })).click();
    expect(await within(dialog).findByTestId('move-all-result')).toHaveTextContent('1 moved to Laptop');
    const post = fetchMock.mock.calls.find(
      ([u, i]) => String(u).includes('/move-agents') && (i as RequestInit | undefined)?.method === 'POST',
    );
    expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toEqual({
      targetWorkstationId: LAPTOP,
    });
    await waitFor(() =>
      expect(screen.getByTestId(`offline-${U(1)}`)).not.toHaveTextContent('Dana work here.'),
    );
  });
});

describe('a new check report reaches the open page by itself', () => {
  const withAi = (ai: PreflightCheck) =>
    computer({
      preflight: {
        checkedAt: iso(0),
        checks: [ok('sandbox', 'Sandbox'), ai, ok('git-host-sign-in', 'Code hosting', 'GitHub connected.')],
      },
    });
  const signedOut = () =>
    withAi({
      id: 'ai-runtime-sign-in',
      title: 'Claude Code',
      detail: 'Not signed in.',
      state: 'needs_you',
      fixId: 'sign-in-ai',
    });
  const signedIn = () => withAi(ok('ai-runtime-sign-in', 'Claude Code', 'Signed in.'));
  const live = () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    return { qc, socket: new LiveSocket(qc) };
  };

  it('Overview: the AI line turns green after preflight.changed, with no reload', async () => {
    reply = data([signedOut()]);
    const { qc, socket } = live();
    renderAt('/settings', qc);
    await waitFor(() => expect(screen.getByTestId('health-line-ai')).toHaveTextContent('Not signed in'));
    reply = data([signedIn()]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() =>
      expect(screen.getByTestId('health-line-ai')).toHaveTextContent('Claude Code signed in'),
    );
  });

  it('Computers: the page takes the new report after preflight.changed, with no reload', async () => {
    reply = data([signedOut()]);
    const { qc, socket } = live();
    renderAt('/settings/computers', qc);
    await waitFor(() =>
      expect(
        qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers[0]?.preflight?.checks[1]?.state,
      ).toBe('needs_you'),
    );
    reply = data([signedIn()]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() =>
      expect(
        qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers[0]?.preflight?.checks[1]?.state,
      ).toBe('ok'),
    );
  });

  it('preflight.changed refetches only the health report', () => {
    const { qc, socket } = live();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    expect(spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey)).toEqual([['org-health']]);
  });
});
