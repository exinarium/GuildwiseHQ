# GWP-798: a root-owned per-runner command in /usr/local/bin

## Question

On a Mac, `sudo -u guildwise-runner-uat -H guildwise-runner approvals passkey add` fails with "command not found". The
runner program sits in the runner user's own `~/.local/bin`, which is not on sudo's path. How should the installer
(Linux and macOS) place one short command per runner (`guildwise-runner`, `guildwise-runner-<instance>`) that runs the
program as the right user, keep it correct on re-runs, let the runner tell whether it is there, and have
`guildwise-admin uninstall` remove it? The same command must give the runner user no new rights.

This card covers the machine side only. GWP-799 (same group) moves every text over to the short command and reads the
marker this card defines.

## Findings

- **Root work goes through guildwise-admin.** The installer (`apps/server/src/installer/templates/common.sh`) uses
  `as_root` for only two things: copying the root-owned tools into `/usr/local/lib/guildwise[/<name>]`
  (`install_admin_tools`, ~840) and the Docker binaries. Every other root change (user, service, Docker, cleanup, app
  link) is a `run_admin <command>` call (`run_admin`, line 515), so the logic is in one tested, root-owned program
  (`apps/runner/admin/guildwise-admin.cjs`) and the installer tests only check the call (`installer-instances.test.ts`
  stubs `as_root` and asserts the logged command).
- **Naming already matches.** The dedicated user is `guildwise-runner` or `guildwise-runner-<instance>`
  (`instanceLayout` in guildwise-admin, `dedicatedUserOf` in `apps/runner/src/setup/admin-command.ts`). The short command
  name is exactly that user name. The program path is `<home>/.local/bin/guildwise-runner`, a link the installer makes
  (`link_runner_commands`, ~1013) and that guildwise-admin already uses (`asRunner`, ~2165), and the runner itself uses
  (`localBinPath` in `apps/runner/src/policy/local-command.ts`).
- **Where it fits in the flow.** Both `linux.sh` and `macos.sh` `main` run `setup_runner_user` (which installs the admin
  tools and creates the user) and then `place_runner_release` (which makes the `~/.local/bin` links) on every run,
  fresh install, repair and installer-driven update alike. All later steps (pairing, sign-in, approvals page, doctor,
  summary) print texts that GWP-799 will switch to the short command, so the command must be in place before them.
- **Current-user mode** (`--runner-user current`) installs no admin tools and the runner is the person themselves, whose
  `~/.local/bin` is on their own PATH. It needs no wrapper.
- **WSL** (`IN_WSL=1` in `linux.sh`): texts there use `wsl -d <distro> -u <user> -- <path>` (`localCli`). The card keeps
  Windows/WSL as today.
- **Uninstall (GWP-776) has merged** (base commit 717ded846). `uninstallPlan` (~2754) builds an ordered list of
  `{key, label, present, remove}` items; the same list is printed for `--dry-run`, before the confirmation and as
  `Removed: <label>` lines. `staysList` (~3063) prints what stays. A new item and a stays line are all this card needs.
- **The runner's self-update** (`apps/runner/src/update/*`) runs as the runner user and never calls guildwise-admin.
  It cannot write `/usr/local/bin` and needs no change.
- **macOS:** `/usr/local/bin` is missing on a fresh Apple Silicon Mac, but `/etc/paths` lists it, so a new Terminal finds
  a command placed there once the folder exists. On Intel Macs Homebrew may own `/usr/local/bin` (the admin person,
  group `admin`, mode 775). The runner user is never in `admin` (`PRIVILEGED_GROUPS`, `userCreate` removes it), so it
  still cannot write there. Root's gid 0 is `wheel` on macOS and `root` on Linux, so `chown 0:0` gives root:wheel and
  root:root.

## Options

### Who writes the file

| Option | For | Against |
|---|---|---|
| A. Shell in common.sh with `as_root install` | Short | Wrapper text, marker check and owner/mode checks in shell, tested only by log lines; the uninstall check in JS would repeat the format |
| **B. New guildwise-admin command `command install` (+ `command remove`)** | Same pattern as `service install`; wrapper text, "is it ours" check, directory checks and the uninstall removal share one function and one test fixture (fake root) | One more subcommand |

**B.** One definition of the wrapper and its marker in one file, which the uninstall and `verify` reuse.

### How the runner knows the command is in place

