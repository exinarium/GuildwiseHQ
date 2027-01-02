import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepUpHost } from '../components/auth/StepUpDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { detectOs, guideSteps, whatItDoes } from '../lib/installer-guide.ts';
import { SettingsComputers as Workstations } from '../pages/settings/SettingsComputers.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let workstations: unknown[] = [];
let status: Record<string, unknown>;
let created: Array<{ os: string; name?: string }> = [];
// while true, the server asks for "Confirm it's you" before it makes an installer code
let needStepUp = false;
let probe: { search: string; navigationType: string } = { search: '', navigationType: '' };
const session = (os: string) => ({
  id: ID(900 + created.length),
  os,
  expiresAt: '2026-10-07T09:00:00.000Z',
  oneLiner:
    os === 'windows'
      ? "irm 'https://hq.test/install/tok123/install.ps1' | iex"
      : "curl -fsSL 'https://hq.test/install/tok123/install.sh' | bash",
  downloadUrl: `https://hq.test/install/tok123/install.${os === 'windows' ? 'ps1' : 'sh'}?download=1`,
  fileName: os === 'windows' ? 'install-guildwise-hq.ps1' : 'install-guildwise-hq.sh',
  release: { version: '0.1.0', sha256: 'a'.repeat(64), size: 1000 },
});
const baseStatus = (state: string) => ({
  id: ID(901),
  os: 'linux',
  state,
  result: null,
  expiresAt: '2026-10-07T09:00:00.000Z',
  workstationId: null,
  workstationName: null,
  steps: [],
  doctor: [],
});
const stepUpRequired = () =>
  json(
    { error: { code: 'step_up_required', message: "confirm it's you", details: { method: 'totp' } } },
    403,
  );

