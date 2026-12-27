# GWP-777: Computers page and help page show the uninstall command per system and how to remove the desktop app

Part 2/2 of "Uninstall" (Card 192). Web text only (`apps/web`). The command itself was built in GWP-776.
First read against `development` at 231f875eb (27 December 2026). Reviewed again against GWP-776 as landed (717ded846).

## Assumption review against GWP-776 as landed (717ded846)

Checked against `apps/runner/admin/guildwise-admin.cjs` (`uninstall`, `uninstallGuards`, `staysList`, `retireLines`,
`USAGE`, `main`), `apps/runner/test/admin-uninstall.test.ts`, `docs/RUNNER.md` "Uninstalling a runner",
`apps/server/src/installer/templates/windows.ps1` and `apps/runner/src/policy/local-command.ts`.

| # | assumption | result |
|---|---|---|
| 1 | `uninstall` verb, `--instance` and `--dry-run` parsed like the other options | **Holds.** `main` parses every option with `util.parseArgs` anywhere on the line. RUNNER.md writes `… uninstall --instance uat`. The tool's own `adminHint` writes `… --instance uat uninstall`. Both work. The web keeps the `adminHint` order. |
| 2 | A named instance uses its own tools copy | **Holds.** The top-level copy refuses `--instance`. An instance's copy refuses any other instance and manages its own instance even without the flag (RUNNER.md line 1270). |
| 3 | Windows: `wsl -d guildwise-runner -u root -- <tool> uninstall` from PowerShell **opened as administrator** | **Revised.** The command is right. RUNNER.md gives it without `--`, and both forms work. The "administrator PowerShell" part is wrong. `wsl -u root` needs no elevation. WSL distributions are registered **per Windows user**, so the command must run as the Windows user who set Guildwise up. If an elevated PowerShell belongs to another administrator account (an over-the-shoulder UAC prompt), it cannot see `guildwise-runner`, and the command fails. The guards that protect the command are root inside the distribution, no agent session, not the runner user and a terminal. The dedicated distribution also has no Windows interop, so agents cannot call `wsl.exe`. The Windows note changes (see the panel notes). |
| 4 | GWP-776 does not unregister the distribution or delete the task | **Holds, with one more step.** `staysList` on WSL says the distribution and its Windows task stay. RUNNER.md lists three follow-up steps: `wsl --unregister guildwise-runner`, delete the scheduled task, and remove the `vmIdleTimeout=-1` line from `%USERPROFILE%\.wslconfig` (`windows.ps1` writes it). The task's real name is **`Guildwise HQ runner`** (`$RunnerTaskName = "$AppName runner"`, with `$AppName = BRAND_NAME = 'Guildwise HQ'`). RUNNER.md says "Guildwise runner", which is wrong. The web uses `Guildwise HQ runner` and adds the `.wslconfig` step. Counted as revised because the Windows steps change. |
| 5 | The server is never told, the command always says to retire, and Retire is on the Workstations page | **Holds.** `retireLines` prints "Guildwise is not told: retire <label> on <server> in Guildwise (Computers page)" before and after the run. Retire is still only on `/workstations` (`SettingsComputers.tsx` has no Retire). The runner message and RUNNER.md line 1294 still say "Computers page". The web says "Workstations page" and puts the retire link inside the Computers page panel, so a person who follows the runner's words still gets there. Fixing the runner message is a backlog follow-up (code outside this card). The builder may fix RUNNER.md line 1294 and the task name on line 1286 (docs only). |
| 6 | Lists what it removes and what stays, typed confirmation, names local-only work, keeps general programs, safe to run again | **Holds.** The confirmation words are now known: `UNINSTALL`, plus `LOSE WORK` when local-only work was found. That work also covers deploys running and saved-work stashes. The command also needs a terminal (no confirmation without a TTY). The notes may name the words. That is wording only, not a change. |
| 7 | A runner that works as the person's own user is removed with the top-level command **without** extra flags | **Revised.** It needs `--user <person>` (and `--data-dir <dir>` only if it was installed with a non-default data folder). `--user` is refused together with `--instance`, and refused for `root` and for `guildwise-runner*` names. Without `--user`, the top-level command looks only for the dedicated `guildwise-runner`. If that runner is gone, it says "Nothing of runner guildwise-runner is left" and at best hints at `--user <you>`. `runnerShapeOf`, `uninstallCommand`, the panel and the help table get an "own user" shape (below). |

Revised: 3, 4, 7. Confirmed: 1, 2, 5, 6.

## The question