| Option | For | Against |
|---|---|---|
| A value in the runner's config, written by the installer | Simple to read | The runner can change its own config; it goes stale if someone deletes the file or another uninstall runs |
| **The runner checks `/usr/local/bin/<name>` itself** (regular file, owner root, no group or other write, marker line naming its own user) | Always true to the machine; needs no new rights (the folder and the file are world-readable); no second state to keep in sync | A few lines of fs code in the runner |

**Check the file.** The marker line is the contract with GWP-799 (below).

## Recommendation and design

### 1. The wrapper (guildwise-admin)

New pure function in `guildwise-admin.cjs`, exported for tests:

```js
const SHORT_COMMAND_DIR = '/usr/local/bin';
/** `# guildwise-runner-command v<n> user=<user>`: the line that marks our command (GWP-799's runner check reads it). */
const SHORT_COMMAND_MARKER_RE = /^# guildwise-runner-command v[0-9]+ user=([a-z_][a-z0-9_-]{0,31})$/m;

function shortCommandPath(L) { return `${SHORT_COMMAND_DIR}/${L.user}`; }

function shortCommandText(user, program) {
  checkUserName(user);
  checkSafeAbs(program, 'the runner program');   // no quote, space or newline can reach the script
  return [
    '#!/bin/sh',
    `# guildwise-runner-command v1 user=${user}`,
    `# Runs the Guildwise runner of this computer as ${user}. Written by guildwise-admin, owned by root and read-only;`,
    '# the installer keeps it up to date and guildwise-admin uninstall removes it.',
    `if [ "$(/usr/bin/id -un)" = '${user}' ]; then`,
    `  exec '${program}' "$@"`,
    'fi',
    `exec /usr/bin/sudo -u '${user}' -H -- '${program}' "$@"`,
    '',
  ].join('\n');
}
```

- `program` = `path.posix.join(u.home, '.local/bin/guildwise-runner')`, with `u` from `lookupUser` (the user database,
  never the environment or an argument).
- Fixed absolute `/usr/bin/id` and `/usr/bin/sudo` (both exist at that path on Ubuntu/Debian and macOS): no PATH lookup.
  The script uses no variable other than `"$@"`.
- `exec` returns the program's exit code unchanged; `"$@"` keeps every argument and its quoting; `sudo ... --` stops
  sudo from reading the program's own options.
- Called as the runner user: runs the program directly (no sudo, no prompt). The program is an absolute path to the
  `~/.local/bin` link, never a PATH lookup, so the wrapper never calls itself. The runner's own PATH has its
  `~/.local/bin` before `/usr/local/bin` (unit/plist `PATH`), so the runner's own `guildwise-runner` calls never reach
  the wrapper anyway.
- No `cd`: it behaves exactly like the full command the texts show today (`sudo -u <user> -H <path>`).

### 2. `guildwise-admin command install` / `command remove`

```
command install    the root-owned /usr/local/bin/<runner user> command (runs the runner as its user); exit 3: a
                   file of that name that is not ours was left as it is
command remove     removes it, only when it is ours
```

`commandInstall(sys, {L})`:

1. Refuse when `isWsl(sys)` (note "not placed inside WSL", exit 0): Windows stays as today.
2. `u = requireUser(sys, L.user, ...)`; `program` as above; `want = shortCommandText(u.name, program)`.
3. **Directory.** If `/usr/local/bin` is missing: create the missing parts (`/usr/local`, then `/usr/local/bin`) with
   `mkdir` mode 0755 and `fchown(0, 0)` + `fchmod(0o755)` on the new folders only (root:wheel on macOS, root:root on
   Linux). Never `chown`/`chmod` a folder that already exists.
   Then check `/usr`, `/usr/local` and `/usr/local/bin` with `lstat`: each must be a real directory (no link), not owned
   by a runner user (`isRunnerUserName` of its owner's name, or owner uid = `u.uid`), not writable by others, and when
   group-writable its group must not be one of `groupsOf(sys, u.name)`. Otherwise: AdminError "the runner user could
   write <dir>: the command is not placed" (exit 1). This keeps acceptance criterion 2 true on a machine where the
   folder was loosened by hand.
4. **Existing file** at `shortCommandPath(L)` (`lstat`, no follow):
   - absent: write it.
   - a link, not a regular file, or no marker line (`SHORT_COMMAND_MARKER_RE` in the first 4 KB, read with
     `O_NOFOLLOW`): **foreign**. Print `guildwise-admin: <path> is not a Guildwise command: left as it is` to stderr and
     return exit 3. Never overwrite.
   - marker present: ours. If the content equals `want`, the owner is uid 0 (or a test owner alias) and
     `mode & 0o7777 === 0o755`, print `<path> is in place (unchanged).` and change nothing. Otherwise rewrite it (a
     tampered or outdated command is restored) and print `Wrote <path> (runs the runner as <user>).`
5. Write with `writeRootFile(sys, path, want, 0o755)` (temp file in the same folder with `O_EXCL|O_NOFOLLOW`,
   `fchown 0:0`, `fchmod 0755`, then `rename`: atomic, and a link at the name is replaced, never followed). Note
   `writeRootFile` ends with `mkdirSync(..., {recursive: true})`; step 3 has already made the folder, so that call is a
   no-op.
6. `--dry-run`: print `would write <path> (mode 755)` / `would leave <path> (not ours)` and change nothing (exit code as
   for a real run).

`commandRemove(sys, {L})` and the uninstall use one predicate:

```js
/** Our command of this runner: a regular file, owned by root, named after L.user, whose marker names L.user. */
function isOurCommand(sys, L) { ... lstat; st.isFile(); (st.uid === 0 || isTestOwner(sys, st.uid));
  marker match && match[1] === L.user }
