import {
  type HealthComputer,
  type OrgHealthResponse,
  RUNNER_COMMAND_HELP,
  SAFETY_STATE_WORDS,
  type SafetyState,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeOf, SafetyChoice } from '../components/workstations/SafetyChoice.tsx';
import { SettingsComputers } from '../pages/settings/SettingsComputers.tsx';
import { SettingsLayout } from '../pages/settings/SettingsLayout.tsx';

const WS = '0192f3a0-0000-7000-8000-000000000001';
const ORG = '0192f3a0-0000-7000-8000-000000000009';
const STATE: SafetyState = {
  preset: 'strict',
  choiceOpen: false,
  canChange: 'passkey',
  settings: [
    { id: 'profile', value: 'Strict' },
    { id: 'helpers', value: 'Yes for 0 of 1', items: [{ key: ORG, name: 'Acme', on: false }] },
    { id: 'devopsRequests', value: 'Ask me first' },
    { id: 'docker', value: 'Its own private Docker' },
    { id: 'deploy', value: 'Ask me first' },
    { id: 'installScripts', value: 'No project yet', items: [] },
    { id: 'ytdlp', value: 'Set in the terminal' },
    { id: 'devopsInstall', value: 'No' },
    { id: 'toolInstall', value: 'No' },
    { id: 'hygiene', value: 'Yes' },
    { id: 'ceiling', value: 'Docker Yes, internet No' },
    { id: 'e2eBrowser', value: 'Set in the terminal' },
  ],
  switches: {
    devopsRequests: 'ask',
    deploy: 'ask',
    devopsInstall: false,
    toolInstall: false,
    hygiene: 'run',
    ceilingDocker: true,
    containerEgress: false,
  },
};

const computer = (over: Partial<HealthComputer> = {}): HealthComputer => ({
  id: WS,
  name: 'devbox',
  platform: 'linux',
  mine: true,
  canManage: true,
  ownerName: 'Mia',
  cloudKind: null,
  connected: true,
  lastSeenAt: new Date().toISOString(),
  runnerVersion: '1.12.0',
  preflight: null,
  preflightSupport: 'yes',
  check: { state: 'idle', requestedAt: null },
  agentsWorking: 0,
  agentCount: 0,
  waiting: null,
  ...over,
});
let health: OrgHealthResponse = { computers: [computer()], devices: { phones: 0, watches: 0 } };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn();
let safety: { state: SafetyState | null; request: unknown };
/** The workstation list (what each computer reported about its runner command); empty: the command is unknown. */
let workstations: unknown[] = [];
const UNKNOWN_SETUP = '<runner command> setup';
let post: () => Response;
const posts: unknown[] = [];
beforeEach(() => {
  safety = { state: STATE, request: null };
  workstations = [];
  health = { computers: [computer()], devices: { phones: 0, watches: 0 } };
  post = () => json({ id: '0192f3a0-0000-7000-8000-0000000000aa', commandId: 'c' }, 202);
  posts.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return post();
    }
    if (String(url).endsWith('/safety')) return json(safety);
    if (String(url).includes('/org/health')) return json(health);
    if (String(url).endsWith('/api/workstations')) return json({ workstations });
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (online = true) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}
    >
      <SafetyChoice workstationId={WS} name="devbox" online={online} />
    </QueryClientProvider>,
  );
const openSheet = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Safety settings' }));
  return screen.getByRole('dialog');
};
const askButton = (d: HTMLElement) =>
  within(d).getByRole('button', { name: SAFETY_STATE_WORDS.ask('devbox') }) as HTMLButtonElement;

