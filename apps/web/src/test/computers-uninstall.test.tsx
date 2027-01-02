import type { HealthComputer, OrgHealthResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminPath,
  personOk,
  runnerShapeOf,
  uninstallCommand,
} from '../components/workstations/uninstall-words.ts';
import { SettingsComputers } from '../pages/settings/SettingsComputers.tsx';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROOT = 'sudo /usr/local/lib/guildwise/guildwise-admin uninstall';
const UAT = 'sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall';
const WSL = 'wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall';

describe('uninstallCommand', () => {
  it('gives the tool path, --instance and the verb as guildwise-admin prints them', () => {
    expect(uninstallCommand({ system: 'linux', instance: null })).toBe(ROOT);
    expect(uninstallCommand({ system: 'macos', instance: null })).toBe(ROOT);
    expect(uninstallCommand({ system: 'windows', instance: null })).toBe(WSL);
    expect(uninstallCommand({ system: 'linux', instance: 'uat' })).toBe(UAT);
    expect(uninstallCommand({ system: 'macos', instance: 'uat' })).toBe(UAT);
    expect(uninstallCommand({ system: 'windows', instance: 'uat' })).toBe(
      'wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall',
    );
  });

  it('adds --dry-run at the end', () => {
    expect(uninstallCommand({ system: 'linux', instance: null, dryRun: true })).toBe(`${ROOT} --dry-run`);
    expect(uninstallCommand({ system: 'macos', instance: 'uat', dryRun: true })).toBe(`${UAT} --dry-run`);
    expect(uninstallCommand({ system: 'windows', instance: null, dryRun: true })).toBe(`${WSL} --dry-run`);
  });

  it('gives --user for a runner that works as the person, also in their own WSL distribution', () => {
    expect(uninstallCommand({ system: 'linux', instance: null, person: 'alice' })).toBe(
      `${ROOT} --user alice`,
    );
    expect(
      uninstallCommand({
        system: 'windows',
        instance: null,
        person: 'alice',
        distro: 'Ubuntu',
        dryRun: true,
      }),
    ).toBe(
      'wsl -d Ubuntu -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall --user alice --dry-run',
    );
  });

  it('refuses names guildwise-admin would refuse', () => {
    for (const bad of ['UAT', 'uat_1', '-x', 'a'.repeat(16), 'uat-', 'a b', 'x;rm'])
      expect(() => uninstallCommand({ system: 'linux', instance: bad }), bad).toThrow();
    for (const bad of ['root', 'guildwise-runner', 'guildwise-runner-uat', 'Alice', '', 'a;b'])
      expect(() => uninstallCommand({ system: 'linux', instance: null, person: bad }), bad).toThrow();
    expect(() => uninstallCommand({ system: 'linux', instance: 'uat', person: 'alice' })).toThrow();
    expect(personOk('alice')).toBe(true);
    expect(adminPath('uat')).toBe('/usr/local/lib/guildwise/uat/guildwise-admin');
  });

  it('falls back to the runner distribution for an unsafe distro name', () => {
    expect(uninstallCommand({ system: 'windows', instance: null, distro: 'x; rm' })).toBe(WSL);
  });
});