How should the Computers page and the help article show, for each computer, the exact `guildwise-admin uninstall`
command for its system (Linux, macOS, Windows with the runner's WSL distribution)? It needs `--instance <name>` for a
named runner and a copy button. It needs the notes: administrator password, the list comes first, `--dry-run`, and
unpairing alone does not remove anything. It needs to show how to remove the desktop app on each system, and an
"Uninstalling" help section linked from the Computers page help. Can all of that be done with web changes only?

## Findings

### 1. The command is not `sudo guildwise-admin uninstall`

`guildwise-admin` is not on the PATH. It lives in a root-owned folder, and each named instance has its own copy
(`docs/RUNNER.md`, "`guildwise-admin`" and "Two runners on one machine"; `instanceLayout` in
`apps/runner/admin/guildwise-admin.cjs`):

| runner | tools path |
|---|---|
| single runner, or a runner that works as you | `/usr/local/lib/guildwise/guildwise-admin` |
| instance `uat` | `/usr/local/lib/guildwise/uat/guildwise-admin` |

The tool prints its own commands as `sudo <adminPath> [--instance <name>] <args>` (`adminHint`). It parses options with
`util.parseArgs` and accepts them anywhere on the line, so `--dry-run` can come last. The top-level copy refuses
`--instance`, and an instance's copy refuses any other instance. So the web must show **the instance's own path together
with the flag**, never the top-level path with `--instance`.

The commands the web shows are therefore:

| system | command |
|---|---|
| Linux, macOS, single | `sudo /usr/local/lib/guildwise/guildwise-admin uninstall` |
| Linux, macOS, instance `uat` | `sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall` |
| Linux, macOS, runner works as the person `alice` | `sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user alice` |
| Windows (runner's own WSL distro) | `wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall` |
| Windows, terminal installer in the person's Ubuntu | `wsl -d Ubuntu -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall --user alice` (or `<name>/guildwise-admin --instance <name> uninstall` for a dedicated instance user there) |
| list only | the same command with ` --dry-run` at the end |

On Windows the desktop app already runs the admin tool this way: `wslRootCommand` in `apps/desktop/src/core/elevate.ts`
gives `wsl.exe -d guildwise-runner -u root -- <tool> …`, and `WSL_DISTRO = 'guildwise-runner'` matches
`$DedicatedDistro` in `windows.ps1`. The Card Brief's `sudo guildwise-admin uninstall` would fail with "command not
found", so it is corrected here.

### 2. The Computers page does not know the instance name or whether a computer runs WSL

`HealthComputer` (`packages/shared/src/api/health.ts`) is the data `SettingsComputers` uses. It carries `platform`,
`cloudKind`, `mine`, `canManage` and so on, but no instance name and no WSL flag. A runner inside WSL reports
`process.platform`, so its `platform` is `linux`. `win32` means a native Windows or office-only node. Nothing on the
server stores the instance name.

There is one signal the web can use. Each runner sends `hello.local.cli`, the start of its copy-paste commands. It is
rendered by `localCli` in `apps/runner/src/policy/local-command.ts`:

- `sudo -u guildwise-runner -H <path>`: dedicated user, single runner.
- `sudo -u guildwise-runner-uat -H <path>`: dedicated user, instance `uat`. The instance name is the user name without
  the `guildwise-runner-` prefix (`instanceLayout`: user `guildwise-runner-<name>`).
- `wsl -d <distro> -u <dedicated user> -- <path>`: Windows, dedicated runner user inside the WSL distribution `<distro>`.
- `wsl -d <distro> -- <path>`: Windows, the runner works as the distribution's own (person's) user.
- `<path>` alone: the runner works as the person's own user. `<path>` is `localBinPath(home)` =
  `<home>/.local/bin/guildwise-runner`, so for `/home/<user>/…` and `/Users/<user>/…` the person's user name is the
  folder name. The fallback `guildwise-runner` (`BARE_CLI`) gives no name.

The server passes this value to the web as `WorkstationDto.localAuthority.cli` (`localAuthorityDto` in
`apps/server/src/queries/misc.ts`). It is live only: null while the runner is offline. `GET /api/workstations` returns
it **only for the caller's own computers**. The shared grammar `localCliOk` (`packages/shared/src/security/local-steps.ts`,
exported from `@aom/shared`) validates it.

So the web can learn the exact system, instance and runner user of **your own online computers** without any server
change. For other computers, and for your own while offline, the page must let the person pick the system and type the
instance or user name.

### 3. Unpairing and retiring live on the Workstations page, and the server is never told

- **Unpair** (confirm dialog, `UnpairImpact`) and **Retire** (`RetireWorkstationDialog`) are on `/workstations`
  (`apps/web/src/pages/Workstations.tsx`), not on Settings > Computers.
- Ledger decision a581badb (CEO, GWP-776): the uninstall **cannot unpair on the server**. It forgets every pairing on
  the computer through the runner's own `unpair`. For every server, reachable or not, it prints "Guildwise is not told:
  retire <label> on <server> in Guildwise (Computers page)", and "Still to do: retire …" at the end. It must not suggest
  that the server was told, and GWP-777's docs must not promise a server-side "leave".

The web text therefore says: after the command, **always** retire the computer in Guildwise (Workstations > Retire).
That covers the card's "server could not be reached" case and the decision. The runner text still says "(Computers
page)". The panel lives on the Computers page and links to Workstations, so that wording still leads people to the right
place. Correcting the runner's message is a backlog follow-up.

### 4. Windows leaves things the Linux tool cannot remove from inside