```

`commandRemove` removes it with `removeRootPath` when `isOurCommand`, otherwise notes "left as it is" and changes
nothing.

Also:
- `apply` (dedicated branch, after `serviceInstall`): call `commandInstall`, and turn the "foreign file" case into a
  note, not a failure.
- `verify`: when `isOurCommand` holds, report a problem if the owner is not root or the mode has group/other write
  (`run the installer again`). A missing command is not a problem (older installs, WSL).
- `USAGE`, the header comment and `module.exports` (`shortCommandText`, `SHORT_COMMAND_DIR`,
  `SHORT_COMMAND_MARKER_RE`).

### 3. Installer (common.sh, linux.sh, macos.sh)

New function in `common.sh`, next to `link_runner_commands`:

```sh
SHORT_COMMAND=""   # the short command of this runner once it is in place (guildwise-runner[-<name>])

# The root-owned /usr/local/bin/<runner user> command (guildwise-admin command install): one short command per runner that
# runs it as its own user. Never fatal: without it the texts show the full form.
install_short_command() {
  [ -n "${RUNNER_AS}" ] || return 0
  [ "${IN_WSL:-0}" = 1 ] && return 0
  local rc=0
  run_admin command install >/dev/null 2>&1 || rc=$?
  case "${rc}" in
    0) SHORT_COMMAND="${RUNNER_NAME}"; good "Command ${SHORT_COMMAND} runs the runner as ${RUNNER_NAME} (in /usr/local/bin, owned by root)" ;;
    3) warn "/usr/local/bin/${RUNNER_NAME} is not a Guildwise command and was left as it is; use: sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner <command>" ;;
    *) warn "Could not place the command /usr/local/bin/${RUNNER_NAME} (run: sudo ${ADMIN_HINT} command install   to see why); use: sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner <command>" ;;
  esac
}
```

- Call it in both `main`s directly after `place_runner_release` (inside the "Installing the runner" step, so the step
  count and the desktop app's step keys stay the same): `step "Installing the runner"; place_runner_release; install_short_command`.
  It runs on every install, repair and installer-driven update, which is how existing installations get it
  (acceptance 6).
- An older release whose guildwise-admin has no `command` answers 64: the `*` branch warns and goes on.
- `IN_WSL` is set only in `linux.sh`; `macos.sh` has none, hence the `:-0`.
- `summary` (common.sh ~2076): with `SHORT_COMMAND` set, print
  `The runner runs as ${RUNNER_NAME} and works in its own clones. Its commands: ${SHORT_COMMAND} <command> (for example: ${SHORT_COMMAND} setup to change its permissions, ${SHORT_COMMAND} approvals passkey add).`;
  without it keep today's full-form line. This is the closing output of acceptance 9. GWP-799 owns every other text.
- Add a line to `ROOT_ACTIONS` ("place the runner's short command in /usr/local/bin") so the one authorization lists it.

### 4. Uninstall (guildwise-admin.cjs, GWP-776 path)

In `uninstallPlan`, dedicated mode only (`!person`), right after the `service` item:

```js
const cmd = shortCommandPath(L);
add('command', `Command ${cmd} (runs the runner as ${L.user})`,
    () => isOurCommand(sys, L),
    () => { if (isOurCommand(sys, L)) removeRootPath(sys, cmd); });
