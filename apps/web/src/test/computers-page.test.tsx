import type { HealthComputer, OrgHealthResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noChecksLine } from '../components/health/ComputerHealth.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { SettingsComputers } from '../pages/settings/SettingsComputers.tsx';

/** The one Computers page (Settings > Computers): own computers with every action, others from the health report. */
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MINE = U(1);
const THEIRS = U(2);
const NOW = Date.now();
const iso = (ms: number) => new Date(NOW + ms).toISOString();

const computer = (over: Partial<HealthComputer> = {}): HealthComputer => ({
  id: MINE,
  name: 'Studio',
  platform: 'linux',
  mine: true,
  canManage: true,
  ownerName: 'Alice',
  cloudKind: null,
  connected: true,
  lastSeenAt: iso(0),
  runnerVersion: '1.12.0',
  preflight: null,
  preflightSupport: 'yes',
  check: { state: 'idle', requestedAt: null },
  checksExpectedAt: iso(60_000),
  agentsWorking: 0,
  agentCount: 0,
  waiting: null,
  ...over,
});
const station = (id: string, name: string) => ({
  id,
  userId: U(90),
  name,
  platform: 'linux',
  hostname: `${name}.lan`,
  runnerVersion: '1.12.0',
  status: 'active',
  connected: true,
  lastSeenAt: iso(0),
  runtimes: [],
  repos: [],
  pairedAt: '2026-12-01T10:00:00.000Z',
  shifts: { running: 0, limit: 4 },
});
const me = (role: string) => ({
  user: {
    id: U(90),
    email: 'alice@example.test',
    displayName: 'Alice',
    role: 'member',
    status: 'active',
    createdAt: '2026-12-01T10:00:00.000Z',
    lastLoginAt: null,
  },
  isAdmin: false,
  orgs: [{ id: U(80), name: 'Initech', role, status: 'active' }],
  activeOrg: {
    id: U(80),
    name: 'Initech',
    role,
    status: 'active',
    plan: 'founding',
    planName: 'Founding',
    features: {},
  },
  visibleProjectIds: [],
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
let role: string;
let health: OrgHealthResponse;
beforeEach(() => {
  role = 'owner';
  health = {
    computers: [
      computer(),
      computer({ id: THEIRS, name: 'Leo PC', mine: false, canManage: true, ownerName: 'Leo' }),
    ],
    devices: { phones: 0, watches: 0 },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/org/health')) return json(health);
      if (u.endsWith('/api/workstations')) return json({ workstations: [station(MINE, 'Studio')] });
      if (u.endsWith('/api/auth/me')) return json(me(role));
      if (u.includes('/move-targets')) return json({ workstations: [] });
      if (u.includes('/agents/workstations')) return json({ workstations: [] });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  const l = useLocation();
  return <p data-testid="where">{`${l.pathname}${l.search}${l.hash}`}</p>;
}

function renderPage(at = '/settings/computers') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[at]}>
          <Routes>
            <Route path="/settings/computers" element={<SettingsComputers />} />
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Computers page (merged)', () => {
  it('shows your computer as the full card, with Retire, Unpair, details and its checks', async () => {
    renderPage();
    const card = await screen.findByTestId('workstation-Studio');
    expect(card).toHaveAttribute('id', `computer-${MINE}`);
    expect(within(card).getByRole('button', { name: 'Retire Studio' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Unpair Studio' })).toBeInTheDocument();
    expect(within(card).getByTestId('workstation-approvals')).toHaveAttribute(
      'href',
      `/settings/computers/${MINE}/approvals`,
    );
    expect(within(card).getByTestId('workstation-devops-log')).toHaveAttribute(
      'href',
      `/settings/computers/${MINE}/devops-log`,
    );
    expect(await within(card).findByTestId(`checks-none-${MINE}`)).toHaveTextContent(
      'Checks on this computer',
    );
    expect(within(card).getByTestId(`uninstall-${MINE}`)).toBeInTheDocument();
    await userEvent.setup().click(within(card).getByTestId('workstation-toggle'));
    expect(within(card).getByTestId('workstation-details')).toBeInTheDocument();
    // one way into the safety settings: the button, not a second fold in the details
    expect(within(card).queryByTestId('safety-fold')).toBeNull();
  });

  it('shows another member’s computer from the health report, with its checks and no Retire', async () => {
    renderPage();
    const other = await screen.findByTestId(`computer-${THEIRS}`);
    expect(other).toHaveTextContent('Leo PC');
    expect(within(other).getByTestId(`checks-none-${THEIRS}`)).toBeInTheDocument();
    expect(within(other).queryByRole('button', { name: /Retire/ })).toBeNull();
    expect(within(other).getByRole('link', { name: 'Safety settings' })).toHaveAttribute(
      'href',
      `/settings/computers/${THEIRS}/approvals`,
    );
  });

  it('a member: no Retire on their own computer, no uninstall panel on a computer they cannot manage', async () => {
    role = 'member';
    health = {
      ...health,
      computers: [
        computer(),
        computer({ id: THEIRS, name: 'Leo PC', mine: false, canManage: false, ownerName: 'Leo' }),
      ],
    };
    renderPage();
    const card = await screen.findByTestId('workstation-Studio');
    expect(await within(card).findByRole('button', { name: 'Unpair Studio' })).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Retire Studio' })).toBeNull();
    const other = await screen.findByTestId(`computer-${THEIRS}`);
    expect(within(other).queryByTestId(`uninstall-${THEIRS}`)).toBeNull();
    expect(within(other).queryByRole('link', { name: 'Safety settings' })).toBeNull();
  });

  it('opens the add wizard on ?add=1, and has Pair with a code', async () => {
    renderPage('/settings/computers?add=1');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Pair with a code', hidden: true }).length).toBeGreaterThan(
      0,
    );
  });

  it('opens the card named by ?open=', async () => {
    renderPage(`/settings/computers?open=${MINE}`);
    const card = await screen.findByTestId('workstation-Studio');
    expect(await within(card).findByTestId('workstation-details')).toBeInTheDocument();
  });

  it('lists the checks that arrived, and when the next ones are due', async () => {
    health = {
      ...health,
      computers: [
        computer({
          preflight: {
            checkedAt: iso(-60_000),
            checks: [{ id: 'sandbox', title: 'Sandbox', state: 'ok', detail: 'bubblewrap' }],
          } as HealthComputer['preflight'],
          checksExpectedAt: iso(6 * 3_600_000),
        }),
      ],
    };
    renderPage();
    const checks = await screen.findByTestId(`checks-${MINE}`);
    expect(checks).toHaveTextContent('Sandbox');
    expect(checks).toHaveTextContent('Next checks around');
    expect(screen.queryByTestId(`checks-none-${MINE}`)).toBeNull();
  });
});

describe('Checks on this computer, while none have arrived', () => {
  const at = (c: HealthComputer) => noChecksLine(c, NOW).text;

  it('says the runner is too old to send them', () => {
    expect(at(computer({ preflightSupport: 'unsupported' }))).toBe(
      'No checks have arrived: Guildwise on Studio is too old to send them. Update it.',
    );
  });

  it('says they come about a minute after the computer connects', () => {
    const want = 'No checks have arrived yet. They come about a minute after Studio connects.';
    expect(at(computer({ connected: false, checksExpectedAt: null }))).toBe(want);
    expect(at(computer({ preflightSupport: 'unknown', checksExpectedAt: null }))).toBe(want);
  });

  it('says the computer is running them now and by when', () => {
    const c = computer({
      check: { state: 'checking', requestedAt: iso(-10_000) },
      checksExpectedAt: iso(110_000),
    });
    expect(at(c)).toMatch(/^No checks have arrived yet\. Studio is running them now; expected by .+\.$/);
  });

  it('says the computer did not answer when asked', () => {
    const c = computer({ check: { state: 'timed_out', requestedAt: iso(-600_000) } });
    expect(at(c)).toMatch(/^No checks have arrived yet\. Studio did not answer when asked at .+\.$/);
    expect(noChecksLine(c, NOW).overdue).toBe(true);
  });

  it('says when they are expected', () => {
    expect(at(computer({ checksExpectedAt: iso(60_000) }))).toMatch(
      /^No checks have arrived yet\. They are expected at .+\.$/,
    );
  });

  it('says they are overdue, with a way to check again from the overview', async () => {
    const c = computer({ checksExpectedAt: iso(-60_000) });
    expect(at(c)).toMatch(/^No checks have arrived yet\. They were expected at .+\.$/);
    health = { ...health, computers: [c] };
    renderPage();
    const line = await screen.findByTestId(`checks-none-${MINE}`);
    expect(
      within(line).getByRole('link', { name: 'Check again from the Settings overview.' }),
    ).toHaveAttribute('href', '/settings');
  });
});

describe('Computers page: the dot during the first install', () => {
  const stub = (over: { connected: boolean; lastSeenAt: string | null }) => {
    health = {
      computers: [computer({ ...over, pairedAt: iso(-5 * 60_000) })],
      devices: { phones: 0, watches: 0 },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/org/health')) return json(health);
        if (u.endsWith('/api/workstations'))
          return json({ workstations: [{ ...station(MINE, 'Studio'), ...over }] });
        if (u.endsWith('/api/auth/me')) return json(me(role));
        if (u.includes('/move-targets')) return json({ workstations: [] });
        if (u.includes('/agents/workstations')) return json({ workstations: [] });
        return json({});
      }),
    );
  };

  it('says Being set up on the card and on the dot, never Offline', async () => {
    stub({ connected: false, lastSeenAt: null });
    renderPage();
    const card = await screen.findByTestId('workstation-Studio');
    await within(card).findByTestId(`setting-up-${MINE}`);
    const dot = within(card).getByTestId('connection-dot');
    expect(dot).toHaveTextContent('Being set up');
    expect(dot).toHaveAttribute('data-connected', 'false');
    expect(card).not.toHaveTextContent('Offline');
  });

  it('still says Offline on the dot of a computer that went offline after its setup', async () => {
    stub({ connected: false, lastSeenAt: iso(-60 * 60_000) });
    renderPage();
    const card = await screen.findByTestId('workstation-Studio');
    expect(within(card).getByTestId('connection-dot')).toHaveTextContent('Offline');
    expect(within(card).queryByTestId(`setting-up-${MINE}`)).toBeNull();
  });
});