describe('Settings, Computers: the safety settings of a computer', () => {
  it('shows the preset the computer reports and its twelve settings, read only until something is chosen', async () => {
    wrap();
    expect(await screen.findByText('Strict · 12 settings')).toBeTruthy();
    const d = await openSheet();
    expect(within(d).getAllByRole('row')).toHaveLength(12);
    expect(
      within(d)
        .getByRole('button', { name: /Balanced/ })
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      within(d)
        .getByRole('button', { name: /Strict/ })
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(askButton(d).disabled).toBe(true);
    // Docker, yt-dlp and the test browser only change in the terminal
    expect(within(d).getAllByText(SAFETY_STATE_WORDS.readOnly(UNKNOWN_SETUP))).toHaveLength(3);
    expect(posts).toHaveLength(0);
  });

  it('names the profile Balanced or Strict even when an older computer reports it as Standard', async () => {
    safety = {
      state: {
        ...STATE,
        preset: 'balanced',
        settings: STATE.settings.map((s) => (s.id === 'profile' ? { ...s, value: 'Standard' } : s)),
      },
      request: null,
    };
    wrap();
    const d = await openSheet();
    const profile = within(d).getAllByRole('row')[0] as HTMLElement;
    expect(profile).toHaveTextContent('Balanced');
    expect(profile).not.toHaveTextContent('Standard');
  });

  it('shows the empty state when the computer has not reported its settings', async () => {
    safety = { state: null, request: null };
    wrap();
    expect(await screen.findByText(SAFETY_STATE_WORDS.empty('devbox'))).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Safety settings' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('asks for the passkey with the clicked preset only after a click, then shows the waiting state', async () => {
    wrap();
    const d = await openSheet();
    await userEvent.click(within(d).getByRole('button', { name: /Balanced/ }));
    expect(askButton(d).disabled).toBe(false);
    safety = {
      state: STATE,
      request: {
        id: '0192f3a0-0000-7000-8000-0000000000aa',
        change: { kind: 'preset', preset: 'balanced' },
        status: 'sent',
        reason: null,
        createdAt: new Date().toISOString(),
      },
    };
    await userEvent.click(askButton(d));
    expect(posts).toEqual([{ kind: 'preset', preset: 'balanced' }]);
    expect(await within(d).findByTestId('safety-waiting')).toBeTruthy();
    // the computer has not answered: the values shown are still the reported ones
    expect(screen.getByText('Strict · 12 settings')).toBeTruthy();
  });

  it('sends an edited setting and an edited helper as one settings change', async () => {
    wrap();
    const d = await openSheet();
    await userEvent.selectOptions(within(d).getByLabelText(/Publishing your apps/), 'off');
    await userEvent.click(within(d).getByRole('checkbox', { name: 'Acme' }));
    await userEvent.click(askButton(d));
    expect(posts).toEqual([{ kind: 'settings', set: { deploy: 'off', helpers: { [ORG]: true } } }]);
  });

  it('a refused, cancelled or failed passkey shows the failed state and the values stay as reported', async () => {
    for (const status of ['refused', 'expired', 'stale', 'failed'] as const) {
      safety = {
        state: STATE,
        request: {
          id: '0192f3a0-0000-7000-8000-0000000000aa',
          change: { kind: 'preset', preset: 'balanced' },
          status,
          reason: null,
          createdAt: new Date().toISOString(),
        },
      };
      const v = wrap();
      const d = await openSheet();
      const failed = await within(d).findByTestId('safety-failed');
      expect(failed.textContent).toContain(SAFETY_STATE_WORDS.failedTitle);
      expect(failed.textContent).toContain(SAFETY_STATE_WORDS.reasons[status]);
      expect(screen.getByText('Strict · 12 settings')).toBeTruthy();
      v.unmount();
    }
  });

  it('shows the failed state when the server refuses the request, and nothing is claimed as changed', async () => {
    post = () =>
      json({ error: { code: 'workstation_offline', message: 'devbox is offline. Nothing changed.' } }, 409);
    wrap();
    const d = await openSheet();
    await userEvent.click(within(d).getByRole('button', { name: /Balanced/ }));
    await userEvent.click(askButton(d));
    await waitFor(() => expect(within(d).getByTestId('safety-failed')).toBeTruthy());
    expect(within(d).queryByText(SAFETY_STATE_WORDS.applied('devbox'))).toBeNull();
  });

  it('cannot ask while the computer is offline', async () => {
    wrap(false);
    const d = await openSheet();
    expect(within(d).getByText(SAFETY_STATE_WORDS.offline('devbox'))).toBeTruthy();
    expect((within(d).getByRole('button', { name: /Balanced/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(askButton(d).disabled).toBe(true);
  });

  it('without a passkey on the computer, points to the terminal and offers no ask button', async () => {
    safety = { state: { ...STATE, canChange: 'terminal' }, request: null };
    wrap();
    const d = await openSheet();
    expect(within(d).getByText(SAFETY_STATE_WORDS.terminalOnly('devbox', UNKNOWN_SETUP))).toBeTruthy();
    expect(within(d).queryByRole('button', { name: SAFETY_STATE_WORDS.ask('devbox') })).toBeNull();
  });

  const reported = (cli: string, shortCli: string | null) => ({
    id: WS,
    userId: ORG,
    name: 'devbox',
    connected: true,
    localAuthority: { localPolicy: true, setupPending: false, startupRefused: null, held: [], cli, shortCli },
  });

  it('a named runner with its short command: the terminal lines name that runner, not the default one', async () => {
    safety = { state: { ...STATE, canChange: 'terminal' }, request: null };
    workstations = [
      reported(
        'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner',
        'guildwise-runner-uat',
      ),
    ];
    wrap();
    const d = await openSheet();
    expect(
      await within(d).findByText(SAFETY_STATE_WORDS.terminalOnly('devbox', 'guildwise-runner-uat setup')),
    ).toBeTruthy();
    expect(within(d).getAllByText('Change it in the terminal: guildwise-runner-uat setup')).toHaveLength(3);
    expect(within(d).queryByTestId('safety-terminal-help')).toBeNull();
    expect(within(d).queryByTestId('safety-readonly-help')).toBeNull();
  });

  it('a Mac not updated by the installer yet: the full command with that runner user and its /var home', async () => {
    safety = { state: { ...STATE, canChange: 'terminal' }, request: null };
    const full = 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner';
    workstations = [reported(full, null)];
    wrap();
    const d = await openSheet();
    expect(await within(d).findByText(`Change it in the terminal on devbox: ${full} setup`)).toBeTruthy();
    expect(within(d).getAllByText(`Change it in the terminal: ${full} setup`)).toHaveLength(3);
  });

  it('an older runner that reported no command: the placeholder and the help line, never the bare program name', async () => {
    safety = { state: { ...STATE, canChange: 'terminal' }, request: null };
    workstations = [reported('guildwise-runner', null)];
    wrap();
    const d = await openSheet();
    expect(await within(d).findByTestId('safety-terminal-only')).toHaveTextContent(
      SAFETY_STATE_WORDS.terminalOnly('devbox', UNKNOWN_SETUP),
    );
    expect(within(d).getByTestId('safety-terminal-help')).toHaveTextContent(RUNNER_COMMAND_HELP);
    expect(within(d).getByTestId('safety-readonly-help')).toHaveTextContent(RUNNER_COMMAND_HELP);
    expect(d).not.toHaveTextContent(/: guildwise-runner setup/);
  });

  it('a click on the preset the computer already has, or an edit back to the same value, changes nothing', () => {
    expect(changeOf(STATE, 'strict', {})).toBeNull();
    expect(changeOf(STATE, null, { deploy: 'ask', helpers: { [ORG]: false } })).toBeNull();
  });
});

const renderComputers = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/settings/computers']}>
        <Routes>
          <Route path="/settings" element={<SettingsLayout />}>
            <Route path="computers" element={<SettingsComputers />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('Settings > Computers page (board s-03)', () => {
  it('shows "Careful by default" with the preset, and Safety settings opens the twelve settings', async () => {
    renderComputers();
    const card = await screen.findByTestId(`computer-${WS}`);
    const row = await within(card).findByTestId(`safety-preset-${WS}`);
    await waitFor(() => expect(row.textContent).toBe('Careful by defaultStrict · 12 settings'));
    await userEvent.click(within(card).getByRole('button', { name: 'Safety settings' }));
    const d = screen.getByRole('dialog');
    expect(within(d).getAllByRole('row')).toHaveLength(12);
    // nothing is chosen when the sheet opens, and nothing was asked
    for (const name of [/Balanced/, /Strict/])
      expect(within(d).getByRole('button', { name }).getAttribute('aria-pressed')).toBe('false');
    expect(posts).toHaveLength(0);
    // the old link to the approvals page is replaced by the sheet
    expect(within(card).queryByRole('link', { name: 'Safety settings' })).toBeNull();
  });

  it('shows the empty state while the computer has not reported its settings', async () => {
    safety = { state: null, request: null };
    renderComputers();
    const card = await screen.findByTestId(`computer-${WS}`);
    const row = await within(card).findByTestId(`safety-preset-${WS}`);
    await waitFor(() => expect(row.textContent).toContain(SAFETY_STATE_WORDS.empty('devbox')));
    await waitFor(() =>
      expect(
        (within(card).getByRole('button', { name: 'Safety settings' }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
  });

  it("someone else's computer keeps the link to its approvals and does not ask for its settings", async () => {
    health = { computers: [computer({ mine: false })], devices: { phones: 0, watches: 0 } };
    renderComputers();
    const card = await screen.findByTestId(`computer-${WS}`);
    expect(within(card).getByRole('link', { name: 'Safety settings' }).getAttribute('href')).toBe(
      `/settings/computers/${WS}/approvals`,
    );
    expect(within(card).queryByTestId(`safety-preset-${WS}`)).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/safety'))).toBe(false);
  });
});