```

- Only this runner's name is looked at (`L.user`), so `/usr/local/bin/guildwise-runner` of the single runner stays when
  `--instance uat` is removed, and the reverse.
- A file of that name that is not ours is never in the plan; `staysList` adds
  `<path>: not a Guildwise command, left as it is.` when `lstat` finds it and `isOurCommand` is false.
- Person mode (`--user`) has no item: no command is ever placed for it, and `/usr/local/bin/guildwise-runner` there
  belongs to the dedicated runner (which `otherRunners` already lists as staying).
- `docs/RUNNER.md` "Uninstalling a runner": add the command to "What it removes" (after the services).

### 5. The runner's check (contract for GWP-799)

New `apps/runner/src/setup/short-command.ts`:

```ts
export const SHORT_COMMAND_DIR = '/usr/local/bin';
/** Same rule as guildwise-admin's SHORT_COMMAND_MARKER_RE; a test keeps the two equal (the admin tool imports nothing). */
export const SHORT_COMMAND_MARKER_RE = /^# guildwise-runner-command v[0-9]+ user=([a-z_][a-z0-9_-]{0,31})$/m;
/** The short command of a dedicated runner user (`guildwise-runner`, `guildwise-runner-uat`); null for a person. */
export function shortCommandName(username: string): string | null  // isDedicatedUser(username) ? username : null
export function shortCommandPath(username: string): string | null
/** True when the installer's command for this runner is in place: a regular file (lstat), owner uid 0, no group or other
 * write, and a marker line that names this user. Linux and macOS only (false on Windows and inside WSL). */
export function shortCommandInPlace(username?: string, deps?: { lstat, readFile, platform, wsl }): boolean
```

GWP-799 builds its texts on `shortCommandInPlace` (short form when true, today's `localCli` full form when false).
This card adds the module and its tests only; it changes no texts besides the installer summary line.

**Stable format:** path `/usr/local/bin/<runner user>`, a line `# guildwise-runner-command v<n> user=<runner user>`. A
later wrapper change raises `v<n>`; every reader accepts any `n`.

## Files to change

| File | Change |
|---|---|
| `apps/runner/admin/guildwise-admin.cjs` | `SHORT_COMMAND_*`, `shortCommandPath`, `shortCommandText`, `isOurCommand`, `commandInstall`, `commandRemove`, `main` dispatch (`command install|remove`), `apply`, `verify`, `uninstallPlan` item, `staysList` line, USAGE, header, exports |
| `apps/server/src/installer/templates/common.sh` | `SHORT_COMMAND`, `install_short_command`, `ROOT_ACTIONS` line, `summary` line |
| `apps/server/src/installer/templates/linux.sh`, `macos.sh` | call `install_short_command` after `place_runner_release` |
| `apps/runner/src/setup/short-command.ts` (new) | the runner's check |
| `docs/RUNNER.md` | guildwise-admin command list (~1232), the instance paragraph (~1268), "Uninstalling a runner" |
| Tests | below |

Expected size: roughly 250 to 350 changed lines with tests.

## Tests (builder)

1. `apps/runner/test/admin-short-command.test.ts` (fake system, as `admin-uninstall.test.ts`), each for the single
   runner and `--instance uat`, Linux and macOS:
   - `shortCommandText`: marker line, literal user, absolute program path, `"$@"` on both exec lines, the direct branch
     with `/usr/bin/id -un`, `/usr/bin/sudo -u <user> -H --`, no `$` other than `"$@"` and `$(/usr/bin/id -un)`, no
     `PATH`/`HOME`/`ENV` words; refuses a program path with a quote or space.
   - `command install`: writes the file 0755, `fchown(…, 0, 0)` recorded; creates a missing `/usr/local/bin` as 0755
     root-owned; does not chown/chmod an existing folder (record the `fchown` calls); a second run changes nothing
     (same mtime/inode, "unchanged"); a file with the marker but other content or mode 0775 is restored; a file without
     the marker, and a symlink, are left byte-for-byte and the exit code is 3 with the path in stderr; a folder owned
     by the runner user or world-writable is refused; inside WSL nothing is written; `--dry-run` writes nothing.
   - `command remove`: removes ours; leaves a foreign file and another runner's command.
   - Real shell run of the direct branch: render `shortCommandText(<current user>, <temp script>)` into a temp file,
     run it with arguments `'a b'`, `"it's"`, `'$HOME'`, `''`; the temp script prints each argument on its own line and
     exits 7; assert the exact lines and exit code 7 (acceptance 4 and 5).
