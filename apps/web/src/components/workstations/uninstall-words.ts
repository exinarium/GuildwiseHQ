import { localCliOk } from '@aom/shared';

/**
 * The uninstall command (guildwise-admin uninstall, docs/RUNNER.md "Uninstalling a runner") as the Computers page shows
 * it, and the words around it. Every command string the page shows is built here, so it matches the tool in one place.
 */
export type UninstallSystem = 'linux' | 'macos' | 'windows';
/** dedicated: its own runner user (guildwise-runner[-<name>]); person: installed with --runner-user current. */
export type RunnerMode = 'dedicated' | 'person';

/** guildwise-admin's instance names (instanceLayout): lowercase letters, digits and inner dashes, at most 15. */
export const INSTANCE_RE = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/;
/** guildwise-admin's user names (checkUserName): the person a runner runs as, for --user. */
export const PERSON_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** The runner's own WSL distribution (windows.ps1 $DedicatedDistro, desktop elevate.ts WSL_DISTRO). */
export const RUNNER_DISTRO = 'guildwise-runner';
/** The Windows task that keeps the runner's distribution running (windows.ps1 $RunnerTaskName = "$AppName runner"). */
export const RUNNER_TASK = 'Guildwise HQ runner';
const ADMIN_DIR = '/usr/local/lib/guildwise';
const DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** The root-owned admin tool: the top-level copy, or a named instance's own copy. */
export function adminPath(instance: string | null): string {
  return instance ? `${ADMIN_DIR}/${instance}/guildwise-admin` : `${ADMIN_DIR}/guildwise-admin`;
}

/** Whether a person name may go into --user: guildwise-admin refuses root and the runner users. */
export function personOk(p: string): boolean {
  return PERSON_RE.test(p) && p !== 'root' && p !== 'guildwise-runner' && !p.startsWith('guildwise-runner-');
}

/** The uninstall command as guildwise-admin itself prints its commands (adminHint): tool path, --instance, verb. */
export function uninstallCommand(o: {
  system: UninstallSystem;
  instance: string | null;
  /** set: the runner works as this person (--user); never together with an instance. */
  person?: string | null;
  distro?: string | null;
  dryRun?: boolean;
}): string {
  if (o.instance !== null && !INSTANCE_RE.test(o.instance)) throw new Error('bad instance');
  if (o.person != null && (o.instance !== null || !personOk(o.person))) throw new Error('bad person');
  const distro = o.distro && DISTRO_RE.test(o.distro) ? o.distro : RUNNER_DISTRO;
  const tool = [adminPath(o.instance), ...(o.instance ? ['--instance', o.instance] : []), 'uninstall'];
  if (o.person) tool.push('--user', o.person);
  if (o.dryRun) tool.push('--dry-run');
  return (
    o.system === 'windows' ? ['wsl', '-d', distro, '-u', 'root', '--', ...tool] : ['sudo', ...tool]
  ).join(' ');
}

/** Removes the runner's own WSL distribution (Windows, after the uninstall). */
export const UNREGISTER_COMMAND = `wsl --unregister ${RUNNER_DISTRO}`;
/** Deletes the task that kept the runner's distribution running (Windows, PowerShell). */
export const TASK_COMMAND = `Unregister-ScheduledTask -TaskName "${RUNNER_TASK}" -Confirm:$false`;

export interface RunnerShape {
  system: UninstallSystem;
  mode: RunnerMode;
  instance: string | null;
  /** mode person: the person's user name when the command prefix shows it (/home/<u>/ or /Users/<u>/), else null. */
  person: string | null;
  distro: string | null;
  /** true: read from the runner's own command prefix; false: a guess from the platform. */
  known: boolean;
  /** platform win32 without WSL: Guildwise runs on Windows itself, only the app is removed. */
  nativeWindows: boolean;
}

const HOME_BIN_RE = /^\/(?:home|Users)\/([a-z_][a-z0-9_-]{0,31})\/\.local\/bin\/guildwise-runner$/;
const RUNNER_PREFIX = 'guildwise-runner-';

/** What the page knows about a computer's runner: from its command prefix (own, online) or else its platform. */
export function runnerShapeOf(platform: string | null, cli: string | null | undefined): RunnerShape {
  const guess: UninstallSystem = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';
  const nativeWindows = platform === 'win32';
  if (!cli || !localCliOk(cli))
    return {
      system: guess,
      mode: 'dedicated',
      instance: null,
      person: null,
      distro: null,
      known: false,
      nativeWindows,
    };
  const t = cli.split(' ');
  const wsl = t[0] === 'wsl';
  // the runner user: `sudo -u <user> -H <bin>` or `wsl -d <distro> -u <user> -- <bin>`; none: it runs as the person
  const user = t[0] === 'sudo' ? t[2] : wsl && t[3] === '-u' ? t[4] : undefined;
  const bin = t[t.length - 1] ?? '';
  const system: UninstallSystem = wsl ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const distro = wsl ? (t[2] ?? null) : null;
  const native = wsl ? false : nativeWindows;
  if (user === undefined) {
    const m = HOME_BIN_RE.exec(bin);
    const person = m?.[1] && personOk(m[1]) ? m[1] : null;
    return { system, mode: 'person', instance: null, person, distro, known: true, nativeWindows: native };
  }
  const name = user.startsWith(RUNNER_PREFIX) ? user.slice(RUNNER_PREFIX.length) : null;
  const instance = name !== null && INSTANCE_RE.test(name) ? name : null;
  return { system, mode: 'dedicated', instance, person: null, distro, known: true, nativeWindows: native };
}

