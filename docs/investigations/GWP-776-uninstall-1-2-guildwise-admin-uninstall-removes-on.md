# Uninstall (1/2): `guildwise-admin uninstall` removes one runner from a computer

Design for the new `guildwise-admin uninstall [--instance <name>] [--user <person>] [--dry-run]` command (Linux, macOS,
and the dedicated WSL distribution on Windows).

## The question

Can one administrator command remove everything a runner owns from a computer, for the single runner and for a named
instance, without touching another runner, the person's own folders or general programs? It must show the list first,
warn about work that exists only on this computer, be safe to run again, and leave the computer ready for a fresh
install. What does the runner own, and how should the command be built?

## Findings

### 1. What a runner owns (checked against guildwise-admin and the installer templates)

Sources: `apps/runner/admin/guildwise-admin.cjs` (`instanceLayout`, `userCreate`, `serviceInstall`,
`writeMergeCheckUnit`, `installRunnerCa`, `dockerSet`/`ensureSubids`/`ensureAppArmor`, `fixUsernsBwrap`, `readersAdd`,
`migrateUser`, `appLink`, `cleanupLegacy`) and `apps/server/src/installer/templates/{common,linux,macos}.sh`
(`install_admin_tools`, `install_docker_binaries`, `setup_runner_docker`, `link_runner_commands`, `keep_release_proof`,
`record_service_mode`, `write_fallback_launcher`, `legacy_paths`). `L` is the instance layout (`instanceLayout`).

| # | Item (label shown to the person) | Dedicated runner: name or path | Created by | In docs/RUNNER.md today |
|---|---|---|---|---|
| 1 | Runner service | Linux: `L.systemdUnit` (`guildwise-runner[-<name>].service`). macOS: `L.launchdPlist` (`com.guildwisehq.runner[.<name>]`) | `serviceInstall` | yes |
| 2 | Merge check service (Linux) | `L.mergeCheckUnit` (`…-merge-check.service`) | `writeMergeCheckUnit` | **no, add** |
| 3 | Pairings with servers | `<home>/.aom-runner/pairings.json`, one entry per server (`serverUrl`, `label`, `workstationId`) | `pair` | partly (see "Several pairings") |
| 4 | Background processes and lingering (Linux) | the user's processes, its systemd user manager (rootless Docker runs there), `/var/lib/systemd/linger/<user>` | `dockerSet rootless` (`loginctl enable-linger`) | **no, add** |
| 5 | Rootless Docker AppArmor profile | `L.apparmorProfile` (`/etc/apparmor.d/<user>-rootlesskit`), loaded in the kernel | `ensureAppArmor` | yes |
| 6 | Sandbox AppArmor profile | `/etc/apparmor.d/<user>-bwrap` | `fix userns-bwrap` (`fixUsernsBwrap`) | **no, add** |
| 7 | Subordinate id range | the user's lines in `/etc/subuid` and `/etc/subgid` | `ensureSubids` | yes |
| 8 | Docker Desktop access (macOS, `docker host`) | 4 ACL entries for `<user>` on `/Users/<p>/`, `.docker`, `.docker/run`, `docker.sock` | `dockerSet host` (`macAclEntries`) | **no, add** |
| 9 | Group membership of a Docker socket group (`host`/`shared`) | the user's membership | `dockerSet` | goes with the user |
| 10 | Readers group | `L.readersGroup` (`guildwise-readers[-<name>]`) | `readersAdd` | yes |
| 11 | CA copy and runner settings folder | `L.etcDir` (`/etc/guildwise-runner[-<name>]/`, holds `ca.pem` and the old `apps/`) | `installRunnerCa` | yes (CA only) |
| 12 | Old sudoers files and narrow-mode helper (before 1.10.0) | `L.sudoersSudo`, `L.sudoersDocker`, `L.deployCompose`, `L.appsConfDir` | older installs | in `cleanup-legacy` |
| 13 | Old narrow-mode app state | `L.appsStateDir` (`/var/lib/guildwise/apps[-<name>]`) | older installs | **no, add** |
| 14 | Migration marker | `L.migrateMarker` | `migrateUser` | yes |
| 15 | Desktop app link of the person | `operatorLinkPath(op, L)`: `~<op>/.config/guildwise/app-link[-<name>].json` (macOS `~/Library/Application Support/Guildwise/…`); `op` is the `operator` field of `<data>/app-link.json` | `appLink` | **no, add** |
| 16 | Runner home folder (runner tree, data, policy, clones, worktrees, logs, its Claude and git logins, rootless Docker data) | the user's home (`/home/<user>`, macOS `L.macHome`) | `userCreate`, installer | yes |
| 17 | Runner user (and its own primary group on Linux) | `L.user` | `userCreate` | yes |
| 18 | Root-owned tools | instance: `L.toolsDir` (`/usr/local/lib/guildwise/<name>/`); single runner: `guildwise-admin`, `node/`, `docker/`, plus `node.new`, `node.old`, `docker.new`, `docker.old` leftovers in `/usr/local/lib/guildwise/` | `install_admin_tools`, `install_docker_binaries` | yes |
| 19 | Shared folders, last runner only | `/usr/local/lib/guildwise/` (when empty), `/var/lib/guildwise/` (when empty), `/var/run/guildwise-app/` (desktop progress files) | several | **no, add** |