2. `apps/runner/test/admin-uninstall.test.ts`: uninstall of `uat` removes `/usr/local/bin/guildwise-runner-uat`, lists
   `Command /usr/local/bin/guildwise-runner-uat` in the dry-run list and the `Removed:` lines, and leaves
   `/usr/local/bin/guildwise-runner` (the single runner's) and a foreign `/usr/local/bin/guildwise-runner-uat` (the
   foreign case: no item, a stays line). `--user` mode has no command item.
3. `apps/server/test/installer-instances.test.ts` (or a new `installer-short-command.test.ts`, same `runSh` harness with
   `as_root` stubbed): `install_short_command` logs `as_root <ADMIN> --instance uat command install` for a named runner and
   `as_root /usr/local/lib/guildwise/guildwise-admin command install` for the single one; nothing in current mode or
   with `IN_WSL=1`; exit 3 gives the warning naming the path and leaves `SHORT_COMMAND` empty; the summary shows
   `guildwise-runner-uat <command>` when set and today's full form when not; both `main`s call it after
   `place_runner_release` (grep the template text).
4. `apps/runner/test/short-command.test.ts`: `shortCommandInPlace` true for root-owned 0755 with the marker for its
   user; false for another user's marker, no marker, a link, a non-root owner, group/other write, missing file, Windows
   or WSL. The marker regex equals guildwise-admin's (`admin.SHORT_COMMAND_MARKER_RE.source`), and
   `admin.shortCommandText(...)` passes `shortCommandInPlace` (the two halves cannot drift).
5. Existing suites to re-run: `admin-uninstall`, `admin-tool`, `runner-instances`, `installer-instances`,
   `installer-render`, `installer-app-mode`, `installer-wsl`, `installer.test.ts`.

Manual/E2E on real machines (tester or DevOps, not unit tests): the card's test plan (fresh Ubuntu and Apple Silicon
Mac, single and `uat`, new terminal, `ls -l`, write attempt as the runner user, `sudo -l -U` and `id` before/after,
upgrade from an install without the command, uninstall of `uat`).

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| New terminal runs `guildwise-runner …` / `guildwise-runner-uat …` on Linux and macOS | §1 wrapper in `/usr/local/bin` (on the default PATH of both; folder created on Apple Silicon, §2.3); installed on every run (§3). Manual check |
| Owner root:root / root:wheel, 0755, runner cannot modify/replace/delete | §2.3 directory checks + §2.5 `writeRootFile` with `fchown 0:0`, `0755`; `verify` (§2). Test 1 |
| No sudoers rule, group, setuid or capability | Only a plain 0755 file is written; no other change in `commandInstall`. Test 1 asserts no `run` calls (no `usermod`, `chmod u+s`, sudoers write). Manual `sudo -l -U` |
| Arguments and exit code pass through | `"$@"` + `exec`. Test 1 real shell run |
| As the runner user: direct, no loop | `id -un` branch, absolute program path. Test 1 real shell run |
| Re-run adds it, second re-run changes nothing, tampered one restored | §2.4 + §3 call on every run. Test 1 |
| Foreign same-name file untouched, warning names it | §2.4 exit 3 + §3 warning. Tests 1 and 3 |
| Uninstall of `uat` removes its command, lists it, leaves the other runner's and a foreign file | §4. Test 2 |
| Installer closing output shows the short command; the runner can tell it is in place | §3 summary; §5 `shortCommandInPlace`. Tests 3 and 4 |

## Risks and notes

- **Merge order.** GWP-796 changes the step order in the same `main`s and GWP-799 changes the texts around the
  summary. The call is one line after `place_runner_release`; the summary change is one line. Whoever lands second
  rebases.
- **A stale `~/.local/bin/guildwise-runner` of the person** (left from a current-user install, then `migrate-user`)
  comes before `/usr/local/bin` on many PATHs and would shadow the wrapper. Out of scope; `migrate-user` is the place
  to remove it (backlog suggestion if UAT sees it).
- **`migrate-user`** (current to dedicated) does not place the command; the next installer run does. Acceptable under
  acceptance 4.
- **Trust model unchanged.** The wrapper runs with the caller's rights; sudo is the only boundary, as with today's full
  command. The runner user controls what its own `~/.local/bin/guildwise-runner` runs (as today), but only ever as
  itself. What the root ownership protects is the person's PATH: a runner-writable command there could capture the
  administrator's sudo session.
- **Linux home folders at 0750** (Ubuntu 21.04+): the program starts in the caller's working folder, which the runner
  user may not be able to read. This is the same as today's full command and is not changed here.