export const SYSTEM_NAME: Record<UninstallSystem, string> = {
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows',
};

/** The steps that remove the Guildwise app itself, per system (electron-builder.yml: DMG, per-user NSIS, .deb/.rpm). */
export const APP_REMOVAL: Record<UninstallSystem, string[]> = {
  macos: [
    'Click the Guildwise item in the menu bar and choose Quit.',
    'In Finder, open Applications and drag Guildwise to the Bin.',
    'If Guildwise is still listed under System Settings > General > Login Items, remove it there.',
  ],
  windows: [
    'Right-click the Guildwise icon in the system tray and choose Quit.',
    'Open Settings > Apps > Installed apps (Apps & features on Windows 10), find Guildwise and choose Uninstall.',
  ],
  linux: [
    'Choose Quit in the Guildwise tray menu (or close the app).',
    'If you installed the .deb (Ubuntu, Debian), run sudo apt remove guildwise. If you installed the .rpm (Fedora), run sudo dnf remove guildwise.',
    'Delete ~/.config/autostart/guildwise.desktop so it no longer starts at login.',
  ],
};

export const UNINSTALL_WORDS = {
  summary: 'Remove Guildwise from this computer',
  lead: 'Unpairing or retiring a computer in Guildwise does not remove Guildwise from it. To remove it, run this on the computer itself.',
  system: 'System',
  known: 'Read from this computer.',
  runsAs: 'Runs as',
  dedicated: 'Its own user',
  person: 'My own user',
  instanceLabel: 'Install name (only if it was installed with --instance)',
  instanceRule: 'Lowercase letters, digits and inner dashes, at most 15 characters.',
  personLabel: 'Your user name on that computer',
  personRule: 'The user name you sign in with on that computer, in lowercase (not root).',
  dataDir: 'If you installed it with a different data folder, add --data-dir <that folder>.',
  runHere: (name: string) => `Run it in a terminal on ${name}:`,
  runVps: (name: string) => `Run it on ${name} over SSH:`,
  runWindows: (name: string) =>
    `Run it in PowerShell on ${name}, signed in as the Windows user who set up Guildwise:`,
  dryRun: 'To only see the list first:',
  copy: 'Copy',
  passwordUnix:
    'It asks for your administrator password. Agents and the Guildwise app’s private space cannot start it.',
  passwordWindows:
    'It runs as the administrator (root) inside Guildwise’s own Linux. Agents and the Guildwise app’s private space cannot start it.',
  listsFirst:
    'It first lists what it removes and what stays, then asks you to type UNINSTALL. With --dry-run it only shows the list and changes nothing.',
  localWork:
    'It warns by name about work that exists only on this computer: agents working now, commits not pushed and unsaved files. It stops unless you also type LOSE WORK.',
  stays:
    'Homebrew, Node, git, Docker Desktop, Claude Code and your other programs stay, and so do your own folders. Another named install of the Guildwise app on this computer is not touched.',
  staysPerson: 'You and your home folder stay; only the Guildwise app’s own files go.',
  retireBefore:
    'It stops Guildwise, tells Guildwise that the computer leaves and forgets the pairing, so the computer leaves Guildwise by itself. Retire it by hand only if the computer was offline or the server is older: then retire',
  retireAfter: 'on the Computers page, so its agents and cards move on.',
  again: 'Run it again if it was interrupted: it finishes what was left.',
  windowsAfter: 'When it has finished:',
  unregister: 'Remove Guildwise’s own Linux:',
  unregisterWarn:
    'This deletes everything still inside it, also any named install of the Guildwise app there. It never touches your other Linux systems in WSL.',
  ownDistro: (distro: string) => `Guildwise ran inside your ${distro}. It stays, without Guildwise.`,
  task: 'Delete the task that kept it running:',
  taskOr: `or delete ${RUNNER_TASK} in Task Scheduler.`,
  wslconfig:
    'If nothing else needs it, remove the line vmIdleTimeout=-1 from %USERPROFILE%\\.wslconfig (it keeps WSL running).',
  nativeWindows: 'Guildwise runs on Windows itself here. Remove the Guildwise app (below), then retire',
  codespaces: 'Delete the codespace on GitHub, then retire',
  onComputers: 'on the Computers page.',
  sharedWindows:
    'Other installs of the Guildwise app on this PC can share Guildwise’s own Linux and its start-up task: they stay. To remove them too, uninstall each one, then use the steps for the install without a name.',
  appTitle: 'Remove the Guildwise app',
  appFirst: 'Removing the app does not remove Guildwise from the computer: run the command above first.',
  readMore: 'Read more',
  /** The Unpair and Retire dialogs on the Computers page. */
  dialogNote: 'This does not remove Guildwise from the computer.',
  dialogLink: 'Settings > Computers shows the command that does.',
};