describe('runnerShapeOf', () => {
  it('reads the dedicated single runner and a named instance', () => {
    expect(
      runnerShapeOf(
        'linux',
        'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner',
      ),
    ).toEqual({
      system: 'linux',
      mode: 'dedicated',
      instance: null,
      person: null,
      distro: null,
      known: true,
      nativeWindows: false,
    });
    expect(
      runnerShapeOf(
        'darwin',
        'sudo -u guildwise-runner-uat -H /Users/guildwise-runner-uat/.local/bin/guildwise-runner',
      ),
    ).toMatchObject({ system: 'macos', mode: 'dedicated', instance: 'uat', known: true });
  });

  it('reads Windows from the WSL prefix, with the distribution and the runner user', () => {
    expect(
      runnerShapeOf(
        'linux',
        'wsl -d guildwise-runner -u guildwise-runner -- /home/guildwise-runner/.local/bin/guildwise-runner',
      ),
    ).toMatchObject({ system: 'windows', mode: 'dedicated', distro: 'guildwise-runner', instance: null });
    expect(runnerShapeOf('linux', 'wsl -d Ubuntu -- /home/alice/.local/bin/guildwise-runner')).toMatchObject({
      system: 'windows',
      mode: 'person',
      distro: 'Ubuntu',
      person: 'alice',
    });
  });

  it('reads an own-user runner and its user name from the path', () => {
    expect(runnerShapeOf('linux', '/home/alice/.local/bin/guildwise-runner')).toMatchObject({
      system: 'linux',
      mode: 'person',
      person: 'alice',
      known: true,
    });
    expect(runnerShapeOf('darwin', '/Users/bob/.local/bin/guildwise-runner')).toMatchObject({
      system: 'macos',
      mode: 'person',
      person: 'bob',
    });
    expect(runnerShapeOf('linux', 'guildwise-runner')).toMatchObject({ mode: 'person', person: null });
  });

  it('guesses from the platform without a valid prefix', () => {
    for (const cli of [null, undefined, '', 'rm -rf /', 'sudo -u root -H /bin/sh'])
      expect(runnerShapeOf('darwin', cli)).toMatchObject({
        system: 'macos',
        mode: 'dedicated',
        known: false,
      });
    expect(runnerShapeOf('win32', null)).toMatchObject({ system: 'windows', nativeWindows: true });
    expect(runnerShapeOf(null, null)).toMatchObject({ system: 'linux', nativeWindows: false });
  });
});

// ---------------------------------------------------------------- the page

