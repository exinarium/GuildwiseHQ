import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { HealthComputer, OrgHealthResponse, PreflightCheck } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINUX_OWN_SERVICE, LINUX_SYSTEM_SERVICE, MAC_LABEL } from '../components/health/ComputerHealth.tsx';
import { CHECK_ANSWER_TIMEOUT_MS, resetCheckWatch } from '../components/health/checkRun.ts';
import { buildHealthLines, fixFor, offlineSpan, whatWaits } from '../components/health/lines.ts';
import { HEALTH_WORDS } from '../components/health/words.ts';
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

  it('never shows the sign-in check text on the code line: a plain sentence, no command', () => {
    const lineFor = (state: PreflightCheck['state']) => {
      const c = computer();
      c.preflight?.checks.splice(2, 1, {
        id: 'git-host-sign-in',
        title: 'Code hosting',
        detail: 'Run `gh auth login --web` (or `guildwise-runner git-connect github`) on this computer.',
        state,
      });
      return buildHealthLines(data([c]), NOW).find((l) => l.key === 'code')?.detail ?? '';
    };
    for (const state of ['failed', 'warning', 'waiting'] as const) {
      const detail = lineFor(state);
      expect(detail).not.toMatch(/`|gh |git-connect|guildwise-runner/);
    }
    expect(lineFor('failed')).toBe('A code host needs attention. Open Code hosting to see which one.');
    expect(lineFor('warning')).toBe('A code host needs attention. Open Code hosting to see which one.');
    expect(lineFor('waiting')).toBe('A code host could not be reached. It is checked again later.');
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

  it('a linked computer that never connected is being set up, not offline (no fix in the first 30 minutes)', () => {
    const c = computer({ name: 'Desk', connected: false, lastSeenAt: null, pairedAt: iso(5 * 60_000) });
    const lines = buildHealthLines(data([c]), NOW);
    expect(lines.find((l) => l.key === 'computer')).toEqual({
      key: 'computer',
      title: 'Computer',
      detail: 'Desk is being set up',
      tone: 'neutral',
      section: 'computers',
    });
    expect(lines.find((l) => l.key === `offline-${U(1)}`)).toBeUndefined();
    expect(lines.find((l) => l.key === `setting-up-${U(1)}`)).toEqual({
      key: `setting-up-${U(1)}`,
      title: 'Desk',
      detail: 'Being set up. It appears here as soon as the setup on that computer is finished.',
      tone: 'neutral',
      section: 'computers',
    });
  });

  it('after 30 minutes without a first connection the setup line asks to run the setup command again', () => {
    const c = computer({ connected: false, lastSeenAt: null, pairedAt: iso(45 * 60_000) });
    const line = buildHealthLines(data([c]), NOW).find((l) => l.key === `setting-up-${U(1)}`);
    expect(line).toMatchObject({
      detail: `${HEALTH_WORDS.settingUp} Still not here after 30 minutes? Run the setup command on that computer again.`,
      tone: 'waiting',
      fix: { label: 'Fix', to: `/settings/computers#computer-${U(1)}` },
    });
  });

  it('a computer that connected before and stopped answering stays offline', () => {
    const c = computer({ connected: false, lastSeenAt: iso(2 * 86_400_000), pairedAt: iso(3 * 86_400_000) });
    const lines = buildHealthLines(data([c]), NOW);
    expect(lines.find((l) => l.key === 'computer')?.detail).toBe('No computer connected');
    expect(lines.find((l) => l.key === `offline-${U(1)}`)?.tone).toBe('failing');
    expect(lines.find((l) => l.key === `setting-up-${U(1)}`)).toBeUndefined();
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

describe('the health words', () => {
  it('carry no design note about what the page replaces', () => {
    expect(Object.keys(HEALTH_WORDS)).not.toContain('footnote');
    expect(JSON.stringify(HEALTH_WORDS)).not.toMatch(/replaces the Computers box|doctor command/);
  });
});

describe('reconnectStep: the restart command that fits how the Guildwise app is installed', () => {
  const sys = (instance: string | null = null) => ({ kind: 'system' as const, instance });
  const own = { kind: 'own' as const, instance: null };
  const step = (platform: string | null, install: HealthComputer['install']) =>
    reconnectStep({ platform, cloudKind: null, install });

  it('Linux, its own user: the system service, with the name of a named install', () => {
    expect(step('linux', sys())).toBe('On the computer, run: sudo systemctl restart guildwise-runner');
    expect(step('linux', sys('uat'))).toBe(
      'On the computer, run: sudo systemctl restart guildwise-runner-uat',
    );
  });

  it('Linux, the person’s own account: the user service', () => {
    expect(step('linux', own)).toBe('On the computer, run: systemctl --user restart aom-runner');
  });

  it('Mac, its own user: the LaunchDaemon system/com.guildwisehq.runner[.name]', () => {
    expect(step('darwin', sys())).toBe(
      'On the Mac, run: sudo launchctl kickstart -k system/com.guildwisehq.runner',
    );
    expect(step('darwin', sys('uat'))).toBe(
      'On the Mac, run: sudo launchctl kickstart -k system/com.guildwisehq.runner.uat',
    );
  });

  it('Mac, the person’s own account: the gui domain', () => {
    expect(step('darwin', own)).toBe(
      'On the Mac, run: launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner',
    );
  });

  it('install not known: both forms, with one line that says which is which', () => {
    for (const install of [null, undefined]) {
      const linux = step('linux', install);
      expect(linux).toContain('sudo systemctl restart guildwise-runner');
      expect(linux).toContain('systemctl --user restart aom-runner');
      expect(linux).toMatch(/the usual install.*If the Guildwise app runs as your own user/);
      const mac = step('darwin', install);
      expect(mac).toContain('sudo launchctl kickstart -k system/com.guildwisehq.runner');
      expect(mac).toContain('launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner');
      expect(mac).toMatch(/the usual install.*If the Guildwise app runs as your own user/);
    }
  });

  it('system not known: both systems, both forms', () => {
    const s = step(null, null);
    expect(s).toContain('Linux: sudo systemctl restart guildwise-runner');
    expect(s).toContain('systemctl --user restart aom-runner');
    expect(s).toContain('Mac: sudo launchctl kickstart -k system/com.guildwisehq.runner');
    expect(s).toContain('gui/$(id -u)/com.guildwisehq.runner');
  });

  it('Windows and WSL: sign in to the PC; Codespaces: start it from Cloud computers', () => {
    expect(step('win32', null)).toBe('Sign in to the PC; Guildwise starts with it.');
    expect(step('linux', { kind: 'wsl', instance: null })).toBe(
      'Sign in to the PC; Guildwise starts with it.',
    );
    expect(reconnectStep({ platform: 'linux', cloudKind: 'codespaces', install: sys() })).toBe(
      'Start it again from Computers > Cloud computers.',
    );
  });

  it('the service names still match the installer templates', () => {
    const dir = resolve(__dirname, '../../../server/src/installer/templates');
    const common = readFileSync(resolve(dir, 'common.sh'), 'utf8');
    const linux = readFileSync(resolve(dir, 'linux.sh'), 'utf8');
    const macos = readFileSync(resolve(dir, 'macos.sh'), 'utf8');
    expect(common).toContain(`DEDICATED_SERVICE="${LINUX_SYSTEM_SERVICE}"`);
    expect(common).toContain('DEDICATED_USER="guildwise-runner-${OPT_INSTANCE}"');
    expect(common).toContain('DEDICATED_SERVICE="${DEDICATED_USER}"');
    expect(linux).toContain(`systemctl --user restart ${LINUX_OWN_SERVICE}`);
    expect(macos).toContain(`LABEL="${MAC_LABEL}"`);
    expect(macos).toContain('${LABEL}${OPT_INSTANCE:+.${OPT_INSTANCE}}');
    expect(macos).toContain('launchctl kickstart -k "system/$(dedicated_label)"');
    expect(macos).toContain('domain="gui/$(id -u)"');
  });
});

const fetchMock = vi.fn();
let reply: OrgHealthResponse | 'fail' = data([computer()]);
/** "Check again" (POST /org/health/check): its answer, how often it was sent, and what the server does on it. */
let checkReply: { requested: number; skipped: number } | 'fail' = { requested: 1, skipped: 0 };
let posts = 0;
let onCheck: (() => void) | undefined;
beforeEach(() => {
  checkReply = { requested: 1, skipped: 0 };
  posts = 0;
  onCheck = undefined;
  resetCheckWatch();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.includes('/org/health/check')) {
      posts++;
      onCheck?.();
      if (checkReply === 'fail')
        return new Response(JSON.stringify({ error: { code: 'x', message: 'boom' } }), { status: 500 });
      return new Response(JSON.stringify(checkReply), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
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
    expect(screen.queryByText(/replaces the Computers box/)).toBeNull();
    expect(screen.queryByText(/doctor command/)).toBeNull();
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

  it('shows a linked computer that never connected as being set up, without Try to reconnect, in the first 30 minutes', async () => {
    reply = data([
      computer({
        connected: false,
        lastSeenAt: null,
        pairedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      }),
    ]);
    renderAt('/settings/computers');
    const panel = await screen.findByTestId(`setting-up-${U(1)}`);
    expect(panel).toHaveTextContent(
      'Being set up. It appears here as soon as the setup on that computer is finished.',
    );
    expect(screen.queryByTestId(`setting-up-late-${U(1)}`)).toBeNull();
    expect(screen.queryByTestId(`offline-${U(1)}`)).toBeNull();
    expect(screen.queryByText(/stopped answering/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try to reconnect' })).toBeNull();
    const card = screen.getByTestId(`computer-${U(1)}`);
    expect(card).toHaveTextContent('Being set up');
    expect(card).not.toHaveTextContent('Offline');
    expect(card).not.toHaveTextContent('last seen never');
  });

  it('after 30 minutes the being-set-up computer asks to run the setup command again, still without a button', async () => {
    reply = data([
      computer({
        connected: false,
        lastSeenAt: null,
        pairedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      }),
    ]);
    renderAt('/settings/computers');
    const late = await screen.findByTestId(`setting-up-late-${U(1)}`);
    expect(late).toHaveTextContent(
      'Still not here after 30 minutes? Run the setup command on that computer again.',
    );
    expect(screen.queryByRole('button', { name: 'Try to reconnect' })).toBeNull();
    expect(screen.queryByTestId(`offline-${U(1)}`)).toBeNull();
  });

  it('the Settings overview says the computer is being set up instead of No computer connected', async () => {
    reply = data([
      computer({ name: 'Desk', connected: false, lastSeenAt: null, pairedAt: new Date().toISOString() }),
    ]);
    renderAt('/settings');
    expect(await screen.findByText('Desk is being set up')).toBeInTheDocument();
    expect(screen.queryByText('No computer connected')).toBeNull();
    expect(screen.queryByText(/^Offline/)).toBeNull();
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

describe('Check again waits for the answer', () => {
  const R = '00000000-0000-4000-8000-000000000201';
  const OTHER = '00000000-0000-4000-8000-000000000202';
  /** The computer after the server queued request R; `answer`: the id its last report answers. */
  const asked = (answer?: string, state: 'checking' | 'idle' = answer === R ? 'idle' : 'checking') =>
    computer({
      check: { state, requestedAt: new Date().toISOString(), requestId: R },
      preflight: {
        checkedAt: new Date().toISOString(),
        checks: [ok('sandbox', 'Sandbox'), ok('ai-runtime-sign-in', 'Claude Code'), ok('git-host-sign-in')],
        ...(answer ? { answersRequestId: answer } : {}),
      },
    });
  const live = () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    return { qc, socket: new LiveSocket(qc) };
  };
  const status = () => screen.getByTestId('check-status');
  const clickCheckAgain = () => fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

  afterEach(() => vi.useRealTimers());

  it('shows Checking at once and says Checked just now only when the answering report arrives', async () => {
    reply = data([computer()]);
    onCheck = () => {
      // a re-check after a sign-in arrives meanwhile: a newer report, but not the answer to R
      reply = data([asked(OTHER)]);
    };
    renderAt('/settings', live().qc);
    await screen.findByTestId('health-lines');
    expect(status()).toHaveAttribute('role', 'status');
    expect(status()).toHaveAttribute('aria-live', 'polite');
    expect(status()).toHaveTextContent('');

    clickCheckAgain();
    expect(status()).toHaveTextContent('Checking…');
    expect(screen.getByTestId('health-lines')).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/org/health')).length).toBeGreaterThan(
        1,
      ),
    );
    expect(status()).toHaveTextContent('Checking…');
    expect(screen.queryByText(/Checked \d+ things just now/)).toBeNull();
  });

  it('ends on the answer pushed by preflight.changed', async () => {
    reply = data([computer()]);
    onCheck = () => {
      reply = data([asked(OTHER)]);
    };
    const { qc, socket } = live();
    renderAt('/settings', qc);
    await screen.findByTestId('health-lines');
    clickCheckAgain();
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() =>
      expect(qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers[0]?.check.requestId).toBe(R),
    );
    expect(status()).toHaveTextContent('Checking…');

    reply = data([asked(R)]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() => expect(status()).toHaveTextContent(/Checked \d+ things just now/));
    expect(screen.getByTestId('health-lines')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('button', { name: 'Check again' })).not.toBeDisabled();
  });

  it('ignores more clicks while it checks', async () => {
    reply = data([computer()]);
    onCheck = () => {
      reply = data([asked()]);
    };
    renderAt('/settings', live().qc);
    await screen.findByTestId('health-lines');
    clickCheckAgain();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
    clickCheckAgain();
    await waitFor(() => expect(posts).toBe(1));
    clickCheckAgain();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(posts).toBe(1);
  });

  it('says the computer has not answered after the time-out, offers Try again, and a late answer still ends it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply = data([computer()]);
    onCheck = () => {
      reply = data([asked()]);
    };
    const { qc, socket } = live();
    renderAt('/settings', qc);
    await screen.findByTestId('health-lines');
    clickCheckAgain();
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() =>
      expect(qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers[0]?.check.requestId).toBe(R),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS - 1_000);
    });
    expect(status()).toHaveTextContent('Checking…');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await waitFor(() => expect(status()).toHaveTextContent('The computer has not answered yet.'));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByTestId(`health-line-computer-${U(1)}`)).toHaveTextContent(
      'Studio did not answer. Check again.',
    );
    expect(screen.queryByText(/Checked \d+ things just now/)).toBeNull();

    // the answer comes late: the page still takes it
    reply = data([asked(R)]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() => expect(status()).toHaveTextContent(/Checked \d+ things just now/));
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('Try again sends a new request and waits for its answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply = data([computer()]);
    onCheck = () => {
      reply = data([asked()]);
    };
    const { qc, socket } = live();
    renderAt('/settings', qc);
    await screen.findByTestId('health-lines');
    clickCheckAgain();
    await waitFor(() =>
      expect(qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers[0]?.check.requestId).toBe(R),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(status()).toHaveTextContent('Checking…');
    await waitFor(() => expect(posts).toBe(2));
    reply = data([asked(R)]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() => expect(status()).toHaveTextContent(/Checked \d+ things just now/));
  });

  it('says so when no computer could be asked, and when the request fails', async () => {
    reply = data([computer()]);
    checkReply = { requested: 0, skipped: 0 };
    renderAt('/settings', live().qc);
    await screen.findByTestId('health-lines');
    clickCheckAgain();
    await waitFor(() => expect(status()).toHaveTextContent('No computer is online to check.'));
    checkReply = 'fail';
    clickCheckAgain();
    await waitFor(() => expect(status()).toHaveTextContent('Could not check'));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText(/Checked \d+ things just now/)).toBeNull();
  });

  it('Computers: shows Checking on a computer that runs a check, then that it has not answered', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply = data([asked()]);
    renderAt('/settings/computers', live().qc);
    const indicator = await screen.findByTestId(`checks-checking-${U(1)}`);
    expect(indicator).toHaveAttribute('role', 'status');
    expect(indicator).toHaveTextContent('Checking…');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS);
    });
    await waitFor(() =>
      expect(screen.getByTestId(`checks-no-answer-${U(1)}`)).toHaveTextContent(
        'The computer has not answered yet.',
      ),
    );
    expect(screen.queryByTestId(`checks-checking-${U(1)}`)).toBeNull();
  });

  it('Computers: the indicator goes once the answering report arrives', async () => {
    reply = data([asked()]);
    const { qc, socket } = live();
    renderAt('/settings/computers', qc);
    await screen.findByTestId(`checks-checking-${U(1)}`);
    reply = data([asked(R)]);
    socket.handle({ type: 'preflight.changed', workstationId: U(1) });
    await waitFor(() => expect(screen.queryByTestId(`checks-checking-${U(1)}`)).toBeNull());
    expect(screen.queryByTestId(`checks-no-answer-${U(1)}`)).toBeNull();
  });
});