On Windows the runner lives in its own WSL distribution (`guildwise-runner`). A scheduled task keeps it running: the task
is **`Guildwise HQ runner`** (`$RunnerTaskName = "$AppName runner"` in `windows.ps1`, `$AppName = 'Guildwise HQ'`). It is
registered for the person with `RunLevel Limited`, so the person can delete it without elevation. `windows.ps1` also
writes `vmIdleTimeout=-1` into `%USERPROFILE%\.wslconfig`. `guildwise-admin` runs inside the distribution, so it cannot
remove any of these. GWP-776 leaves all three and says so in its "Stays" list. After the uninstall the page lists these
plain Windows steps:

1. `wsl --unregister guildwise-runner`. Only for the runner's own distribution, and only after the uninstall finished,
   because it deletes everything still inside. Never shown for the person's own Ubuntu (the terminal installer's case).
2. Delete the scheduled task: `Unregister-ScheduledTask -TaskName "Guildwise HQ runner" -Confirm:$false` in PowerShell,
   or in Task Scheduler delete **Guildwise HQ runner**.
3. If nothing else of yours needs it, remove the line `vmIdleTimeout=-1` from `%USERPROFILE%\.wslconfig`. It keeps
   every WSL distribution running.

Who may run it on Windows: the Windows user who set Guildwise up, in an ordinary PowerShell. WSL distributions belong
to one Windows user, and an elevated PowerShell of another administrator account cannot see `guildwise-runner`.
`-u root` needs no password. The protection is that agents run as the runner user inside a distribution without Windows
interop, and `guildwise-admin` refuses the runner user and agent sessions.

### 5. The desktop app

From `apps/desktop/electron-builder.yml` and `apps/desktop/src/main/index.ts`:

- **macOS**: `Guildwise.app` from a DMG. It opens at login (`setLoginItemSettings`). Removal: Quit from the menu bar
  item, drag **Guildwise** from **Applications** to the Bin. If it is still listed under System Settings > General >
  Login Items, remove it there.
- **Windows**: per-user NSIS one-click installer (no admin prompt), registered under **Settings > Apps > Installed apps**
  (Apps & features) as **Guildwise**. Removal: Quit from the tray, then Settings > Apps > Installed apps > Guildwise >
  Uninstall.
- **Linux**: `.deb` and `.rpm`, both with package name `guildwise`. Removal: Quit from the tray, then
  `sudo apt remove guildwise` (Ubuntu, Debian, the .deb) or `sudo dnf remove guildwise` (Fedora, the .rpm). The app
  writes `~/.config/autostart/guildwise.desktop` itself, and the package manager does not remove it. Delete it.

Removing the app does not remove the runner. The runner's own command does that, so run it first. GWP-776 lists the
desktop app under "Stays" and points to RUNNER.md for its removal. No button is added to the desktop app (AC 5):
nothing in `apps/desktop` changes.

### 6. Page help