beforeEach(() => {
  created = [];
  workstations = [];
  needStepUp = false;
  probe = { search: '', navigationType: '' };
  status = baseStatus('waiting');
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)');
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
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
          isAdmin: true,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (url === '/api/workstations') return json({ workstations });
      if (method === 'POST' && url === '/api/auth/step-up') {
        needStepUp = false;
        return json({ ok: true });
      }
      if (method === 'POST' && url === '/api/workstations/installers') {
        const body = JSON.parse(String(init.body)) as { os: string; name?: string };
        created.push(body);
        if (needStepUp) return stepUpRequired();
        return json(session(body.os), 201);
      }
      if (url.startsWith('/api/workstations/installers/')) return json(status);
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Records where the router is, and how it got there (REPLACE, PUSH or POP). */
function LocationProbe() {
  const loc = useLocation();
  const type = useNavigationType();
  probe = { search: loc.search, navigationType: type };
  return null;
}

const wrap = (entries: string[] = ['/'], index = entries.length - 1) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={entries} initialIndex={index}>
          <StepUpHost />
          <LocationProbe />
          <Workstations />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

describe('Add a workstation wizard', () => {
  it('opens from the empty state, detects the system and shows the one-line command', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    expect(await screen.findByTestId('install-command')).toHaveTextContent(
      "curl -fsSL 'https://hq.test/install/tok123/install.sh' | bash",
    );
    expect(created).toEqual([{ os: 'linux' }]);
    expect(screen.getByTestId('os-linux')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('linux-flavours')).toBeInTheDocument();
    expect(screen.getByTestId('download-script')).toHaveAttribute(
      'href',
      'https://hq.test/install/tok123/install.sh?download=1',
    );
    expect(screen.getByTestId('download-script')).toHaveAttribute('download', 'install-guildwise-hq.sh');
    expect(screen.getByTestId('install-progress')).toHaveAttribute('data-state', 'waiting');
  });

  it('copies the command with a button', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');
    await user.click(screen.getByTestId('copy-install-command'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('changing the system makes a new session and a PowerShell command with the Windows steps', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-button'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');
    await user.click(screen.getByTestId('os-windows'));
    await waitFor(() =>
      expect(screen.getByTestId('install-command')).toHaveTextContent(
        "irm 'https://hq.test/install/tok123/install.ps1' | iex",
      ),
    );
    expect(created.map((c) => c.os)).toEqual(['linux', 'windows']);
    const steps = screen.getByTestId('install-steps');
    expect(within(steps).getByText(/Ubuntu name and password/)).toBeInTheDocument();
    expect(within(steps).getByText(/PowerShell/)).toBeInTheDocument();
    expect(screen.queryByTestId('linux-flavours')).toBeNull();
  });

  it('follows the install: paired, doctor checks streaming in, then done', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');

    status = {
      ...baseStatus('running'),
      steps: [{ step: 'installer', status: 'start', detail: 'linux', at: '2026-10-07T08:31:00.000Z' }],
    };
    await waitFor(
      () => expect(screen.getByTestId('install-progress')).toHaveAttribute('data-state', 'running'),
      { timeout: 5000 },
    );

    status = { ...baseStatus('paired'), workstationId: ID(5), workstationName: 'Desk' };
    await waitFor(() => expect(screen.getByTestId('stage-paired')).toHaveAttribute('data-done', 'true'), {
      timeout: 5000,
    });
    expect(screen.getByTestId('stage-paired')).toHaveTextContent('Paired as Desk');

    status = {
      ...baseStatus('checking'),
      workstationId: ID(5),
      workstationName: 'Desk',
      doctor: [
        { step: 'node', status: 'ok', detail: 'v22.23.2', at: '2026-10-07T08:32:00.000Z' },
        { step: 'docker', status: 'warn', detail: 'not found (optional)', at: '2026-10-07T08:32:01.000Z' },
      ],
    };
    const checks = await screen.findByTestId('doctor-checks', {}, { timeout: 5000 });
    expect(within(checks).getByTestId('doctor-node')).toHaveTextContent('v22.23.2');
    expect(within(checks).getByTestId('doctor-docker')).toHaveTextContent('warn');

    status = { ...status, state: 'done', result: 'success' };
    expect(await screen.findByTestId('install-success', {}, { timeout: 5000 })).toHaveTextContent(
      'Desk is connected',
    );
    expect(screen.getByTestId('stage-done')).toHaveAttribute('data-done', 'true');
    expect(screen.getByTestId('stage-checks')).toHaveAttribute('data-done', 'true');
  });

  it('a failed install links to help and Contact us', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');
    status = {
      ...baseStatus('done'),
      result: 'failed',
      steps: [
        {
          step: 'Downloading the runner',
          status: 'fail',
          detail: 'Could not download the runner',
          at: '2026-10-07T08:31:00.000Z',
        },
      ],
    };
    const box = await screen.findByTestId('install-failure', {}, { timeout: 5000 });
    expect(box).toHaveTextContent('Could not download the runner');
    expect(within(box).getByTestId('install-help')).toHaveAttribute('href', '/help/install-troubleshooting');
    // the open-source app has no Contact us form; the hosted build adds one (and its tests check the link)
    expect(within(box).queryByTestId('install-contact')).toBeNull();
  });

  it('an expired command asks for a new one', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');
    status = baseStatus('expired');
    expect(await screen.findByTestId('install-failure', {}, { timeout: 5000 })).toHaveTextContent('expired');
  });

  it('warns when the server has no runner release', async () => {
    const user = userEvent.setup();
    const orig = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/workstations/installers' && init?.method === 'POST')
          return json({ ...session('linux'), release: null }, 201);
        return orig(url, init);
      }),
    );
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    expect(await screen.findByTestId('no-release')).toBeInTheDocument();
  });

  it('keeps the manual pairing code path', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('pair-with-code'));
    expect(await screen.findByRole('button', { name: 'Generate pairing code' })).toBeInTheDocument();
  });
});