const computer = (over: Partial<HealthComputer> = {}): HealthComputer => ({
  id: U(1),
  name: 'Studio',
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
const station = (id: string, cli: string | null) => ({
  id,
  userId: U(90),
  name: 'Studio',
  platform: 'linux',
  hostname: 'studio.lan',
  runnerVersion: '1.12.0',
  status: 'active',
  connected: true,
  lastSeenAt: '2026-12-16T10:00:00.000Z',
  runtimes: [],
  repos: [],
  pairedAt: '2026-12-01T10:00:00.000Z',
  shifts: { running: 0, limit: 4 },
  localAuthority: { localPolicy: true, setupPending: false, startupRefused: null, held: [], cli },
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const ME = {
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
  orgs: [{ id: U(80), name: 'Initech', role: 'owner', status: 'active' }],
  activeOrg: {
    id: U(80),
    name: 'Initech',
    role: 'owner',
    status: 'active',
    plan: 'founding',
    planName: 'Founding',
    features: {},
  },
  visibleProjectIds: [],
};
let health: OrgHealthResponse;
let stations: ReturnType<typeof station>[];
beforeEach(() => {
  health = { computers: [computer()], devices: { phones: 0, watches: 0 } };
  stations = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/org/health')) return json(health);
      if (u.endsWith('/api/workstations')) return json({ workstations: stations });
      if (u.endsWith('/api/auth/me')) return json(ME);
      if (u.includes('/move-targets')) return json({ workstations: [] });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/settings/computers']}>
        <Routes>
          <Route path="/settings/computers" element={<SettingsComputers />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const id = U(1);
const commandText = () => screen.getByTestId(`uninstall-command-${id}`).textContent;

describe('Computers page: Remove Guildwise from this computer', () => {
  it('shows the Linux command with Copy, which copies exactly that text', async () => {
    const user = userEvent.setup();
    renderPage();
    const fold = await screen.findByTestId(`uninstall-${id}`);
    expect(within(fold).getByText('Remove Guildwise from this computer')).toBeInTheDocument();
    expect(screen.getByTestId(`uninstall-system-${id}-linux`)).toHaveAttribute('aria-pressed', 'true');
    expect(commandText()).toBe(ROOT);
    expect(screen.getByTestId(`uninstall-dry-run-${id}`)).toHaveTextContent(`${ROOT} --dry-run`);
    // user-event puts its own clipboard in place: read back what the button wrote
    await user.click(screen.getByTestId(`uninstall-copy-${id}`));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(ROOT));
    await user.click(screen.getByTestId(`uninstall-dry-run-copy-${id}`));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(`${ROOT} --dry-run`));
  });

  it('pre-selects macOS for a Mac', async () => {
    health = { ...health, computers: [computer({ platform: 'darwin' })] };
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    expect(screen.getByTestId(`uninstall-system-${id}-macos`)).toHaveAttribute('aria-pressed', 'true');
    expect(commandText()).toBe(ROOT);
    expect(screen.getByTestId(`uninstall-app-${id}`)).toHaveTextContent('Applications');
  });

  it('reads Windows (WSL) from your own computer and shows the Windows steps', async () => {
    stations = [
      station(
        id,
        'wsl -d guildwise-runner -u guildwise-runner -- /home/guildwise-runner/.local/bin/guildwise-runner',
      ),
    ];
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId(`uninstall-system-${id}-windows`)).toHaveAttribute('aria-pressed', 'true'),
    );
    expect(screen.getByText('Read from this computer.')).toBeInTheDocument();
    expect(commandText()).toBe(WSL);
    const steps = screen.getByTestId(`uninstall-windows-${id}`);
    expect(within(steps).getByTestId(`uninstall-unregister-${id}`)).toHaveTextContent(
      'wsl --unregister guildwise-runner',
    );
    expect(steps).toHaveTextContent('Guildwise HQ runner');
    expect(steps).toHaveTextContent('vmIdleTimeout=-1');
    expect(screen.getByTestId(`uninstall-notes-${id}`)).toHaveTextContent('Guildwise’s own Linux');
    expect(screen.getByTestId(`uninstall-app-${id}`)).toHaveTextContent('Installed apps');
  });

  it('gives the same Windows command when Windows is picked by hand', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    expect(screen.queryByTestId(`uninstall-windows-${id}`)).toBeNull();
    await user.click(screen.getByTestId(`uninstall-system-${id}-windows`));
    expect(commandText()).toBe(WSL);
    expect(screen.getByTestId(`uninstall-windows-${id}`)).toBeInTheDocument();
  });

  it('never offers to unregister your own WSL distribution', async () => {
    stations = [station(id, 'wsl -d Ubuntu -- /home/alice/.local/bin/guildwise-runner')];
    renderPage();
    await waitFor(() =>
      expect(commandText()).toBe(
        'wsl -d Ubuntu -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall --user alice',
      ),
    );
    expect(screen.queryByTestId(`uninstall-unregister-${id}`)).toBeNull();
    expect(screen.getByTestId(`uninstall-windows-${id}`)).toHaveTextContent(
      'Guildwise ran inside your Ubuntu',
    );
  });

  it('a named runner on Windows shares Guildwise’s own Linux: no unregister or task step, a note instead', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    await user.click(screen.getByTestId(`uninstall-system-${id}-windows`));
    expect(screen.getByTestId(`uninstall-unregister-${id}`)).toHaveTextContent(
      'wsl --unregister guildwise-runner',
    );
    expect(screen.getByTestId(`uninstall-windows-${id}`)).toHaveTextContent(
      'also any named install of the Guildwise app there',
    );
    await user.type(screen.getByTestId(`uninstall-instance-${id}`), 'uat');
    expect(screen.queryByTestId(`uninstall-unregister-${id}`)).toBeNull();
    expect(screen.queryByTestId(`uninstall-task-${id}`)).toBeNull();
    expect(screen.getByTestId(`uninstall-shared-${id}`)).toHaveTextContent(
      'Other installs of the Guildwise app on this PC',
    );
  });

  it('a runner that works as the person on Windows: no unregister, the task step stays', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    await user.click(screen.getByTestId(`uninstall-system-${id}-windows`));
    await user.click(screen.getByTestId(`uninstall-mode-${id}-person`));
    expect(screen.queryByTestId(`uninstall-unregister-${id}`)).toBeNull();
    expect(screen.getByTestId(`uninstall-task-${id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`uninstall-windows-${id}`)).toHaveTextContent(
      'Guildwise ran inside your Linux',
    );
  });

  it('reads a named runner from your own computer and fills in its name', async () => {
    stations = [
      station(id, 'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner'),
    ];
    renderPage();
    await waitFor(() => expect(commandText()).toBe(UAT));
    expect(screen.getByTestId(`uninstall-instance-${id}`)).toHaveValue('uat');
    expect(screen.getByTestId(`uninstall-dry-run-${id}`)).toHaveTextContent(`${UAT} --dry-run`);
  });

  it('builds the named runner command from a typed name, and refuses a bad one', async () => {
    const user = userEvent.setup();
    health = { ...health, computers: [computer({ mine: false, ownerName: 'Leo' })] };
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    await user.type(screen.getByTestId(`uninstall-instance-${id}`), 'uat');
    expect(commandText()).toBe(UAT);
    await user.clear(screen.getByTestId(`uninstall-instance-${id}`));
    await user.type(screen.getByTestId(`uninstall-instance-${id}`), 'UAT_1');
    expect(screen.getByRole('alert')).toHaveTextContent('Lowercase letters');
    expect(screen.queryByTestId(`uninstall-command-${id}`)).toBeNull();
    expect(screen.queryByTestId(`uninstall-copy-${id}`)).toBeNull();
  });

  it('reads an own-user runner and adds --user', async () => {
    stations = [station(id, '/home/alice/.local/bin/guildwise-runner')];
    renderPage();
    await waitFor(() => expect(commandText()).toBe(`${ROOT} --user alice`));
    expect(screen.getByTestId(`uninstall-mode-${id}-person`)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId(`uninstall-notes-${id}`)).toHaveTextContent('You and your home folder stay');
  });

  it('asks for the user name before it shows an own-user command', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    await user.click(screen.getByTestId(`uninstall-mode-${id}-person`));
    expect(screen.queryByTestId(`uninstall-command-${id}`)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await user.type(screen.getByTestId(`uninstall-person-${id}`), 'alice');
    expect(commandText()).toBe(`${ROOT} --user alice`);
  });

  it('says it needs the administrator password, lists first, --dry-run, and to retire it afterwards', async () => {
    renderPage();
    const fold = await screen.findByTestId(`uninstall-${id}`);
    expect(fold).toHaveTextContent('does not remove Guildwise from it');
    const notes = screen.getByTestId(`uninstall-notes-${id}`);
    expect(notes).toHaveTextContent('administrator password');
    expect(notes).toHaveTextContent('first lists what it removes');
    expect(notes).toHaveTextContent('UNINSTALL');
    expect(notes).toHaveTextContent('--dry-run');
    expect(notes).toHaveTextContent('LOSE WORK');
    expect(notes).toHaveTextContent('Docker Desktop');
    // Retire is on this page: the link goes to the computer's own card
    expect(within(notes).getByRole('link', { name: /Computers page/ })).toHaveAttribute(
      'href',
      `/settings/computers#computer-${id}`,
    );
    expect(within(fold).getByRole('link', { name: 'Read more' })).toHaveAttribute(
      'href',
      '/help/workstations-and-installer#uninstalling',
    );
  });

  it('shows how to remove the app for each system', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    const app = () => screen.getByTestId(`uninstall-app-${id}`);
    expect(app()).toHaveTextContent('sudo apt remove guildwise');
    await user.click(screen.getByTestId(`uninstall-system-${id}-macos`));
    expect(app()).toHaveTextContent('Applications');
    await user.click(screen.getByTestId(`uninstall-system-${id}-windows`));
    expect(app()).toHaveTextContent('Installed apps');
  });

  it('is there for an offline computer, not for one you cannot manage', async () => {
    health = {
      ...health,
      computers: [
        computer({ connected: false, lastSeenAt: '2026-01-01T00:00:00.000Z' }),
        computer({ id: U(2), name: 'Other', canManage: false }),
      ],
    };
    renderPage();
    await screen.findByTestId(`offline-${id}`);
    expect(screen.getByTestId(`uninstall-${id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`uninstall-${U(2)}`)).toBeNull();
  });

  it('shows only the app steps on Windows itself, and no command for a codespace', async () => {
    health = {
      ...health,
      computers: [
        computer({ platform: 'win32' }),
        computer({ id: U(3), name: 'Space', cloudKind: 'codespaces' }),
      ],
    };
    renderPage();
    await screen.findByTestId(`uninstall-${id}`);
    expect(screen.getByTestId(`uninstall-native-${id}`)).toHaveTextContent(
      'Guildwise runs on Windows itself',
    );
    expect(screen.queryByTestId(`uninstall-command-${id}`)).toBeNull();
    expect(screen.getByTestId(`uninstall-app-${id}`)).toHaveTextContent('Installed apps');
    expect(screen.getByTestId(`uninstall-codespace-${U(3)}`)).toHaveTextContent('Delete the codespace');
    expect(screen.queryByTestId(`uninstall-command-${U(3)}`)).toBeNull();
  });
});