`/settings/computers` has no page help of its own today. `PAGE_HELP_ALIAS` maps it to `/settings` ("Is everything
working?", article `getting-started#your-settings`), and `help.test.tsx` line 231 asserts that alias.
`PageHelp.article` holds one link, so "link it from the Computers page help" needs an entry of its own.

### 7. Tests nearby

- `apps/web/src/test/settings-health.test.tsx` already renders `SettingsComputers` (`computer()` fixture, `renderAt`,
  `fetch` mock). The new test copies these helpers.
- `apps/web/src/test/help.test.tsx` checks that every route has help, that every `article` reference resolves to a
  real heading (`resolves`), and the alias line above.
- E2E: `e2e/tests/mobile.spec.ts` visits `/settings/computers` for horizontal overflow, so the command box must wrap.
  `e2e/tests/workstation-retire.spec.ts` only checks that `retire-unpair-note` is visible. No E2E spec needs changing.

## Options

**A. Server reports the runner's shape.** Add `runnerUser`/`wslDistro`/`instance` to `HealthComputer`, taken from
`hello.local.cli` and stored on the workstation row so offline computers keep it.
This is exact for every computer, with no typing. But it changes shared, server (migration, handler, query) and
runner-facing data, and the card says web only. **Rejected for this card**; suggested as a backlog follow-up.

**B. Web only: the person picks the system and types the names.** Pre-select from `platform`, with a system choice, a
"runner name" field and a "runs as my own user" choice. Simple, but it gets the Windows case wrong by default (WSL
reports `linux`), and people must type the names even on their own computer.

**C. Web only, filled in where the web already knows (recommended).** As B, but for your own online computers the
system, the WSL distribution, the instance name and the own-user case come from `localAuthority.cli`, which is already
on `/api/workstations`. Otherwise the page falls back to `platform` and the person can change it. Only text and
existing data are used.

## Recommendation

Option C.

## Design

### Files

| file | change |
|---|---|
| `apps/web/src/components/workstations/uninstall-words.ts` (new) | Words, command builder and `runnerShapeOf`. Pure, no React. |
| `apps/web/src/components/workstations/UninstallPanel.tsx` (new) | The fold on each computer card. |
| `apps/web/src/pages/settings/SettingsComputers.tsx` | Read `useWorkstations({ refetchInterval: false })` once and map id to `localAuthority?.cli`. Render `<UninstallPanel>` in `ComputerCard` for `c.canManage`, online **and** offline. |
| `apps/web/src/pages/Workstations.tsx` | One more `<li>` in the Unpair confirm dialog: unpairing does not remove Guildwise from the computer, with a link to `/settings/computers#computer-<id>`. |
| `apps/web/src/components/workstations/RetireWorkstationDialog.tsx` | One `<p data-testid="retire-uninstall-note">` with the same sentence and link, always shown. Keep the existing `retire-unpair-note` as it is. |
| `apps/web/src/help/articles/workstations-and-installer.md` | New `## Uninstalling {#uninstalling}` between `## Unpairing` and `## Retiring a workstation`. One line in `## Unpairing` pointing to it. |
| `apps/web/src/help/page-help-content.ts` | New `'/settings/computers'` entry with `article: 'workstations-and-installer#uninstalling'`. The `/workstations` "Unpair" control gets one more sentence. |
| `apps/web/src/help/pageHelp.ts` | Remove `'/settings/computers': '/settings'` from `PAGE_HELP_ALIAS`, otherwise the alias wins in `pageHelpFor`. |
| `apps/web/src/test/computers-uninstall.test.tsx` (new) | Page and pure tests (below). |
| `apps/web/src/test/help.test.tsx` | Update the alias assertion, add the section and link tests. |
| `docs/RUNNER.md` (optional, docs only) | Line 1286: the task name is `Guildwise HQ runner`. Line 1294: Retire is on the Workstations page. |

`desktop-app-words.ts` is not changed. Reuse its `OS_NAME` for the system names if it fits. The removal words go in
`uninstall-words.ts`, next to the command, so one file holds everything that must match GWP-776.

### `uninstall-words.ts`

```ts
import { localCliOk } from '@aom/shared';

export type UninstallSystem = 'linux' | 'macos' | 'windows';
/** dedicated: its own runner user (guildwise-runner[-<name>]); person: installed with --runner-user current. */
export type RunnerMode = 'dedicated' | 'person';

/** guildwise-admin's instance names (instanceLayout): lowercase letters, digits and inner dashes, at most 15. */
export const INSTANCE_RE = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/;
/** guildwise-admin's USER_RE (checkUserName): the person a runner runs as, for --user. */
export const PERSON_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** The runner's own WSL distribution (windows.ps1 $DedicatedDistro, desktop elevate.ts WSL_DISTRO). */
export const RUNNER_DISTRO = 'guildwise-runner';
/** windows.ps1 $RunnerTaskName = "$AppName runner", $AppName = BRAND_NAME. */
export const RUNNER_TASK = 'Guildwise HQ runner';
const ADMIN_DIR = '/usr/local/lib/guildwise';
const DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;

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
  return (o.system === 'windows' ? ['wsl', '-d', distro, '-u', 'root', '--', ...tool] : ['sudo', ...tool]).join(' ');
}

export interface RunnerShape {
  system: UninstallSystem;
  mode: RunnerMode;
  instance: string | null;
  /** mode person: the person's user name when the command prefix shows it (/home/<u>/ or /Users/<u>/), else null. */
  person: string | null;
  distro: string | null;
  /** true: read from the runner's own command prefix; false: a guess from the platform. */
  known: boolean;
  /** platform win32: Guildwise runs on Windows itself (no Linux), only the app is removed. */
  nativeWindows: boolean;
}

const HOME_BIN_RE = /^\/(?:home|Users)\/([a-z_][a-z0-9_-]{0,31})\/\.local\/bin\/guildwise-runner$/;

/** What the page knows about a computer's runner: from its command prefix (own, online) or else its platform. */
export function runnerShapeOf(platform: string | null, cli: string | null | undefined): RunnerShape {
  const guess: UninstallSystem = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';
  const nativeWindows = platform === 'win32';
  const base = { mode: 'dedicated' as const, instance: null, person: null, distro: null };
  if (!cli || !localCliOk(cli)) return { ...base, system: guess, known: false, nativeWindows };
  const t = cli.split(' ');
  const wsl = t[0] === 'wsl';
  // the runner user: `sudo -u <user> -H <bin>` or `wsl -d <distro> -u <user> -- <bin>`; none: it runs as the person
  const user = t[0] === 'sudo' ? t[2] : wsl && t[3] === '-u' ? t[4] : undefined;
  const bin = t[t.length - 1];
  const system: UninstallSystem = wsl ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const distro = wsl ? (t[2] ?? null) : null;
  if (user === undefined) {
    const m = HOME_BIN_RE.exec(bin ?? '');
    const person = m && personOk(m[1]) ? m[1] : null;
    return { system, mode: 'person', instance: null, person, distro, known: true, nativeWindows: wsl ? false : nativeWindows };
  }
  const name = user.startsWith('guildwise-runner-') ? user.slice('guildwise-runner-'.length) : null;
  const instance = name !== null && INSTANCE_RE.test(name) ? name : null;
  return { system, mode: 'dedicated', instance, person: null, distro, known: true, nativeWindows: wsl ? false : nativeWindows };
}
```

Rules:

- The web builds this text. That is allowed: it is static help, like the existing `reconnectStep`. The strict rule that
  the web never builds command text (local-steps.ts S3) is about **runner approvals**, not this. Still, only three
  values are ever inserted, each checked: an instance name that matches `INSTANCE_RE`, a person name that passes
  `personOk`, and a distribution name that matches `DISTRO_RE`. So nothing a shell would read can get in. If a typed
  name is invalid, show the rule ("lowercase letters, digits and inner dashes, at most 15" or "the user name you sign in
  with on that computer, in lowercase") and hide the command and its copy button.
- `UNINSTALL_WORDS` holds the sentences (below) and `APP_REMOVAL: Record<UninstallSystem, string[]>` holds the steps per
  system. Keep the style of `HEALTH_WORDS` and `DESKTOP_WORDS`. Do not use "runner" where the page says "Guildwise"
  (the card uses "Remove Guildwise from this computer").

### `UninstallPanel` (on each computer card)

A `<details data-testid="uninstall-<id>">`, closed by default so the card stays short.
Summary: **Remove Guildwise from this computer**.

Inside, top to bottom:

1. Lead: "Unpairing or retiring a computer in Guildwise does not remove Guildwise from it. To remove it, run this on
   the computer itself."
2. **System**: three buttons **Linux**, **macOS** and **Windows** (`aria-pressed`; testids
   `uninstall-system-<id>-linux|macos|windows`), pre-selected from `runnerShapeOf`. When `known`, add a small "Read from
   this computer" note.
3. **Runs as**: two buttons (`aria-pressed`; testids `uninstall-mode-<id>-dedicated|person`): **Its own user** (the
   default; how the installers set it up) and **My own user** (installed with `--runner-user current`). Pre-selected
   from `runnerShapeOf().mode`.
   - Its own user: **Runner name** text input, label "Runner name (only if it was installed with --instance)", testid
     `uninstall-instance-<id>`. Pre-filled with the instance when known. Empty means the single runner. An invalid name
     shows the rule as `role="alert"`.
   - My own user: **Your user name on that computer** text input, testid `uninstall-person-<id>`. Pre-filled with
     `person` when known, otherwise empty. While it is empty or invalid, show the rule (`role="alert"` only once
     something was typed) and no command. One line under it: "If you installed it with a different data folder, add
     `--data-dir <that folder>`." (shown as text, not inserted into the command).
4. The command, in the `LocalCommand` style (mono `code` box with `break-all`, so the mobile overflow check passes), with
   `CopyButton` (`apps/web/src/components/delivery/connect/CopyButton.tsx`). Testids `uninstall-command-<id>` and
   `uninstall-copy-<id>`. Text above it: Linux and macOS "Run it in a terminal on <name>:". Windows "Run it in
   PowerShell on <name>, signed in as the Windows user who set up Guildwise:".
5. "To only see the list first:" with the `--dry-run` command and its own copy button (`uninstall-dry-run-<id>`,
   `uninstall-dry-run-copy-<id>`).
6. Notes, `<ul data-testid="uninstall-notes-<id>">`:
   - Linux and macOS: "It asks for your administrator password. Agents and the runner's own user cannot start it."
     Windows: "It runs as the administrator (root) inside Guildwise's own Linux. Agents and the runner's own user cannot
     start it."
   - "It first lists what it removes and what stays, then asks you to type UNINSTALL. With --dry-run it only shows the
     list and changes nothing."
   - "It warns by name about work that exists only on this computer: agents working now, commits not pushed and
     unsaved files. It stops unless you also type LOSE WORK."
   - "Homebrew, Node, git, Docker Desktop, Claude Code and your other programs stay, and so do your own folders. Another
     named runner on this computer is not touched." In "My own user" mode add: "You and your home folder stay; only
     the runner's own files go."
   - "It stops Guildwise and forgets the pairing on the computer, but it cannot tell Guildwise. Afterwards, retire
     <name> on the Workstations page, so its agents and cards move on." Link to `/workstations`.
   - "Run it again if it was interrupted: it finishes what was left."
7. Windows only, `<ol data-testid="uninstall-windows-<id>">` "When it has finished:"
   - when the distribution is `guildwise-runner` (or not known): "Remove the runner's own Linux:" with
     `wsl --unregister guildwise-runner` and a copy button, plus the warning "This deletes everything still inside it.
     It never touches your own Linux distributions."
   - "Delete the task that kept it running:" with `Unregister-ScheduledTask -TaskName "Guildwise HQ runner" -Confirm:$false`
     and a copy button, "or delete Guildwise HQ runner in Task Scheduler."
   - "If nothing else needs it, remove the line vmIdleTimeout=-1 from %USERPROFILE%\.wslconfig (it keeps WSL running)."
   - when a known distribution is not `guildwise-runner` (Ubuntu from the terminal installer): show "Guildwise ran inside
     your <distro>. It stays, without Guildwise." in place of the unregister step. The task and `.wslconfig` steps
     stay.
8. **Remove the Guildwise app** (`<div data-testid="uninstall-app-<id>">`): the `APP_REMOVAL` steps of the selected
   system, as a short list. The system buttons switch it, so all three can be shown.
9. "Read more" link to `/help/workstations-and-installer#uninstalling`.

Special cases:

- `nativeWindows` (platform `win32` and no `wsl` prefix): no command. "Guildwise runs on Windows itself here. Remove the
  Guildwise app (below), then retire <name> on the Workstations page." The card says native Windows without WSL is only
  covered for the app.
- `cloudKind === 'codespaces'`: no command. "Delete the codespace on GitHub, then retire <name> on the Workstations
  page."
- `cloudKind === 'vps'`: Linux command, with the lead "Run it on the server over SSH:". No app section.

`APP_REMOVAL` (plain steps):

- **macOS**: 1. Click the Guildwise item in the menu bar and choose Quit. 2. In Finder, open Applications and drag
  Guildwise to the Bin. 3. If Guildwise is still listed under System Settings > General > Login Items, remove it there.
- **Windows**: 1. Right-click the Guildwise icon in the system tray and choose Quit. 2. Open Settings > Apps >
  Installed apps (Apps & features on Windows 10), find Guildwise and choose Uninstall.
- **Linux**: 1. Choose Quit in the Guildwise tray menu (or close the app). 2. If you installed the .deb (Ubuntu,
  Debian), run `sudo apt remove guildwise`. If you installed the .rpm (Fedora), run `sudo dnf remove guildwise`.
  3. Delete `~/.config/autostart/guildwise.desktop` so it no longer starts at login.
- All: "Removing the app does not remove Guildwise from the computer: run the command above first."

### `SettingsComputers.tsx`

```tsx
const ws = useWorkstations({ refetchInterval: false });
const cliOf = new Map((ws.data ?? []).map((w) => [w.id, w.localAuthority?.cli ?? null]));
// …
health.data.computers.map((c) => <ComputerCard key={c.id} c={c} cli={cliOf.get(c.id) ?? null} />)
```

In `ComputerCard`, render `{c.canManage && <UninstallPanel c={c} cli={cli} />}` after the existing button row, outside
the `!offline` branch. A failed `/workstations` read is ignored: `cli` stays null and the page guesses.

### Help article: `## Uninstalling {#uninstalling}`

Add it after `## Unpairing` and before `## Retiring a workstation`. Add to `## Unpairing`: "Unpairing does not remove
Guildwise from the computer: see [Uninstalling](#uninstalling)." Proposed text (the builder may tighten it):

```md
## Uninstalling {#uninstalling}

Unpairing or retiring a computer here does not remove Guildwise from it. One command on the computer removes the runner and everything it owns: its own user and home folder, its service, its private Docker, its certificate copy, its group and its root-owned tools. **Settings > Computers** shows the command for each of your computers under **Remove Guildwise from this computer**, with a **Copy** button.

| System | Run this on the computer |
|---|---|
| Linux, macOS | `sudo /usr/local/lib/guildwise/guildwise-admin uninstall` |
| Named runner (installed with `--instance uat`) | `sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall` |
| Runner that works as you (installed with `--runner-user current`) | `sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user <your user name>` |
| Windows (PowerShell, as the Windows user who set up Guildwise) | `wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall` |

- **It asks first.** It lists what it will remove and what stays, then asks you to type `UNINSTALL`. Add `--dry-run` to only see the list; nothing changes.
- **Work that exists only on this computer.** It names agents working now, commits that are not pushed and unsaved files in the runner's clones, and stops unless you also type `LOSE WORK`. Push or finish that work first.
- **What stays.** Homebrew, Node, git, Docker Desktop, Claude Code and your other programs, and your own folders. Another named runner on the computer and the tools it still needs are not touched. For a runner that works as your own user, only its own files and service go; you and your home folder stay. If you installed it with a different data folder, add `--data-dir <that folder>`.
- **Only an administrator can start it.** It needs your administrator password; agents and the runner's own user cannot run it.
- **Interrupted?** Run it again: it finishes what was left. Afterwards you can install again on the same computer, also with the same instance name ([Reinstalling a runner](#reinstall)).

**Then retire the computer here.** The command stops Guildwise and forgets the pairing on the computer, but it cannot tell Guildwise, also when the server could not be reached. It prints which computer to retire. Go to **Workstations** and click **Retire** on that computer ([Retiring a workstation](#retiring)), so its agents and cards move on.

**Windows: more steps.** When the command has finished:

- Remove the runner's own Linux with `wsl --unregister guildwise-runner`. This deletes everything still inside it; your own Linux distributions are never touched. If you set Guildwise up with the terminal installer, it ran inside your Ubuntu: skip this step, Ubuntu stays, without Guildwise.
- Delete the task that kept it running: `Unregister-ScheduledTask -TaskName "Guildwise HQ runner" -Confirm:$false`, or delete **Guildwise HQ runner** in Task Scheduler.
- If nothing else needs it, remove the line `vmIdleTimeout=-1` from `%USERPROFILE%\.wslconfig`.

### Removing the Guildwise app {#uninstall-app}

Removing the app does not remove Guildwise from the computer: run the command above first.

- **macOS**: Quit Guildwise from the menu bar, then drag **Guildwise** from **Applications** to the Bin. If it is still listed under System Settings > General > Login Items, remove it there.
- **Windows**: Quit Guildwise from the system tray, then open **Settings > Apps > Installed apps** (Apps & features), find **Guildwise** and choose **Uninstall**.
- **Linux**: Quit Guildwise from the tray, then run `sudo apt remove guildwise` (the .deb, Ubuntu and Debian) or `sudo dnf remove guildwise` (the .rpm, Fedora). Delete `~/.config/autostart/guildwise.desktop` so it no longer starts at login.

Native Windows without WSL: only the app is removed this way.
```

Check that the `#reinstall` and `#retiring` anchors exist in the article. If they don't, link to the real heading ids
(`help.test.tsx` `resolves` only checks `article` references, so check by hand). The help markdown reader renders pipe
tables (`apps/web/src/help/markdown.ts` line 131), although no article uses one yet. Check that it renders well on a
phone; if not, use a list of `code` lines instead. Also add `uninstall, remove, uninstalling` to the article front
matter `keywords`, so search finds it.

### Page help

```ts
'/settings/computers': {
  title: 'Computers',
  intro: 'One card per computer that works for the organization: whether it is online, its agents’ private space, its safety settings, its app version and the checks it last ran.',
  controls: [
    { name: 'Add a computer', text: 'Opens Add a workstation, to set up another computer.' },
    { name: 'Computer card', text: 'Name, system, Online or Offline, and how many agents work there. Checks on this computer lists every check it last reported.' },
    { name: 'Try to reconnect', text: 'For a computer that stopped answering: says how to start Guildwise again there and watches for it for two minutes. Move its work hands its agents to another computer.' },
    { name: 'Safety settings', text: 'How careful your own computer is, and the settings behind it. Changes are approved with that computer’s passkey.' },
    { name: 'Remove Guildwise from this computer', text: 'The command that removes Guildwise from that computer, for its system, named runner or own-user runner, with Copy. It needs the administrator password, lists what it removes first, and --dry-run only shows the list. Then retire the computer on the Workstations page; unpairing alone leaves Guildwise on the computer. It also shows how to remove the Guildwise app.' },
  ],
  article: 'workstations-and-installer#uninstalling',
},
```

Then remove the alias line in `pageHelp.ts`. The `/workstations` "Unpair" control text gets one more sentence:
"Unpairing does not remove Guildwise from the computer: Settings > Computers shows the command that does."

### Data model and API

None. No server, shared or runner change. The page reads `/api/org/health` as now, plus `/api/workstations`, which
already exists and is cached under `['workstations']`. The page reads it with `refetchInterval: false`.

## Tests

`apps/web/src/test/computers-uninstall.test.tsx` (new). Copy `computer()`, `data()` and `renderAt` from
`settings-health.test.tsx`. For `/api/workstations`, reuse the DTO fixture of `workstations-page.test.tsx`, because the
schema parses it.

1. Pure `uninstallCommand`: single and `uat`, each on linux, macos and windows, with and without `dryRun`; also person
   `alice` on linux and on windows with distro `Ubuntu`. Assert the exact strings in the table in finding 1. An invalid
   instance throws. Person `root`, `guildwise-runner-uat` or `Alice` throws. Person together with an instance throws.
2. Pure `runnerShapeOf`:
   - `sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner` gives linux, dedicated, single,
     known.
   - `sudo -u guildwise-runner-uat -H …` with platform darwin gives macos, `uat`.
   - `wsl -d guildwise-runner -u guildwise-runner -- …` gives windows, distro `guildwise-runner`, dedicated.
   - `wsl -d Ubuntu -- /home/alice/.local/bin/guildwise-runner` gives windows, distro `Ubuntu`, person `alice`.
   - `/home/alice/.local/bin/guildwise-runner` gives linux, person `alice`.
   - `/Users/bob/.local/bin/guildwise-runner` with darwin gives macos, person `bob`.
   - `guildwise-runner` (`BARE_CLI`) gives person mode with person null.
   - garbage or null falls back to the platform (dedicated, not known).
   - `win32` without cli gives `nativeWindows`.
3. Page, Linux computer, no cli: the fold shows `sudo /usr/local/lib/guildwise/guildwise-admin uninstall` and a Copy
   button. Clicking Copy writes exactly that text (stub `navigator.clipboard.writeText`).
4. Page, macOS computer (`platform: 'darwin'`): macOS is pre-selected and the command uses `sudo`.
5. Page, WSL computer: own computer with `localAuthority.cli = 'wsl -d guildwise-runner -u guildwise-runner -- …'`.
   Windows is pre-selected, the command is `wsl -d guildwise-runner -u root -- …`, and the steps show
   `wsl --unregister guildwise-runner` and `Guildwise HQ runner`. Picking Windows by hand on a `linux` computer gives the
   same.
6. Page, named instance: own computer with cli `sudo -u guildwise-runner-uat -H …`. The runner name is pre-filled with
   `uat` and the command is `sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall`. Typing `uat`
   into the runner name on another computer gives the same. Typing `UAT_1` shows the rule and no command or copy button.
7. Page, own-user runner: own computer with cli `/home/alice/.local/bin/guildwise-runner`. "My own user" is pre-selected
   and the command is `sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user alice`. On another computer,
   choosing "My own user" with an empty name shows no command, and typing `alice` shows it.
8. Notes: the administrator password, "first lists what it removes", `UNINSTALL`, `--dry-run` (and the dry-run
   command), "does not remove Guildwise from it", "retire" with the link to `/workstations`, and "Docker Desktop".
9. App removal: switching the system buttons shows steps that contain "Applications" (macOS), "Installed apps"
   (Windows) and `sudo apt remove guildwise` (Linux).
10. Offline computer: the fold is still there. `canManage: false`: no fold. `win32`: no command, app steps only.
    Codespaces: no command.

`apps/web/src/test/help.test.tsx`:

- Change line 231 to `expect(pageHelpFor('/settings/computers')?.pattern).toBe('/settings/computers')`, and assert
  `help.article === 'workstations-and-installer#uninstalling'` and `resolves(...)`.
- `articleBySlug('workstations-and-installer')` has a heading `uninstalling` (and `uninstall-app`). Its text contains
  `guildwise-admin uninstall`, `--instance`, `--user`, `--dry-run`, "Docker Desktop", "Claude Code", "not pushed",
  "Retire", "Guildwise HQ runner", "Applications", "Installed apps" and "apt remove guildwise".
- Render `<Help />` at `/help/workstations-and-installer#uninstalling`: `document.getElementById('uninstalling')`
  exists and the section text is visible.
- `PageHelpPanel` at `/settings/computers`: `page-help-article` has
  `href="/help/workstations-and-installer#uninstalling"`.
- Existing: every article reference still resolves; every route still has help (the alias is removed and the new entry
  added).

Small additions for the regression rule: in `workstations-page.test.tsx`, the Unpair dialog contains the new line and
link. In `retire-workstation-dialog.test.tsx`, `retire-uninstall-note` is shown and `retire-unpair-note` behaves as
before.

Run: `cd apps/web && npx vitest run src/test/computers-uninstall.test.tsx src/test/help.test.tsx src/test/settings-health.test.tsx src/test/safety-choice.test.tsx src/test/workstations-page.test.tsx src/test/retire-workstation-dialog.test.tsx`,
then `pnpm -r typecheck` and `npx biome check --write` on the touched files. Testers: the mobile overflow spec covers
`/settings/computers`. Manual check in a browser: copy each command.

## Acceptance criteria mapped to the design

| AC | where |
|---|---|
| Each computer shows the right command for its system, with `--instance <name>` for a named runner, and Copy | `UninstallPanel` + `uninstallCommand` + `runnerShapeOf` (own computers are read, others chosen and typed); tests 1-7 |
| Administrator password, lists first, `--dry-run`, unpairing alone does not remove the runner | notes list, lead, dry-run row; Unpair and Retire dialog lines; test 8 |
| Page and help explain removing the desktop app on macOS, Windows and Linux | `APP_REMOVAL` in the panel; help `### Removing the Guildwise app`; test 9, help test |
| Help "Uninstalling" section: commands per system, what stays, local-only work, server not reached; linked from the Computers page help | `## Uninstalling {#uninstalling}`; new `/settings/computers` page help; help tests |
| No button in the desktop app | nothing in `apps/desktop` changes |
| Web tests per system, named instance, help section | `computers-uninstall.test.tsx`, `help.test.tsx` |

## Risks

- **The text must match GWP-776 exactly.** It was checked against the landed tool (see the review table). Every command
  string comes from `uninstallCommand` and the help table, and the help test asserts the same strings, so a later change
  means one constant plus the markdown.
- **Windows user.** The command must run as the Windows user who owns the distribution. Do not tell people to use "Run
  as administrator": an elevated PowerShell of another account cannot see `guildwise-runner`.
- **`wsl --unregister` is destructive.** It is shown only for the runner's own distribution, after the uninstall, with
  the warning. Never for Ubuntu or a distribution the page does not recognise.
- **The own-user case needs the person's name.** It is read from the runner's own path when possible. Otherwise the
  person types it, and no command is shown until it is valid. A wrong name is harmless: `guildwise-admin` refuses an
  unknown user, root and runner users.
- **The guess can be wrong** for other people's computers and for offline ones (WSL reports `linux`). The system and
  "Runs as" buttons and the name fields fix that. The "Read from this computer" note shows when it is not a guess.
- **Mobile overflow**: long commands must wrap (`break-all`), or `mobile.spec.ts` fails on `/settings/computers`.
- **Polling**: `useWorkstations` polls every 5 s by default. Pass `refetchInterval: false` on this page.

## Follow-ups (not in this card)

- Backlog: carry the runner's shape (runner user, WSL distribution, instance) on the workstation row and in
  `HealthComputer`. Offline computers, and Owners or Admins looking at someone else's computer, would then get the
  exact command without choosing (option A).
- Backlog: `guildwise-admin` `retireLines` and the final "Still to do" line say "(Computers page)". Retire is on the
  Workstations page. RUNNER.md line 1294 says the same, and line 1286 names the task "Guildwise runner" instead of
  "Guildwise HQ runner".
- What's new entry: optional; the card does not ask for one.