describe('Add a workstation: the code is asked for only on a click (GWP-801)', () => {
  it('opening /settings/computers?add=1 sends no code request and asks no two-factor question', async () => {
    wrap(['/settings/computers?add=1']);
    expect(await screen.findByTestId('add-workstation')).toBeInTheDocument();
    expect(screen.getByTestId('install-steps')).toBeInTheDocument();
    expect(screen.getByTestId('get-install-command')).toBeEnabled();
    await new Promise((r) => setTimeout(r, 50));
    expect(created).toEqual([]);
    expect(screen.queryByText("Confirm it's you")).toBeNull();
  });

  it('changing the system or where before the button sends no request', async () => {
    const user = userEvent.setup();
    wrap(['/settings/computers?add=1']);
    await screen.findByTestId('get-install-command');
    await user.click(screen.getByTestId('os-windows'));
    await user.click(screen.getByTestId('where-server'));
    await user.click(screen.getByTestId('os-macos'));
    await new Promise((r) => setTimeout(r, 50));
    expect(created).toEqual([]);
    expect(screen.queryByTestId('install-command')).toBeNull();
  });

  it('a click sends exactly one request, and the two-factor question then shows the command', async () => {
    const user = userEvent.setup();
    needStepUp = true;
    wrap(['/settings/computers?add=1']);
    await user.click(await screen.findByTestId('get-install-command'));
    expect(await screen.findByText("Confirm it's you")).toBeInTheDocument();
    expect(created).toHaveLength(1);
    await user.type(screen.getByLabelText('Code'), '123456');
    await user.click(screen.getByTestId('step-up-submit'));
    expect(await screen.findByTestId('install-command')).toHaveTextContent('install.sh');
    expect(created).toHaveLength(2);
  });

  it('cancelling the two-factor question returns to the same step with the button enabled and no error', async () => {
    const user = userEvent.setup();
    needStepUp = true;
    wrap(['/settings/computers?add=1']);
    const button = await screen.findByTestId('get-install-command');
    await user.click(button);
    await screen.findByText("Confirm it's you");
    await user.click(
      within(screen.getByRole('dialog', { name: "Confirm it's you" })).getByRole('button', {
        name: 'Cancel',
      }),
    );
    await waitFor(() => expect(screen.queryByText("Confirm it's you")).toBeNull());

    const wizard = screen.getByTestId('add-workstation');
    expect(wizard).toBeInTheDocument();
    expect(screen.getByTestId('install-steps')).toBeInTheDocument();
    expect(screen.getByTestId('get-install-command')).toBeEnabled();
    expect(screen.getByTestId('get-install-command')).toHaveAttribute('aria-busy', 'false');
    expect(within(wizard).queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('install-command')).toBeNull();
    expect(created).toHaveLength(1);

    // the button still works: a second click asks the question again
    await user.click(screen.getByTestId('get-install-command'));
    expect(await screen.findByText("Confirm it's you")).toBeInTheDocument();
    expect(created).toHaveLength(2);
  });

  it('closing the window removes add=1 from the address (replace), and a re-render at that address stays closed', async () => {
    const user = userEvent.setup();
    const view = wrap(['/start', '/settings/computers?add=1'], 1);
    await screen.findByTestId('add-workstation');
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(screen.queryByTestId('add-workstation')).toBeNull());
    expect(probe.search).toBe('');
    expect(probe.navigationType).toBe('REPLACE');

    // a reload at the address the window left behind: the window and the question stay closed
    view.unmount();
    wrap(['/settings/computers' + probe.search]);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('add-workstation')).toBeNull();
    expect(created).toEqual([]);
    expect(screen.queryByText("Confirm it's you")).toBeNull();
  });
});