Inside the home (item 16), so nothing extra to do: the runner root with `current`, `manifest.json(.minisig)`,
`service-mode` and `start-runner.sh`, `~/.local/bin/{guildwise-runner,aom-runner,aom}`, `~/.aom-runner` with all
pairings, `~/.config/aom-runner/policy.json`, `~/.config/docker/daemon.json`, `~/.config/systemd/user/docker.service`,
`~/.local/share/docker`, `~/src` clones, macOS `~/Library/Logs`.

Not owned by the runner, and they stay: Homebrew, Node.js, git, gh, Claude Code, the baseline packages, Docker Engine or
Docker Desktop, Xcode tools, the person's own logins and folders (`~/.claude`, `~/.config/gh`), the installer's
quarantine folder `~/.guildwise-quarantine` (the person's copy of an old runner), other runners, and the desktop app.
On Windows the dedicated distribution itself, the scheduled task "Guildwise runner", `%LOCALAPPDATA%\GuildwiseHQ` and the
`vmIdleTimeout=-1` line in `.wslconfig` are on the Windows side. guildwise-admin runs inside the distribution and cannot
reach them. The docs give the Windows commands (`wsl --unregister guildwise-runner` removes the whole distribution).

**A runner that runs as the person (`--runner-user current`).** It owns only files in the person's home and the user
service: `~/.config/systemd/user/aom-runner.service` plus its `default.target.wants` link, or
`~/Library/LaunchAgents/com.guildwisehq.runner.plist`; then `~/.local/share/guildwise/runner`, `~/.aom-runner` (or
`--data-dir`), `~/.config/aom-runner`, and `~/.local/bin/{guildwise-runner,aom-runner,aom}` only where each is a link
into the runner root (the rule in `legacy_paths`). It also owns its clones in `~/guildwise-runner/src`, the app link
file, and the shared AppArmor profiles named after the default layout. The person, their home, their groups, linger
and subordinate ids stay: root cannot tell whether those were there before.

### 2. The server cannot be told today

`guildwise-runner unpair` (`apps/runner/src/cli.ts:787`, `removePairing` in `pairings.ts:262`) forgets a pairing **on
this computer only**. Its own text says: "The workstation stays listed on <server> until you unlink it in the web app."
On the server, unpairing (`unlinkWorkstation`, `commands/workstations.ts:496`) and retiring (`retireWorkstation`,
`commands/workstation-retire.ts`) are web actions that need a person's session. Retiring also asks the person where the
agents go. No runner message unlinks a workstation. The closest precedent is the one-shot `token.rotate` socket
(`connection/rotate.ts`). Even that would be ignored when the server has **Only signed runners** on, because the gateway
handles nothing before a signed `hello` (`runner-gateway/gateway.ts:133-142`). So acceptance point 6 ("unpairs from
every paired server") cannot be met with the existing path. Only the local half can.

### 3. Local-only work can be read without running runner code as root

- **Agents working.** `<pairing dir>/active-shifts/<shiftId>.json` (`PersistedShift`, `shifts/supervisor.ts:1343`),
  `status.json` (`activeShifts`, `pid`) and `deploys/<run>/started.json` without `result.json`. `busyReason` already
  reads these as data, with `readOwnedFile` (no symlinks, owner check).
- **Unpushed commits and unsaved files.** These need git in runner-owned repositories. Root must never run git there,
  because a repository's config can run programs (`core.fsmonitor`, hooks). Run git as the runner user instead, the
  way `migrateFinish` runs `rm` (`runuser -u` on Linux, `sudo -u` on macOS). guildwise-admin may not import runner code
  (file header, [rv7-12]), so `saved-work.ts` (`dirtyPaths`, `SAVED_WORK_RE`) cannot be called directly. Port its
  `git status --porcelain -z` parsing (about 15 lines) and count the `saved work …` stash entries with the same pattern.

### 4. Who may start it

Every guildwise-admin command already needs root (`checkRoot`) and runs only under the bundled Node
(`checkInterpreter`). Since 1.10.0 the runner user has no sudo rule, and `verify` reports any sudoers file left for a
runner. On the dedicated WSL distribution, root comes from the Windows account (`wsl -u root`). `/etc/wsl.conf` turns
interop off, so an agent inside the distribution cannot reach `wsl.exe`. `sudo` resets the environment, but it always
sets `SUDO_UID` and `SUDO_USER` itself, so the caller cannot forge them.

### 5. Removing its own tools

An instance is managed only by its own copy, `/usr/local/lib/guildwise/<name>/guildwise-admin`, and the top-level copy
refuses `--instance`. The command therefore deletes the folder it runs from. That works on Linux and macOS, because a
running file stays open after it is unlinked. But it means the tools must be the last item, so an interrupted run can
always be started again with the same copy.

## Options

**Unpair from the servers**

| | A. Local unpair, then retire in Guildwise (recommended for this card) | B. New "leave" message: the runner unlinks itself on the server |
|---|---|---|
| What happens | Each pairing is forgotten on this computer (`guildwise-runner unpair <id>` as the runner user, best effort). Everything is then removed. For every server the output says: "<label> is still listed on <server>: retire it in Guildwise (Computers page)." | A signed one-shot connection per pairing sends `workstation.leave`. The server runs `unlinkWorkstationIn` (claims released, shifts stopped, token revoked) and answers. A server that cannot be reached gets the retire message. |
| Size | Inside guildwise-admin only | Shared protocol (`RunnerToServerSchema`/`ServerToRunnerSchema`), a gateway handler, a runner CLI command that builds a signed `hello`, and tests in three packages |
| Risks | The person has one more step in the web app | The one-shot `hello` registers a live runner, so the dispatcher may send it work in the moment before it leaves. Agents on the machine end as "needs re-home" with nobody choosing. It also needs a new `WorkstationUnlinked.by` value or reuses `owner`. |
| Acceptance point 6 | Meets "finishes locally and prints the retire message". "Unpairs from every server" is met on the computer only. | Fully |

**Local-work check:** in guildwise-admin, git run as the runner user (recommended), or a new runner command
(`guildwise-runner local-work --json`) read as data. The runner command would reuse `saved-work.ts` directly, but it
depends on a working runner tree of a recent version. That tree is often what a person is trying to remove, and on a
second run after an interruption it may already be gone.

**Progress record:** a root-owned record written at the start (recommended), or re-derive everything every time. Without
a record, a second run after `userdel` no longer knows the home folder or the servers to name.

## Recommendation

Build option A in this card. Put option B on the backlog as its own card, with the owner's decision. The
`retire`/`unlink` flow decides about agents, and a one-shot signed connection touches the gateway's trust path; both
deserve their own design. The owner is asked (non-blocking) whether A is acceptable for acceptance point 6.

## Design

### Command line

```
sudo /usr/local/lib/guildwise/guildwise-admin uninstall [--dry-run]                  # single runner
sudo /usr/local/lib/guildwise/<name>/guildwise-admin uninstall [--instance <name>] [--dry-run]
sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user <person> [--data-dir <dir>] [--dry-run]   # runner as that person
```

- Instance resolution is unchanged: `main` already computes `L = instanceLayout(o.instance ?? toolsInstance(execPath))`
  and `checkInterpreter`. Add `else if (cmd === 'uninstall') return await uninstall(sys, { L, user: o.user, dataDir:
  o['data-dir'] })` to the `if/else` chain in `main`. There is no switch; follow the chain. Add a usage line and the
  command to the header comment.
- `--user` is allowed only without an instance. It must name an existing non-root person, not a runner user
  (`guildwise-runner` or `guildwise-runner-*`).
- When the dedicated user does not exist and `SUDO_USER` has runner files (the `legacy_paths` rule), print
  `run uninstall --user <you> to remove the runner that runs as you`.

### Structure (new section `// ---- uninstall` in guildwise-admin.cjs)

```js
/** One thing this runner owns: shown in the list, then checked and removed on its own (a second run skips what is gone). */
// { key: 'service', label: 'Runner service guildwise-runner-uat (/etc/systemd/system/guildwise-runner-uat.service)',
//   present: () => boolean, remove: () => void }
function uninstallPlan(sys, L, ctx) -> { items: Item[], stays: string[], servers: {label, serverUrl, workstationId}[],
                                         others: string[], user: {name, uid, gid, home} | null }
function localWork(sys, ctx) -> { shifts: string[], deploys: string[], repos: {path, branch, ahead, dirty, saved}[], unknown: string[] }
async function uninstall(sys, { L, user, dataDir }) -> exit code
```

- `ctx` holds the runner user (`lookupUser`) or, when that user is gone, the progress record. It also holds the
  current-user person (from `--user`), the data root (`runnerDataRoot`), the pairing dirs (`pairingDirs`), and
  `others`: the other runners on this computer.
- **Other runners**, found from data only: the other layout users that exist (`guildwise-runner` when removing an
  instance; every `guildwise-runner-*` from `getent passwd` or `dscl . -list /Users`). Also every folder
  `/usr/local/lib/guildwise/<n>` with `n` matching `INSTANCE_RE`, not in `RESERVED_INSTANCES`, and not this instance.
  Also every unit or plist that matches the layout names.
- **Progress record**: `/var/lib/guildwise/uninstall[-<name>].json`, written with `writeRootFile`, 0600. It holds `{user,
  uid, home, mode: 'dedicated'|'current', servers: [...], startedAt}`, is written after the confirmation and before the
  first change, and is read with `readOwnedFile(sys, f, 0)` on a second run. It is removed just before the tools (step
  17).

### Flow

1. **Guards** (before anything is read; exit 2 with a clear message and no change):
   - `checkRoot` without the dry-run exemption: `uninstall --dry-run` also needs root. Without root, the runner's 0700
     home cannot be read, so the list would be wrong.
   - Refuse a runner user as the caller. Look at `SUDO_UID`/`SUDO_USER`, `PKEXEC_UID` and `DOAS_USER` in `sys.env`. A
     user named `guildwise-runner` or `guildwise-runner-*`, or a uid equal to any existing runner user's uid, is refused.
   - Refuse an agent session: any of `AOM_SHIFT_ID`, `AOM_SHIFT_TOKEN`, `AOM_IPC_SOCKET`, `AOM_SESSIONS_DIR`,
     `AOM_SCRATCH` in the environment.
   - Refuse when any ancestor process belongs to a runner user. Add a new `sys.ancestors()` returning `[{pid, uid}]`.
     The real system reads the `PPid:` and `Uid:` lines of `/proc/<pid>/status` on Linux, and runs
     `ps -o ppid=,uid= -p <pid>` up to pid 1 on macOS. Tests pass a list.
   - Without `--dry-run`, refuse unless stdin is a terminal. Add a new `sys.isTTY()` (real:
     `Boolean(process.stdin.isTTY)`). This card has no `--yes`; the desktop button is out of scope.
2. **Inventory**: build `uninstallPlan`. If no item is present and there is no record, print
   `Nothing of runner <user> is left on this computer.` and exit 0.
3. **Show the list**: `Will be removed:` with one label per present item. Then `Stays on this computer:` with the
   general programs (Homebrew, Node.js, git, gh, Claude Code, Docker Engine or Docker Desktop, Xcode command line tools
   and other programs you installed), your own folders and logins, the desktop app ("remove it as described in
   docs/RUNNER.md"), each other runner by name with its service, and the shared tools folder while another runner uses
   it. On WSL, also the distribution and its Windows task, with the `wsl --unregister` hint. Then the servers, each
   with: "Guildwise is not told: retire <label> on <serverUrl> (Computers page) after this."
   `--dry-run` stops here and exits 0. No file, user, group, unit or id range changes. Use only `readOnly` `mustRun`
   calls before this point.
4. **Local-only work** (`localWork`):
   - Shifts from `active-shifts/*.json`, named by the card ref in `msg`. Check the exact field in `ShiftStartSchema`
     (`packages/shared/src/protocol/runner.ts:3087`); fall back to `kind` and shift id.
   - Running deploys.
   - For every repository directly under `<home>/src` (`reposUnder`), and for every worktree `git worktree list
     --porcelain` names inside the home: the branches with commits on no remote (`git for-each-ref refs/heads` plus
     `git rev-list --count <b> --not --remotes`), the number of changed or untracked files (`status --porcelain -z
     --untracked-files=all`, parsed like `dirtyPaths`), and the `saved work` stash entries.
   - Run git as the runner user (`runuser -u <u> -- git -C <repo> -c core.fsmonitor= -c core.hooksPath=/dev/null …`;
     macOS `sudo -u <u> -H --`) with `allowFail` and a 30-second timeout. A repository that fails goes to `unknown`,
     and that counts as possible work.
   - In `--user` mode, scan `~/guildwise-runner/src` and run git as the person.
   - When anything is found, print it by name, e.g. `Agent working: GWP-123 (shift …)` or
     `~/src/app: branch feature-x has 3 commits not pushed; 5 files not saved; 1 saved-work stash`. Then ask for the
     loss word (below). Any other answer exits 1 with nothing changed.
   - With `--dry-run`, print this block as well (read-only), then exit.
5. **Confirmation**: `Type UNINSTALL to remove runner <user>:`. If local work was found, also ask
   `Type LOSE WORK to confirm that the work above may be lost:`. Compare exactly after trimming; any other answer exits
   1 with `Nothing was changed.`
6. **Write the progress record**, then run the items in this order, each with `present()` checked first:

| Step | Item | Linux | macOS | `--user` mode |
|---|---|---|---|---|
| 1 | Runner + merge check service | `serviceRemove(sys,{L})` (disables, stops, removes both units, daemon-reload) | `serviceRemove` (bootout, plist) | `disableOldService(sys, person)`, then remove the user unit file and its `wants` link as the person |
| 2 | Pairings | for each pairing id: `asRunner(sys, u, ['unpair', id])`, `allowFail`, 60 s; print the retire message per server whatever the result | same (`sudo -u`) | as the person: `runuser -u <p> -- <home>/.local/bin/guildwise-runner unpair <id>` |
| 3 | Processes, lingering | `loginctl disable-linger <u>`, `loginctl terminate-user <u>`, `pkill -KILL -u <u>` (all `allowFail`), then wait until `pgrep -u <u>` is empty (10 s), else stop with an error | `pkill -KILL -u <u>`, same wait | skipped (the person's own processes) |
| 4 | Old sudoers files, deploy-compose, apps conf | `removeFile` each | same | same, default layout |
| 5 | AppArmor profiles (rootlesskit, bwrap) | `apparmor_parser -R <f>` (`allowFail`), then `removeFile` | n/a | same, default layout |
| 6 | Subordinate ids | user exists: `usermod --del-subuids <s-e> --del-subgids <s-e> <u>` per range from `parseSubids`; user gone: rewrite `/etc/subuid` and `/etc/subgid` without lines whose name is exactly `<u>` (`writeRootFile`, 0644) | n/a | skipped (stays) |
| 7 | Docker Desktop ACLs | n/a | for each `/Users/<p>/.docker/run/docker.sock` that exists: `chmod -a <entry> <target>` for the 4 `macAclEntries` (`allowFail`) | n/a |
| 8 | App link of the person | read `operator` from `<data>/app-link.json` (`readOwnedFile`); remove exactly `operatorLinkPath(op, L)`, after `assertNoSymlinkBelow(op.home, …)`, as the person (`runuser`/`sudo -u` `rm -f --`) | same | same |
| 9 | Readers group | `groupdel <g>` | `dseditgroup -o delete <g>` | n/a |
| 10 | Settings folder | `L.etcDir` removed recursively (root-owned; refuse a link) | same | n/a |
| 11 | Old app state, migration marker | `L.appsStateDir` (print the `docker compose -p <prefix>… down` hint first when it holds projects), `L.migrateMarker` | same | n/a |
| 12 | Home folder | see "Safe removal" below | same | the runner's own paths, removed as the person: runner root, data dir, `~/.config/aom-runner`, the bin links (only links into the runner root), `~/guildwise-runner/src`; then `~/guildwise-runner` if empty |
| 13 | User | `userdel <u>`; then `groupdel <u>` when a group with that name and the user's gid is left | `dscl . -delete /Users/<u>` | never |
| 14 | Progress record | `fs.rmSync` | same | same |
| 15 | Root-owned tools | instance: `L.toolsDir` recursively (must equal `${ADMIN_DIR}/<name>`, `lstat` a real root-owned folder). Single runner: `docker/` and the `*.new`/`*.old` leftovers always; `guildwise-admin`, `node/` and `deploy-compose` only when `others` is empty (the desktop app calls the top-level tool for every runner). | same | only when no dedicated runner is left and `others` is empty |
| 16 | Shared folders | `rmdir` (never recursive) `/usr/local/lib/guildwise` and `/var/lib/guildwise` if empty; `/var/run/guildwise-app` recursively when `others` is empty | same | same |

Each step prints `Removed …` or `Already gone: …`. A failing step throws `AdminError` with what to do. Earlier steps
stay done, and the next run starts at the first item still present.

At the end print: "Runner <user> is removed. Still to do: retire <label> on <serverUrl> in Guildwise (Computers page)."
for each server, the list of what stayed, and "To install again: run the installer command from the server's Add a
workstation page (the same --instance name works)."

### Safe removal

- Home of a dedicated user: `checkSafeAbs(home)`. `path.posix.basename(home)` must equal `L.user`. The home must not be
  `/`, `/home`, `/Users`, `/var`, `/root` or any other user's home, and on macOS it must equal `L.macHome`. `lstat` must
  show a real directory owned by the user's uid (or an alias in tests), not a link.
- On Linux, refuse while `/proc/self/mountinfo` lists a mount point at or below the home. Rootless Docker or a sandbox
  left a mount; the step says so, and terminating the user and running again fixes it.
- Then `fs.rmSync(real, { recursive: true, force: true })` as root. Node unlinks symlinks and never follows them.
  Root is needed for the rootless Docker files owned by subordinate ids.
- Files in the person's home are removed only as the person, never by root. That is the `migrateFinish` pattern,
  with `assertNoSymlinkBelow` first.
- Everything else is an exact path from `L` or a fixed constant, never a path read from runner-owned data. The only
  exception is the operator name, which is checked with `checkUserName` and `requireUser`.

### Changes to `sys` (realSystem and fake system)

- `ancestors(): {pid:number, uid:number}[]` and `isTTY(): boolean`. These are new, and both are needed for the guards.
- Fake system (`apps/runner/test/admin/fake-system.ts`):
  - `userdel` removes the user from the map. `groupdel` and `dseditgroup -o delete` remove the group. `dscl . -delete`
    removes the user.
  - `getent passwd` with no name lists all users, and `dscl . -list /Users` lists them on macOS.
  - `pgrep -u` returns code 1 (no processes).
  - `runuser … git …` and `sudo -u … git …` are answered by `opts.handle`, which tests use to report dirty or
    unpushed repositories.
  - `ancestors: opts.ancestors ?? [{pid:1, uid:0}]` and `isTTY: () => opts.tty ?? true`.

### docs/RUNNER.md

- In "Two runners on one machine", add these rows to the table:
  - the merge check unit
  - pairings
  - lingering
  - the bwrap AppArmor profile
  - Docker Desktop ACLs (macOS)
  - the `/etc/guildwise-runner[-<name>]/` folder (not only `ca.pem`)
  - old app state
  - the desktop app link file
- Add a new section `### Uninstalling a runner` after it. It has:
  - the commands for Linux, macOS and WSL. For WSL, on Windows:
    `wsl -d guildwise-runner -u root /usr/local/lib/guildwise/guildwise-admin uninstall`, then optionally
    `wsl --unregister guildwise-runner`, `Unregister-ScheduledTask -TaskName "Guildwise runner"`, and remove the
    `vmIdleTimeout=-1` line from `%USERPROFILE%\.wslconfig`.
  - the ownership list (the table above, in short form)
  - what stays
  - the local-work warning
  - "retire it in Guildwise afterwards"
  - re-running after an interruption
  - reinstalling
  - removing the desktop app (Linux: the package manager; macOS: drag Guildwise.app to the Bin; Windows: Settings >
    Apps). This is text only; GWP-777 shows it in the web app.
- Add `uninstall` to the command list in "`guildwise-admin`".

## Risks

- **Deleting the wrong thing as root.** Every path comes from `L`, a constant or `lookupUser`. Each is checked by
  `checkSafeAbs`, the home rules above and `lstat` (no links). Person files are removed only as the person. Tests
  assert that the person's files and the other instance's files survive.
- **The running tool deletes itself.** The tools are the last item, and the record is removed before them. A run cut
  off between the two leaves only the tools, and the same copy removes them on the next run. An empty
  `/usr/local/lib/guildwise` left behind is harmless: the installer runs `mkdir -p` and `chown` on it.
- **`userdel` fails while processes run.** Step 3 waits until `pgrep` is empty and stops with an error otherwise.
- **The local-work check can be fooled by the runner user.** It is a warning for the person, not a security boundary:
  only the runner's own work is at stake.
- **macOS is covered only by fake-system tests.** Hardware checks happen later on the owner's Mac (card).
- **GWP-774 (Mac installer without Docker)** may change how Docker is set up on the Mac. Step 7 removes only the ACL
  entries that `dockerSet host` adds, and does nothing when none exist.
- **GWP-772** changes `saved-work.ts`. Only the `saved work` stash pattern is shared: keep the same regular expression
  (a comment points at `SAVED_WORK_RE`).

## Acceptance criteria → design → tests

New file `apps/runner/test/admin-uninstall.test.ts`. Run each block for `{instance: null}` and `{instance: 'uat'}`, and
for `platform: 'linux'` and `'darwin'`, with `describe.each`. "Install" means `apply --yes --docker rootless` (Linux)
or `--docker host --desktop-socket` (macOS) with `--ca-file`, then `readers add alice`, `app-link --for-user alice`,
`fix userns-bwrap` (Linux, with the restrict flag set to 1), and a `pairings.json` with two servers. All of this runs on
the same fake system.

| Acceptance criterion | Design | Test |
|---|---|---|
| Command exists, instance resolved like other commands | `main` chain and `L` | `uninstall` via the instance copy; the top-level copy with `--instance uat` is refused (existing rule); invalid name gives 64 |
| List before change; matches what the installer creates; docs list the same | `uninstallPlan` labels, steps 1-16 | snapshot of the file tree before install vs after a full uninstall: equal, except the items in "stays". Every item key appears in the output; a docs test greps RUNNER.md for each label key |
| `--dry-run` changes nothing | stops after step 3 or 4, `readOnly` calls only | hash of the fake root tree, users and groups maps, and no mutating call in `calls` (no `userdel`, `groupdel`, `usermod`, `systemctl disable`, …) |
| Confirmation word | step 5 | answers `y`, `yes`, an empty line, `uninstall`: exit 1 and the tree is unchanged; `UNINSTALL`: removal runs |
| Local-only work named, second confirmation | `localWork`, step 4 | an active shift file, a git handler reporting `ahead 2` and dirty files: each named in `out`; without `LOSE WORK`, exit 1 and nothing changed; with it, removal runs; an unreadable repository counts as work |
| Stops service, unpairs every server, removes all; unreachable server | steps 1-2, retire lines | `calls` hold `systemctl disable --now` for both units, one `runuser … unpair <id>` per pairing; the handler fails one unpair: the run finishes, exit 0, and the retire line for both servers is printed |
| Isolation; person folders; current-user runner keeps user and home | `others`, step 15 rule, `--user` mode | install `uat` and `prod`; uninstall `uat`: every `prod` path, unit, user, subid line and `/usr/local/lib/guildwise/prod` still there; the default runner's top-level tools stay while `uat` exists; alice's home untouched except her `app-link-uat.json`; `--user alice` removes only the listed runner paths, and alice's user and home stay |
| General programs stay and are named | `stays` | output contains Homebrew, Node.js, git, Claude Code, Docker; no call touches `/usr/bin`, `/opt/homebrew`, `brew`, `npm` |
| Resume after interruption; clean run exits 0 | `present()` per item, progress record | for each step k: a handler throws at step k+1; the second run completes and the tree matches the full-uninstall result. A third run prints "Nothing … is left" and exits 0 |
| Fresh install afterwards, same name | nothing left that blocks | after uninstall, `apply --yes --docker rootless --instance uat` exits 0; `useradd` and `groupadd` are called again; the subid range starts at the same value (`nextSubidStart`); `migrate-user` is not blocked by a marker |
| Refused as runner user, agent, without root | guards | `uid: () => 1000`; `SUDO_USER=guildwise-runner-uat`; an ancestor uid of the runner; `AOM_SHIFT_ID` set; no TTY: exit 2, tree unchanged, no mutating call. `--dry-run` without root is also refused |
| Tests for single and named runner, Linux and macOS | `describe.each` | as above |

Manual check (tester, not a unit test): on a Linux test machine or WSL distribution, install, uninstall, then install
again with the same instance name.