describe('Add a workstation: the step the installer is really at', () => {
  let clock = 0;
  const step = (name: string, st: string, detail = '', extra: Record<string, unknown> = {}) => ({
    step: name,
    status: st,
    detail,
    at: new Date(Date.UTC(2026, 9, 7, 8, 30, clock++)).toISOString(),
    ...extra,
  });
  /** The reports of a Linux run up to the safety choice, in the installer's order. */
  const upToSafety = () => [
    step('installer', 'start', 'linux'),
    step('Pairing with Guildwise HQ', 'start'),
    step('Paired', 'ok', 'Desk'),
    step('Choosing your code folder', 'start'),
    step('Setting local permissions', 'start'),
  ];
  const paired = (steps: unknown[]) => ({
    ...baseStatus('paired'),
    workstationId: ID(5),
    workstationName: 'Desk',
    steps,
  });
  const open = async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByTestId('add-workstation-empty'));
    await user.click(await screen.findByTestId('get-install-command'));
    await screen.findByTestId('install-command');
  };
  const row = (name: string) =>
    within(screen.getByTestId('terminal-steps'))
      .getAllByTestId('terminal-step')
      .find((li) => li.getAttribute('data-step') === name);
  const busyRows = () =>
    within(screen.getByTestId('terminal-steps'))
      .getAllByTestId('terminal-step')
      .filter((li) => ['busy', 'waiting'].includes(li.getAttribute('data-state') ?? ''));

  beforeEach(() => {
    clock = 0;
  });

  it('(a) waiting on Connect your code: says so, highlights that step and not Health checks', async () => {
    status = paired([
      ...upToSafety(),
      step("Installing GitHub's sign-in tool", 'start'),
      step('Installing the PDF renderer', 'start'),
      step('Sign in to your AI', 'start'),
      step('Sign in to your AI', 'ok'),
      step('Connect your code', 'start'),
      step('Connect your code', 'waiting', "GitHub's sign-in code, then your approval in a browser", {
        limitSeconds: 30,
      }),
    ]);
    await open();
    const now = await screen.findByTestId('install-now', {}, { timeout: 5000 });
    expect(now).toHaveAttribute('data-state', 'waiting');
    expect(now).toHaveTextContent('Your terminal is waiting for you: connect your code');
    expect(now).toHaveTextContent(
      "Waiting for GitHub's sign-in code, then your approval in a browser (at most 30 seconds).",
    );
    expect(now).not.toHaveTextContent(/press/i);
    expect(row('Connect your code')).toHaveAttribute('aria-current', 'step');
    expect(row('Connect your code')).toHaveAttribute('data-state', 'waiting');
    expect(busyRows()).toHaveLength(1);
    expect(screen.getByTestId('stage-checks')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('stage-checks')).not.toHaveAttribute('data-done');
    expect(screen.getByTestId('stage-paired')).toHaveAttribute('data-done', 'true');
    expect(screen.getByTestId('stage-paired')).toHaveTextContent('Paired as Desk');
    expect(within(screen.getByLabelText('Progress')).queryByRole('status')).toBeNull();
  });

  it('(b) a skipped step shows Skipped and the next reported step is current', async () => {
    status = paired([
      ...upToSafety(),
      step('Connect your code', 'start'),
      step('Connect your code', 'waiting', "GitHub's sign-in code"),
      step('Connect your code', 'skipped', 'GitHub did not answer'),
      step('Starting the runner and checking everything', 'start'),
    ]);
    await open();
    await screen.findByTestId('terminal-steps', {}, { timeout: 5000 });
    const skipped = row('Connect your code');
    expect(skipped).toHaveAttribute('data-state', 'skipped');
    expect(skipped).toHaveTextContent('Skipped');
    expect(skipped).toHaveTextContent('GitHub did not answer');
    expect(skipped).not.toHaveAttribute('aria-current');
    expect(row('Starting the runner and checking everything')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByTestId('install-now')).toHaveTextContent(
      'Now on your computer: Starting the runner and checking everything',
    );
    expect(busyRows()).toHaveLength(1);
  });

  it('(c) Docker switched off shows Off, and the safety choice stays the current step', async () => {
    status = paired([...upToSafety(), step('Docker', 'off', '--docker none')]);
    await open();
    await screen.findByTestId('terminal-steps', {}, { timeout: 5000 });
    const docker = row('Docker');
    expect(docker).toHaveAttribute('data-state', 'off');
    expect(docker).toHaveTextContent('Off');
    expect(docker).toHaveTextContent('--docker none');
    expect(docker).not.toHaveAttribute('aria-current');
    expect(row('Setting local permissions')).toHaveAttribute('aria-current', 'step');
    expect(busyRows()).toHaveLength(1);
  });

  it('(d) the steps follow the installer order: safety choice after pairing, then the sign-ins', async () => {
    status = paired([
      ...upToSafety(),
      step("Installing GitHub's sign-in tool", 'start'),
      step('Installing the PDF renderer', 'start'),
      step('Sign in to your AI', 'start'),
      step('Connect your code', 'start'),
    ]);
    await open();
    await screen.findByTestId('terminal-steps', {}, { timeout: 5000 });
    const names = within(screen.getByTestId('terminal-steps'))
      .getAllByTestId('terminal-step')
      .map((li) => li.getAttribute('data-step'));
    expect(names).toEqual([
      'Pairing with Guildwise HQ',
      'Choosing your code folder',
      'Setting local permissions',
      "Installing GitHub's sign-in tool",
      'Installing the PDF renderer',
      'Sign in to your AI',
      'Connect your code',
    ]);
  });

  it('(e) an older installer: paired with no step reports shows nothing busy after pairing', async () => {
    status = paired([]);
    await open();
    await waitFor(
      () => expect(screen.getByTestId('install-progress')).toHaveAttribute('data-state', 'paired'),
      {
        timeout: 5000,
      },
    );
    expect(screen.getByTestId('stage-paired')).toHaveAttribute('data-done', 'true');
    for (const id of ['paired', 'checks', 'done'])
      expect(screen.getByTestId(`stage-${id}`)).not.toHaveAttribute('aria-current');
    expect(within(screen.getByLabelText('Progress')).queryByRole('status')).toBeNull();
    expect(screen.queryByTestId('install-now')).toBeNull();
    expect(screen.queryByTestId('terminal-steps')).toBeNull();
  });

  it('(e) an older installer with start/ok reports: only the reported step is busy', async () => {
    status = {
      ...baseStatus('running'),
      steps: [
        step('installer', 'start', 'linux'),
        step('Checking this computer', 'start'),
        step('Checking this computer', 'ok'),
        step('Downloading the runner', 'start'),
      ],
    };
    await open();
    await screen.findByTestId('terminal-steps', {}, { timeout: 5000 });
    expect(busyRows().map((li) => li.getAttribute('data-step'))).toEqual(['Downloading the runner']);
    expect(row('Checking this computer')).toHaveAttribute('data-state', 'done');
    for (const id of ['paired', 'checks', 'done'])
      expect(screen.getByTestId(`stage-${id}`)).not.toHaveAttribute('aria-current');
  });
});

describe('installer guide data', () => {
  it('detects the system from the browser', () => {
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' })).toBe(
      'windows',
    );
    expect(
      detectOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel' }),
    ).toBe('macos');
    expect(detectOs({ userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64)', platform: 'Linux x86_64' })).toBe(
      'linux',
    );
    expect(detectOs({ userAgent: 'x', platform: 'x', userAgentData: { platform: 'macOS' } })).toBe('macos');
  });

  it('has the command step for every system and says what it changes', () => {
    for (const os of ['windows', 'linux', 'macos'] as const) {
      expect(guideSteps(os).filter((s) => s.command)).toHaveLength(1);
      expect(whatItDoes(os).length).toBeGreaterThan(4);
    }
    expect(whatItDoes('windows').join(' ')).toMatch(/Guildwise HQ runner/);
    expect(whatItDoes('macos').join(' ')).toMatch(/launchd/);
    expect(whatItDoes('linux').join(' ')).toMatch(/systemd/);
  });
});
