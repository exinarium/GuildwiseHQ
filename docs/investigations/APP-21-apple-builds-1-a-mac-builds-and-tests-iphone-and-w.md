# Apple builds 1: a Mac builds and tests iPhone and Watch apps, started by hand

Design for card 1 of section 9 of the APP-7 report
(`docs/investigations/APP-7-file-exactly-one-card-owner-card-294-in-project-ap.md`, commit 7e4fcd139). It covers report
sections 1.4, 4, 5.4, 6, 8.1 and 10, plus the three points the owner added (other users on the Mac, room for later work,
the Seatbelt profile in a place of its own). Where this design and the APP-7 report differ, the reason is given; where
the card and the report differ, the card wins.

Scope: `apps/runner` only (TypeScript in `apps/runner/src`, the root-owned tool in `apps/runner/admin`), macOS only at run
time, no server change, branch `development`, nothing for `release/guildwise2.0`.

All names below are invented. The build user is `_gwapple1`, a Guildwise app user is `guildwise-runner` (the private
space the installer makes), a person is "the owner of the Mac". No real person, computer or address is named.

## 0. Summary of the decisions

| # | Question | Decision |
|---|---|---|
| D1 | Home of the command group | A new folder `apps/runner/src/apple/` with `registerAppleCommands(program)`, called in `buildProgram()` (`apps/runner/src/cli.ts`) next to `registerSetupCommand(program)`. Not `src/apps/`: that folder is the automated-app integrations (GitHub App, providers). |
| D2 | Who does the root work | **`guildwise-admin`** gains `apple setup` and `apple remove`. The root work cannot live in the TypeScript code: the rule of R20 / rv7-12 is that root never runs a file the Guildwise app's user can rewrite, and the setup script (served by `apps/server`, which this card may not change) installs exactly one root-owned program, `guildwise-admin`. `guildwise-runner apple setup` runs (or prints) the one `sudo guildwise-admin apple setup ...` command, so the admin password is asked once. |
| D3 | What the broker is | A root-owned **copy of `guildwise-admin`** at `/Library/GuildwiseApple/broker` (root:wheel 0755). When the file runs as that copy (`__filename === BROKER_PATH`) it takes only the broker verbs `hello`, `run`, `reset`, `stop` and nothing else. No second file has to be shipped, it runs on the bundled root-owned Node, and it can be updated only by an admin (re-running `apple setup`). |
| D4 | Paths | Everything machine-wide lives in `/Library/GuildwiseApple` (no space). The report's `/Library/Application Support/GuildwiseApple` is not used: a sudoers command path with a space needs escaping, and `guildwise-admin` already refuses spaces in paths that end up in sudoers lines (`SAFE_ABS_RE`). |
| D5 | Runner ↔ broker | Only through `sudo -n -u _gwapple1 -- /Library/GuildwiseApple/broker <verb> ...`: stdin carries the recipe and the source, stdout carries the result as a tar stream, stderr carries progress lines, the exit code says how it ended. There is no folder both can write. The Guildwise app never reads the build user's files; it parses the stream itself and trusts nothing in it. |
| D6 | Recipe | A JSON file **read from the commit** with git (`git cat-file blob <sha>:.guildwise/apple-recipe.json`, or `--recipe <path in the commit>`). The working folder is never read, not even for the recipe. |
| D7 | Seatbelt profile | Its own file `apps/runner/src/box/macos-apple-profile.ts` (the loose profile of report 4.2), with a test of its exact text. `apple setup` hands the rendered text to `guildwise-admin apple setup --profile <file>`, which checks the required rules and installs it root-owned per person. The broker only ever uses the installed copy. |
| D8 | Stop and start | `apple stop` writes a flag in a folder that only the Guildwise app's user can write (the build user only reads it), kills every process of the build user through the broker, then resets. No password, no network. `apple start` removes the flag. A machine-wide flag written by an admin is reserved for card 6 and already honoured when present. |
| D9 | Users setup did not make | A root-owned **mark** per person records the build user's name, user id, group id and the user record's `GeneratedUID`. Remove, reset and every process kill first check the mark (root-owned, not writable by group or others, no link, every parent the same) and the live user record against it, immediately before the action. A user that already existed with that name is refused at setup and never marked. |
| D10 | Room for later | Per-person folders `people/<slot>/` and one sudoers file per slot (second person); a `kinds` map whose simulator kinds share one shape, with `tablet` a reserved name (tablet kind); a reserved top-level `packages` key and a `steps` list in the result (package step). Card 1 refuses the reserved names with a plain "not in this version" message. |

Consequence of D2 to accept at the design gate: Apple builds need the root-owned tools. They are there on every Mac set
up with a private space (the default). A Mac set up with `--runner-user current` and without the root tools gets a plain
message ("Apple builds need the Guildwise app's own tools for administrators; run the setup of the Guildwise app again
with a private space"), and nothing changes. After this card ships, the owner re-runs the setup of the Guildwise app once
on the Mac so the new `guildwise-admin` is installed (step 0 of the Mac steps, section 12).

## 1. Commands

All six are under `guildwise-runner apple`. Each one first checks `process.platform === 'darwin'`; on anything else it
prints `Apple builds run only on a Mac (this computer runs <platform>). Nothing was changed.` and exits 2 without a
single call to the host interface (test 13).

| Command | Runs as | Password | What it does |
|---|---|---|---|
| `apple setup [--wall-minutes n] [--runs-per-day n] [--waiting n] [--disk-floor-gb n] [--run-write-gb n]` | the Guildwise app's user | once (sudo) | Renders the profile to `<data>/apple/profile.sb`, then runs `sudo <admin tool> apple setup --for <this user> --profile <file> [limits]` with the terminal attached. When this user cannot use sudo (a private-space user, or no terminal) it prints that exact command for an administrator and exits 3, changing nothing. |
| `apple check [--json]` | the Guildwise app's user | none | Reads the fixed paths, asks the broker `hello` through the sudo line, prints one line per item (ok / problem + fix). Changes nothing. Exit 0 all ok, 1 a problem. |
| `apple run <folder> --commit <commit> --kind build\|phone\|watch [--recipe <path in the commit>] [--out <new folder>] [--json]` | the Guildwise app's user | none | Section 5. |
| `apple stop` | the Guildwise app's user | none | Section 7. |
| `apple start` | the Guildwise app's user | none | Section 7. |
| `apple remove` | the Guildwise app's user | once (sudo) | Runs (or prints) `sudo <admin tool> apple remove --slot 1`, then removes `<data>/apple` once the mark is gone. |

`<admin tool>` is `adminCommand(['apple', ...], instance)` from `apps/runner/src/setup/admin-command.ts` (the instance's
own copy for a named instance). `<data>` is `resolveDataDir()` (`apps/runner/src/paths.ts`). In private-space mode a
person types the command through the short command `/usr/local/bin/guildwise-runner` (which runs it as the Guildwise
app's user); the printed admin command is then one `sudo` in the same terminal, so the password is asked once.

`check`, `run`, `stop` and `start` refuse to work when the current user is not `mark.runnerUser`
(`Apple builds on this Mac belong to guildwise-runner; run this as that user.`).

Texts people read follow the plain words of `packages/shared/src/plain-words/words.ts`: "the Guildwise app", "computer",
"private space", never "runner", "sandbox", "workstation" in messages or docs (the command name itself stays). The
builder adds `apps/runner/src/apple` to `packages/shared/src/plain-words/core-scope.ts` only if `pnpm` checks pass with it;
otherwise the messages follow the words by hand.

## 2. The macOS interface

### 2.1 Why there are two declarations of one interface

The Guildwise app side (TypeScript) and the root-owned side (`guildwise-admin`, plain CommonJS that may import only
`node:` modules) both talk to macOS. The root-owned file can never import the TypeScript code (the Guildwise app's user
could rewrite it). So the interface is declared once in TypeScript, `AppleSystem` in `apps/runner/src/apple/system.ts`,
and `guildwise-admin` keeps its existing `sys` object (`realSystem()`), extended with the same three new members.
One fake, `apps/runner/test/apple/fake-mac.ts`, built on `apps/runner/test/admin/fake-system.ts`, implements both, so every
test on Linux runs against the same pretend Mac. A test keeps the two member lists equal (as a test already keeps
`RUNNER_FLOOR` equal across the two worlds).

### 2.2 The interface

```ts
// apps/runner/src/apple/system.ts
export interface MacUser { name: string; uid: number; gid: number; generatedUid: string; home: string; shell: string; hidden: boolean }
export interface Lstat { uid: number; gid: number; mode: number; size: number; isFile: boolean; isDir: boolean; isLink: boolean }
export interface Ran { code: number | null; signal: string | null; stdout: Buffer; stderr: string }
export interface Started {
  pid: number;
  stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream;
  exited: Promise<{ code: number | null; signal: string | null }>;
}
export interface AppleSystem {
  platform: NodeJS.Platform;
  /** the user this process runs as */
  me(): { name: string; uid: number };
  /** `dscl . -read /Users/<name> UniqueID PrimaryGroupID GeneratedUID NFSHomeDirectory UserShell IsHidden`; null when absent */
  user(name: string): MacUser | null;
  /** lstat, never following a link (the fake reports root ownership for fixture files) */
  lstat(path: string): Lstat | null;
  /** a program to its end, no shell, fixed PATH, capped output: git, dscl, sudo -n ... hello|reset|stop, id */
  run(cmd: string, args: readonly string[], opts?: { input?: Buffer | string; timeoutMs?: number; maxBytes?: number; tty?: boolean; cwd?: string }): Promise<Ran>;
  /** a long program with streams (the broker run) */
  start(cmd: string, args: readonly string[], opts?: { cwd?: string }): Started;
  now(): Date;
  isTTY(): boolean;
}
```

Root side (`guildwise-admin` `sys`, existing members kept): `run`, `chown`, `fchown`, `uid`, `ask`, `isTTY`, `now`,
`out`, `err`, `root` (system paths mapped into a temp folder in tests), plus new: `start(cmd, args, opts)` (the long
`xcodebuild` children with streams), `killAllOfMine()` (`process.kill(-1, 'SIGKILL')`: on macOS this reaches every process
of the caller's own user id except the caller itself, so as the build user it can never reach anyone else) and
`statfs(path)` (`fs.statfsSync`, free space).

Every macOS program is reached only through `run`/`start`: `dscl`, `dseditgroup`, `dsmemberutil`, `sudo`, `visudo`,
`pgrep`, `pkill`, `chmod`, `xcodebuild`, `xcrun simctl`, `xcrun xcresulttool`, `security`, `sandbox-exec`, `nice`, `tar`,
`sh`. Plain file reads and writes in folders the process owns use `node:fs` directly (they are not macOS calls); the
fake maps ownership for the admin-only checks.

## 3. Disk layout

### 3.1 On the Mac, machine-wide (root-owned)

```
/Library/GuildwiseApple/                         root:wheel 0755   APPLE_ROOT
  broker                                         root:wheel 0755   copy of guildwise-admin; the sudo lines name it
  stopped                                        (reserved, card 6) the admin's stop switch for every person; honoured if present
  lock                                           (reserved, card 6) the machine lock between people
  queue/                                         (reserved, card 6) waiting tickets between people
  people/                                        root:wheel 0755
    1/                                           root:wheel 0755   slot 1 = the first person (card 6 adds 2, 3, ...)
      mark.json                                  root:wheel 0644   the admin-only mark (3.3)
      limits.json                                root:wheel 0644   the limits of 8.1 for this person (section 6)
      profile.sb                                 root:wheel 0644   the Seatbelt profile for this build user (section 9)
      home-template/                             root:wheel 0755   the clean home the reset restores (4.3)
      control/                                   <runner user>:wheel 0755   written by the Guildwise app's user only
        stopped                                  the stop flag of `apple stop`
      home/                                      _gwapple1:_gwapple1 0700   the build user's home
        runs/<run id>/{src,derived,results,tmp}  one folder per run, removed by the reset
        Library/Developer/CoreSimulator/Devices  the build user's simulators (kept, erased after every run)
/etc/sudoers.d/guildwise_apple_1                 root:wheel 0440   exactly one line (4.4)
```

Every parent of `APPLE_ROOT` (`/`, `/Library`) must be root-owned and not writable by group or others; setup and check
verify it. File names in `/etc/sudoers.d` contain no `.` (sudo skips such names) and do not start with the Guildwise app
user's name (`guildwise-admin verify` reports those as a leftover grant).

### 3.2 The Guildwise app's own data (per person, no admin needed)

```
<data>/apple/                0700
  profile.sb                 the rendered profile handed to `guildwise-admin apple setup --profile`
  run.lock                   one run at a time (pid + start time; stale when the pid is gone)
  queue/<queued-at>-<id>     waiting runs (pid), at most `waiting`
  history.jsonl              one line per started run {id, at, kind, commit, state}: the daily count
  active.json                the run whose reset is not confirmed yet (a reset runs first on the next command)
  runs/<run id>/             0700: source.tar (removed after the hand-over), full.log (kept 7 days), result/
```

### 3.3 The mark

`people/<slot>/mark.json`, written by `guildwise-admin apple setup` as root, only right after setup created the user
and group itself:

```json
{
  "v": 1,
  "slot": 1,
  "buildUser": "_gwapple1",
  "uid": 399,
  "gid": 399,
  "userGeneratedUid": "<the GeneratedUID dscl shows for the user>",
  "groupGeneratedUid": "<the GeneratedUID of the group>",
  "home": "/Library/GuildwiseApple/people/1/home",
  "runnerUser": "guildwise-runner",
  "runnerUid": 499,
  "createdAt": "2027-01-01T10:00:00.000Z",
  "madeBy": "guildwise-admin apple setup"
}
```

`markCheck(slot)` (both sides, same rules, same tests) passes only when:

1. `mark.json` is a regular file (not a link), owned by uid 0, mode without group or other write, at most 4 KB, valid
   JSON of exactly these keys, `v === 1`, `slot` equal to the folder, names matching the name rules (3.4), `home` equal
   to `APPLE_ROOT/people/<slot>/home`;
2. `people/<slot>`, `people`, `APPLE_ROOT`, `/Library` and `/` are real folders owned by uid 0 without group or other
   write;
3. the live user record `dscl . -read /Users/<buildUser>` exists and has the same `UniqueID`, `PrimaryGroupID`,
   `GeneratedUID` and `NFSHomeDirectory`; the group record has the recorded gid and `GeneratedUID`;
4. the user is not an administrator (`dsmemberutil checkmembership -U <user> -G admin` says not a member) and not in
   `_developer`.

The check returns a reason in plain words for each failure ("the mark is not owned by an administrator", "the user
_gwapple1 has user id 501, the mark says 399", "there is no mark for this person", ...).

**When it runs**: at the start of every command, and again **immediately before** each process kill and each home
reset or removal (in the broker and in `guildwise-admin apple remove`), not once per command. The broker additionally
checks that its own `process.getuid()` equals `mark.uid`. A test changes the mark between two steps and shows the
second step is refused (card point a).

### 3.4 Name and path rules (one module, `apps/runner/src/apple/names.ts`, mirrored in `guildwise-admin`)

| What | Rule |
|---|---|
| build user | `_gwapple<slot>`, slot 1-9 (card 1 accepts only 1) |
| Guildwise app user (`--for`) | `^[a-z_][a-z0-9_-]{0,31}$`, exists, uid ≠ 0, not a build user name |
| run id | `^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$` (local time + 4 random hex), made by the Guildwise app |
| commit | full 40 or 64 hex, lower case, after `rev-parse` |
| `projectPath`, container, test plan, helper file | relative, `^[A-Za-z0-9._][A-Za-z0-9._ -]{0,127}$` per part, at most 8 parts, no `.` or `..` part, no leading `/`, no `\`, no control character |
| container file | ends `.xcodeproj` (project) or `.xcworkspace` (workspace) |
| scheme, test plan | `^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$` |
| device type name | `^[A-Za-z0-9][A-Za-z0-9 ().,-]{0,63}$` without `=` (it cannot add keys to `-destination`); matched exactly against `simctl list devicetypes` |
| `onlyTesting` entry | `^[A-Za-z0-9_]+(/[A-Za-z0-9_]+){0,2}$`, at most 50 |
| simulator name | fixed: `gw-phone`, `gw-watch` (later `gw-tablet`) |
| simulator udid | `^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$` |
| helper | `cmd[0]` is `python3` (mapped to `/usr/bin/python3`); other words follow the path rule; `port` 1024-65535 |
| result entry names | `counts.json`, `failures.json`, `steps.json`, `full.log`, `shots/<name>.png` with `<name>` `^[A-Za-z0-9._-]{1,80}$` |

## 4. What setup makes, and the sudo line

### 4.1 `guildwise-admin apple setup --for <user> --profile <file> [--slot 1] [limits] [--dry-run]`

Root, darwin only, bundled Node only (the existing `checkInterpreter`, `checkRoot`, `checkPlatform`). In order, each
step printing one plain line and each idempotent on a re-run:

1. **Checks before any change.** `--for` exists, is not root and not a build user; `/etc/sudoers` contains the
   `#includedir /private/etc/sudoers.d` (or `@includedir`) line; `/` and `/Library` are root-owned and not writable by
   group or others; `--profile` is a regular file (no link), at most 64 KB, and passes the profile rules (9.3).
2. **The slot.** If `people/1/mark.json` exists: `markCheck` must pass (re-run mode: nothing about the user changes). If
   it does not exist and a user or group named `_gwapple1` exists: **refuse, exit 3, nothing changed**
   (`A user called _gwapple1 is already on this Mac and was not made by this setup. It is left alone.`). Card 1 refuses
   `--slot` other than 1 (`A second person on this Mac comes in a later version.`).
3. **Group and user** (only when there is no mark): a free id from 399 down to 300 that is free as both a user id and a
   group id (`dscl . -list /Users UniqueID`, `/Groups PrimaryGroupID`; the Guildwise app's own user takes 499-400, so the
   ranges never meet). `dseditgroup -o create -i <id> -r "Guildwise Apple builds" _gwapple1`; `dscl . -create
   /Users/_gwapple1` with `UserShell /usr/bin/false`, `RealName "Guildwise Apple builds"`, `UniqueID <id>`,
   `PrimaryGroupID <id>`, `NFSHomeDirectory <home>`, `IsHidden 1`, `Password *`. No group is added; if `dsmemberutil`
   finds it in `admin` or `_developer` setup stops with an error (it never removes a membership of a user it did not
   make).
4. **Folders** with `ensureOwnedDir` (no symlink followed): `APPLE_ROOT`, `people`, `people/1`, `home-template`
   root 0755; `home` build user 0700; `control` owned by `--for` 0755. The template holds `Library/`,
   `Library/Preferences/`, `Library/Caches/` and `runs/`, nothing else.
5. **The mark** (3.3), with the `GeneratedUID`s read back from `dscl` after creation. `writeRootFile`, 0644.
6. **limits.json** (section 6), 0644.
7. **The broker**: the running `guildwise-admin` file (`L.adminPath`) copied with `writeRootFile` to
   `APPLE_ROOT/broker`, 0755. **The profile**: the checked text to `people/1/profile.sb`, 0644.
8. **The sudo line** (4.4): written to a temp name with a `.` in `/etc/sudoers.d` (sudo never reads it), checked with
   `visudo -cf <temp>`, set to root:wheel 0440, renamed to `guildwise_apple_1`. A failed `visudo` removes the temp file
   and stops.
9. **The probe**: `sudo -u _gwapple1 -- APPLE_ROOT/broker hello` (root may do this without a rule). It prints the Xcode
   found, the simulator runtimes, and `signing identities the build user can reach: 0`. More than 0 is a problem line
   (`Remove them from the build user; builds never sign.`).
10. **Home folders open to others** (4.2).
11. A closing summary: what was made, `guildwise-runner apple check` to confirm, the steps in docs.

### 4.2 Home folders open to others (card 2e)

`dscl . -list /Users NFSHomeDirectory`; for each user with a home folder that exists (people and hidden users alike,
the build user excepted), `lstat`: a real folder whose mode gives group or others read or enter (`mode & 0o055`) is
"open". Setup prints them all:

```
These home folders can be opened by other users of this Mac, the builds included:
  /Users/<name>   (mode 755)
Close them to everyone but their owner (chmod 700)? Web sharing from ~/Sites stops working for a closed folder. [y/N]
```

Only a typed `y` or `yes` on a terminal changes anything: `chmod 700` on each listed folder (not recursive, never
through a link; `/bin/chmod -h 700 <path>` after a fresh `lstat`). Anything else, no terminal, or `--dry-run`: nothing
changes, and the line `Nothing was changed. To close one yourself: chmod 700 <path>` is printed. `/Users/Shared` is
named as open by design and never changed. Test 10 shows that no `chmod` call happens on a no.

### 4.3 The full reset (report 4.2), done by the broker as the build user

`reset(reason)`:

1. `markCheck` and `getuid() === mark.uid`.
2. `markCheck` again, then `killAllOfMine()`; repeat until `pgrep -U <uid>` lists only the broker itself, at most 10
   rounds over 5 seconds. What survives is a failed step.
3. `xcrun simctl shutdown all`, then `xcrun simctl erase all` (timeouts 120 s each).
4. `markCheck` again, then the home: every entry of `home` except `Library/Developer/CoreSimulator/Devices` is removed
   (`/usr/bin/chflags -R nouchg`, `/bin/chmod -R u+rwX`, then remove, never following a link; the parents are checked to
   be real folders). When step 3 failed, `Library/Developer/CoreSimulator` is removed as well (the devices are made
   again on the next run). Then the template is copied in (`fs.cpSync`, links not followed; the template holds none).
5. Check: no process of the build user, `runs/` empty, no `Library/LaunchAgents`, no `Library/Keychains`.
6. stdout: `{"v":1,"ok":true|false,"steps":[{"name":"processes|simulators|home|check","ok":...,"detail":"..."}]}`; exit
   0 when every step passed, 1 otherwise.

The broker runs the reset at the start of every `run` (so a crash of anything earlier never leaves a dirty home for the
next run) and in the `finally` of `run`. The Guildwise app **also** calls the `reset` verb after every run child has
ended, whatever the end (section 5.3), because a killed broker runs no `finally`. The reset is idempotent.

### 4.4 The sudo line

File `/etc/sudoers.d/guildwise_apple_<slot>`, root:wheel 0440, exactly this one line and a newline:

```
<runner user> ALL=(_gwapple<slot>) NOPASSWD: /Library/GuildwiseApple/broker
```

For the private-space default: `guildwise-runner ALL=(_gwapple1) NOPASSWD: /Library/GuildwiseApple/broker`.

- The target is the build user only (no `ALL`, no root, no group part), the command is the one broker path with no
  wildcard, and there is no `SETENV` and no `Defaults` change, so sudo's `env_reset` stays. No argument pattern is used:
  the broker's own fixed argument grammar is the contract (section 8), and argument wildcards in sudoers are easy to get
  wrong.
- The Guildwise app always calls it with `-n` (never prompts): a missing line fails at once with a plain message.
- `sudoersLine(runnerUser, slot)` is a pure function in `guildwise-admin` (exported) and test 4 checks its exact text,
  and that it refuses a root target, a name outside the rules and any other slot shape.
- `guildwise-admin apple remove` removes the file only when its content equals
  `sudoersLine(mark.runnerUser, mark.slot)`.
- `guildwise-admin verify` is unchanged: it flags only files named after the Guildwise app user. The builder adds one
  test that `verify` does not report `guildwise_apple_1`.

### 4.5 `guildwise-admin apple remove --slot 1 [--dry-run]`

Removes what setup made for that slot and nothing else:

1. `markCheck`. Missing or failing: **refuse, exit 3, change nothing**, and say what was found (`There is no mark for
   slot 1, so nothing here is known to be made by setup. Nothing was removed.`).
2. `markCheck`, then as root `pkill -KILL -U <mark.uid>`, repeated until `pgrep -U <mark.uid>` is empty (at most 10 s).
3. `markCheck`, then `dscl . -delete /Users/_gwapple1`; `dseditgroup -o delete _gwapple1` only when the group still has
   the recorded gid and `GeneratedUID`.
4. `markCheck` on the recorded values (the user record is gone, so the saved ones from step 1 are used), then the home:
   the path must equal `mark.home`, be a real folder owned by `mark.uid`; removed with `fs.rmSync` (never follows a
   link).
5. The sudo file, only when its content equals the line for this mark.
6. `people/1/` entries by their fixed names (`control/stopped`, `control`, `home-template`, `profile.sb`,
   `limits.json`, then `mark.json` last), then `people/1` if empty.
7. When no `people/<n>` is left: `broker`, then `people`, then `APPLE_ROOT` if empty. A file there that setup does not
   make is left and named (`/Library/GuildwiseApple/notes.txt was not made by setup; left as it is.`).

Simulator runtimes and Xcode (system-wide) are never touched. Then `guildwise-runner apple remove` removes
`<data>/apple` once `people/1/mark.json` is gone (it checks, it does not assume).

## 5. `apple run`

### 5.1 Steps on the Guildwise app side (`apps/runner/src/apple/run.ts`)

1. Platform; `markCheck(1)`; current user is `mark.runnerUser`.
2. `control/stopped` or `APPLE_ROOT/stopped` present: refused (`Apple builds are stopped on this Mac. Start them
   with guildwise-runner apple start.`), exit 2.
3. `active.json` present: the reset verb runs first; a failed reset refuses the run (`The build user is not clean ...`).
4. Limits on this side (section 6): daily count, waiting line, then the run lock.
5. Git, exactly these commands (test 3 and the "never the working folder" test compare the full argv list), with the
   environment `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, no `GIT_DIR`/`GIT_WORK_TREE` from the caller, and
   `G = ['git', '-C', <folder>, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']`:
   1. `G rev-parse --verify --end-of-options <commit>^{commit}` → full sha (checked by the rule);
   2. `G cat-file blob <sha>:<recipe path>` (at most 64 KB) → recipe (5.2);
   3. `G ls-tree -d <sha> -- <projectPath>` must list the folder; `G cat-file -e <sha>:<projectPath>/<container>`;
   4. `G archive --format=tar <sha> -- <projectPath>` to `<data>/apple/runs/<id>/source.tar`, stopped past
      `sourceMaxBytes`;
   5. `G ls-tree -r -z --name-only <sha> -- <projectPath>` → files that `export-ignore` left out, listed in the result.
   None of these reads a working-tree file: `cat-file`, `ls-tree` and `archive <sha>` read the object store; no
   `textconv`, no `--worktree-attributes`. `<folder>` is only where the repository is.
6. Source checks with the strict tar reader (`tar-read.ts`, shared with the results): the first entry may be git's
   `pax_global_header` (type `g`), whose `comment=` must equal the sha; type `x` headers only for `path`; regular files,
   folders and symlinks whose target is relative and stays inside `projectPath`; anything else (hard links, devices,
   fifos, absolute or `..` names, a second `g`) refuses the run. Secret masks refuse it too: `.env*`, `*.p12`, `*.p8`,
   `*.cer`, `*.mobileprovision`, `*.key`, `*.pem` (`This commit holds a file that looks like a key or certificate
   (ios/AuthKey.p8). Builds never sign; remove it from the commit.`).
7. `active.json` is written, then the broker is started (5.3).

### 5.2 The recipe format

File (default `.guildwise/apple-recipe.json`, read from the commit):

```json
{
  "version": 1,
  "projectPath": "ios",
  "container": { "project": "Caller.xcodeproj" },
  "kinds": {
    "build": { "targets": [ { "scheme": "Caller", "platform": "iOS" }, { "scheme": "CallerWatch", "platform": "watchOS" } ] },
    "phone": { "scheme": "Caller", "device": "iPhone 17", "testPlan": "Caller", "onlyTesting": ["CallerTests"] },
    "watch": { "scheme": "CallerWatch", "device": "Apple Watch Series 12 (46mm)", "pairWith": "phone" }
  },
  "helper": { "cmd": ["python3", "mock.py"], "port": 8443 }
}
```

- `zod` strict objects at every level (`.strict()`): an unknown key anywhere refuses the recipe with its path
  (`kinds.phone.sign: not a recipe setting`).
- `container` is exactly one of `{ project }` or `{ workspace }`.
- `kinds` must hold the requested kind; other kinds may be present. Keys allowed in `kinds`: `build`, `phone`, `watch`.
  `tablet` is **reserved**: refused with `The tablet kind comes in a later version of the Guildwise app.`
- `build.targets`: 1-8 entries, `platform` is `iOS` or `watchOS` (simulator only by construction).
- `phone` and `watch` share one shape ("simulator test"): `scheme`, `device`, optional `testPlan`, optional
  `onlyTesting`; `watch` adds `pairWith: "phone"` (only that value), which needs `kinds.phone.device`.
- `helper` optional; used by `phone` and `watch` only.
- `packages` (top level) is **reserved**: refused with `A package step comes in a later version of the Guildwise app.`
- `version` must be `1`.

Report 1.4 had `build: { schemes: [...] }`. This design uses `targets` with a platform, because a build-only step needs
a generic simulator destination per scheme and a watch scheme cannot build for an iOS destination.

How later cards fit without changing the format (card point b):

| Later | What it adds | Why nothing here changes |
|---|---|---|
| Tablet kind (report card 10) | `kinds.tablet` with the simulator-test shape, simulator `gw-tablet` | The name is already reserved and the shape already exists; the result's `kind` is a string of the kinds list. |
| Package step (report card 9) | top-level `packages` (for example `{ "resolved": "Package.resolved" }`), a `resolve-packages` entry in `steps` | The key is reserved; `steps` in the result is a list (section 10). |
| Second person (report card 6) | `people/2/`, `_gwapple2`, `guildwise_apple_2`, the reserved machine `lock`, `queue/` and `stopped` | Every per-person thing is already under `people/<slot>/` and the sudo file name carries the slot; the Guildwise app data is per person already. |

### 5.3 The broker run and the reset afterwards

Started with exactly:

```
/usr/bin/sudo -n -u _gwapple1 -- /Library/GuildwiseApple/broker run --run <id> --kind <kind>
```

- **stdin**: one JSON line (at most 64 KB)
  `{"v":1,"run":"<id>","kind":"phone","commit":"<sha>","recipe":{...checked recipe...},"sourceBytes":N,"sourceSha256":"<hex>"}`,
  then exactly `N` bytes of `source.tar`.
- **stderr**: progress lines, shown to the person after the Guildwise app strips control characters and cuts each line to
  500 characters and the whole to 2,000 lines.
- **stdout**: the result as a tar stream (section 10), read as it arrives, with the caps enforced while reading.
- **End**: the Guildwise app waits for the child. It also keeps a wall-time backstop of `wallMinutes + 2` minutes; past
  it, it calls the `stop` verb (7.1). Whatever the end (exit 0, a refusal, a timeout, a stop, a signal, a broken
  stream, an exception in the Guildwise app), the `finally` calls
  `sudo -n -u _gwapple1 -- /Library/GuildwiseApple/broker reset` under the reset lock, and removes `active.json` only when
  that reset says `ok`. An interrupted `apple run` (Ctrl-C) stops the broker the same way before it exits.

State mapping for `result.json`: `passed` (every step ok, `failed === 0`), `failed` (tests ran, some failed),
`build_failed` (a build step failed), `timeout` (exit 124 or the backstop), `stopped` (the stop flag was set during the
run), `limit` (disk or write limit), `refused` (exit 75 with its reason), `error` (anything else, a crash included:
`The build ended unexpectedly (signal SIGSEGV).`).

## 6. The limits (report 8.1)

`limits.json` (written by setup from defaults or the flags, read by both sides; the server can never raise them):

| Limit | Default | Range | Where it is enforced | Test |
|---|---|---|---|---|
| `wallMinutes` | 30 | 5-60 | broker timer (kills its children, reset, exit 124); backstop in the Guildwise app at +2 min | a fake run that never ends → `timeout`, reset called |
| one run at a time | - | - | `run.lock` in `<data>/apple` (exclusive create, pid; stale when the pid is gone) | second run while one holds the lock waits, never overlaps |
| `waiting` | 5 | 0-20 | `queue/` tickets; the next one past it is refused | sixth waiting run refused, nothing started |
| `runsPerDay` | 40 | 1-500 | `history.jsonl`, day by the Mac's clock | 41st run of a day refused; next day allowed |
| `sourceMaxBytes` | 200 MB | 1 MB-200 MB | archive stream stopped past it; broker refuses a larger `sourceBytes` and stops reading | 200 MB + 1 refused before the broker starts |
| short log | 200 KB | fixed | `log.txt` made by the Guildwise app: error lines first, then warnings, then the tail | a 50 MB log gives a 200 KB `log.txt`, errors on top |
| full log | 20 MB | fixed | cut while reading the stream; kept 7 days in `runs/<id>/full.log` (0600), pruned at each command | cut at 20 MB, old ones pruned |
| pictures | real PNG, ≤ 8 MB each, ≤ 50, ≤ 100 MB total | fixed | the Guildwise app (section 10) | each cap |
| `diskFloorGb` | 30 | 5-500 | broker, `statfs` on the home volume before the run → refused `disk` | fake free space below → refused, reset still runs |
| `runWriteGb` | 20 | 1-200 | broker, size of the run folder every 30 s → stop, state `limit` | fake size above → `limit`, reset |
| processes | 2000 | fixed | `ulimit -u` in the command prefix | exact argv |
| CPU time per process | 3600 s | fixed | `ulimit -t` in the command prefix | exact argv |
| priority | nice 10 | fixed | `/usr/bin/nice -n 10` in the prefix | exact argv |
| run queued 24 h | - | - | not in card 1: there is no queue beyond live processes; card 4 | - |
| per person | - | - | not in card 1 (one person); card 6 | - |

## 7. Stop and start (report 5.4)

### 7.1 `apple stop`

1. `markCheck`.
2. Write `control/stopped` (`{"at": "...", "by": "apple stop"}`), exclusive create or replace. From now on the Guildwise
   app refuses new runs and the broker refuses `run`.
3. `sudo -n -u _gwapple1 -- broker stop`: `markCheck`, `getuid() === mark.uid`, `markCheck` again, `killAllOfMine()`
   until `pgrep -U <uid>` shows only itself. This ends the running broker, `xcodebuild`, the helper and every simulator
   process of the build user at once.
4. The reset verb, under the reset lock (if an `apple run` process is still alive it does the same reset; the lock makes
   the two wait for each other, and the reset is idempotent).
5. Prints `Apple builds are stopped. The build user was reset. guildwise-runner apple start allows runs again.`

Nothing here uses the network or the server: the flag is a local file and sudo is local. Test 8 runs it with the
fake's network switched off (any network call throws) and with a run stopped halfway.

### 7.2 `apple start`

`markCheck`; refuses when `APPLE_ROOT/stopped` exists (reserved for the admin's stop of card 6: `An administrator of this
Mac stopped Apple builds for everyone.`); refuses when `active.json` is still there and a reset fails; otherwise
removes `control/stopped` and prints `Apple builds can run again.`

## 8. The broker contract

`/Library/GuildwiseApple/broker <verb> [options]`, run only by sudo as the build user.

| Verb | Options | stdin | stdout | Exit |
|---|---|---|---|---|
| `hello` | none | none | one JSON line: `{v, user, uid, markOk, xcode: {path, version, firstLaunchOk}, runtimes: [...], deviceTypes: [...], identities, freeGb, simulatorService: "own"|"other"|"none", stopped}` | 0 |
| `run` | `--run <id> --kind <kind>` | header line + source (5.3) | result tar (section 10) | 0 done (pass or fail inside); 75 refused (one JSON line on stderr `{"refused":"stopped|disk|busy|input|device"}`); 77 not the build user of the mark; 124 wall time |
| `reset` | none | none | reset JSON (4.3) | 0 ok; 1 incomplete; 77 |
| `stop` | none | none | `{v, killed: n, left: n}` | 0 none left; 1 some left; 77 |

Anything else (another verb, an extra option, a repeated option, a value outside its rule) exits 64 and does nothing.
In broker mode the file never reaches the `guildwise-admin` commands, and the `guildwise-admin` commands never accept the
broker verbs. The broker builds its children's environment from scratch:
`PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `HOME=<home>`, `TMPDIR=<run>/tmp/`, `LANG=en_US.UTF-8`, `NSUnbufferedIO=YES`.
Nothing of the caller's environment passes (no `DEVELOPER_DIR`, no proxy, no token).

### 8.1 Inside `run`

1. `markCheck`, uid; stop flags; `limits.json`; free disk; header and source (size, sha256), the recipe checked again
   with the mirrored name rules (the broker never trusts the caller more than it must).
2. Reset (4.3), then `runs/<id>/{src,derived,results,tmp}` 0700 and `source.tar`.
3. Every child is started with the prefix `PFX`:

```
/usr/bin/sandbox-exec -f /Library/GuildwiseApple/people/1/profile.sb
  /usr/bin/nice -n 10
  /bin/sh -c 'ulimit -u "$1" && ulimit -t "$2" && shift 2 && exec "$@"' gw-limits 2000 3600
  <program and arguments>
```

4. Source: `PFX /usr/bin/tar -x --no-same-owner --no-same-permissions -f <run>/source.tar -C <run>/src` (bsdtar refuses
   absolute names, `..` and writing through a link by default).
5. Simulators (phone and watch): `PFX /usr/bin/xcrun simctl list -j devices runtimes devicetypes`; create when missing
   `PFX /usr/bin/xcrun simctl create gw-phone <device type id> <newest iOS runtime id>` (and `gw-watch` with the newest
   watchOS runtime, then `PFX /usr/bin/xcrun simctl pair <watch udid> <phone udid>`). A device name the Mac does not have
   is refused as `device` with the names it does have.
6. `xcodebuild` calls. Common part `X`:
   `-derivedDataPath <run>/derived -disableAutomaticPackageResolution CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER=`
   and the container `C` = `-project <run>/src/<projectPath>/<project>` or `-workspace ...`.
   - **build**, for each target n: `PFX /usr/bin/xcodebuild build-for-testing C -scheme <s> -destination 'generic/platform=<iOS|watchOS> Simulator' -resultBundlePath <run>/results/build-<n>.xcresult X`
   - **phone**: `PFX /usr/bin/xcodebuild build-for-testing C -scheme <s> -destination 'platform=iOS Simulator,id=<phone udid>' [-testPlan <p>] X`,
     then the helper, then `PFX /usr/bin/xcodebuild test-without-building C -scheme <s> -destination 'platform=iOS Simulator,id=<phone udid>' [-testPlan <p>] [-only-testing:<t>]... -resultBundlePath <run>/results/phone.xcresult X`
   - **watch**: the same with `platform=watchOS Simulator,id=<watch udid>` and `watch.xcresult`.
   - Never present (tests check every call): `build`, `test`, `archive`, `install`, `-exportArchive`,
     `-allowProvisioningUpdates`, `-allowProvisioningDeviceRegistration`, `-authenticationKey*`,
     `-skipPackagePluginValidation`, `-skipMacroValidation`, any destination without `Simulator`.
   - Command-line settings override `.xcconfig` files, so a committed team has no effect (report 6).
7. Helper (when the recipe has one): `PFX /usr/bin/python3 <file> [args]` with cwd `<run>/src/<projectPath>`, started
   before `test-without-building`; the broker waits up to 30 s for `127.0.0.1:<port>` to accept, and ends it after the
   tests.
8. Results: `PFX /usr/bin/xcrun xcresulttool get test-results summary --path <xcresult>` (counts, failures) and
   `PFX /usr/bin/xcrun xcresulttool export attachments --path <xcresult> --output-path <run>/results/shots` (these are the
   Xcode 16 and newer forms; the Mac test confirms them). Then `counts.json`, `failures.json`, `steps.json`, `full.log`
   (every child's output, cut at 20 MB) and the PNG files are packed (section 10).
9. `finally`: end the helper and the children, reset.

The watcher: every 30 s the size of `runs/<id>` (a walk with `lstat`, no links followed) against `runWriteGb`, and the
time against `wallMinutes`; either ends the children (`killAllOfMine()` after `markCheck`), then reset.

## 9. The Seatbelt profile (card point c)

### 9.1 Where

`apps/runner/src/box/macos-apple-profile.ts`, next to `macos-profile.ts` and `macos-browser-profile.ts`, same style
(`lit`, `subpaths` from `macos-profile.ts`), pure, with the usual note that it is checked on Linux by its text only and
needs the Mac test. Test: `apps/runner/test/macos-apple-profile.test.ts` compares the whole text for a fixed input with
a string literal, and checks the rules of 9.3 separately.

### 9.2 The loose profile (report 4.2)

```ts
export interface MacAppleProfileInput { home: string; appleRoot: string; runnerHomes: readonly string[] }
export function macAppleBuildProfile(i: MacAppleProfileInput): string
```

```
(version 1)
(allow default)
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "<appleRoot>") <each runner home as subpath>)
(allow file-read* (subpath "<home>"))
(deny file-write*)
(allow file-write* (subpath "<home>") (subpath "/private/var/folders") (subpath "/dev"))
(deny file-write* (subpath "<home>/Library/LaunchAgents"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name-regex #"^com\.apple\.CoreDevice\.") (global-name "com.apple.usbmuxd"))
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))
(deny network-outbound (remote unix-socket (path-literal "/private/var/run/usbmuxd")))
```

`runnerHomes` are the homes of the Guildwise app users on the Mac (`/private/var/guildwise-runner*`, resolved paths:
Seatbelt checks the resolved path). The exact service names of the CoreDevice and usbmuxd lookups are to be confirmed on
the Mac; the test fixes the text as designed.

### 9.3 Rules `guildwise-admin` checks before installing a profile

The text starts with `(version 1)`; contains `(deny network-outbound)`; every `(allow network-outbound` line allows only
`localhost` and unix sockets; contains the `LaunchAgents` write deny after the home write allow; contains the
`com.apple.SecurityServer` deny; names no path outside `/Users`, `/Volumes`, `/private/var`, `/dev` and `APPLE_ROOT`;
is at most 64 KB. A profile that fails is refused and setup stops before any change. `apple check` compares the
installed copy with the current render and says `run apple setup again` when they differ.

### 9.4 What it does and does not hold (goes into the docs)

Holds, for `xcodebuild`, the build scripts, package plugins, test runners started directly, `tar`, `xcresulttool` and the
helper:

- no reading of people's homes under `/Users`, of other volumes, of the Guildwise folders, or of the Guildwise app's own
  home; the build user's own home stays readable;
- no writing outside the build user's home, its temp folders and the devices; no `~/Library/LaunchAgents`;
- no keychain service and no real-device services (CoreDevice, usbmuxd);
- no network beyond this Mac (loopback and local sockets only).

Does **not** hold:

- **Processes launchd starts on the build's behalf are outside the profile**: CoreSimulator, `launchd_sim`, the
  simulated app and its XPC services. They run as the build user with only its Unix rights, and the simulated app **can
  reach the network**. The "no network apart from the Mac" rule is therefore enforced for the build and the tests'
  direct processes only, not for the app inside the simulator. (Report 4.1: a tight profile cannot contain simulators;
  card 3 of the report is the spike.)
- `allow default`: everything the profile does not name is allowed: reading system files and world-readable files
  outside the denied folders (for example `/tmp`, `/Library`), mach services other than the denied ones, process
  information of other users.
- Loopback services of other users (a server someone runs on `localhost`) are reachable.
- It does not prove results honest: the build writes its own results (report section 7).

## 10. The result folder

### 10.1 Broker stdout (untrusted)

A ustar stream of regular files only, at most 60 entries: `counts.json`, `failures.json`, `steps.json`, `full.log`,
`shots/<name>.png`. The broker packs with `lstat` and never follows a link (a link in its results folder is skipped and
named in `steps.json`), but the Guildwise app assumes none of that.

### 10.2 What the Guildwise app checks (`results.ts`, `tar-read.ts`, `png.ts`)

Reading the stream:

- entry types: regular file only; symlink, hard link, device, fifo, folder-with-content tricks, pax or GNU long-name
  headers → the entry is refused, its data skipped, the refusal listed; nothing is ever created from it;
- names: exactly the names of 10.1; absolute, `..`, `\`, control characters, duplicates → refused;
- sizes: `counts.json`, `failures.json`, `steps.json` at most 256 KB each; `full.log` cut at 20 MB; a PNG over 8 MB
  refused; more than 50 PNGs → the rest refused; the whole stream over 150 MB → reading stops, the run is ended through
  the `stop` verb, the result says so;
- every file is written by the Guildwise app into a folder it has just made (`mkdtemp`), with
  `O_CREAT | O_EXCL | O_NOFOLLOW`, mode 0600.

Content:

- `counts.json`: exactly `{passed, failed, skipped}`, integers 0-1,000,000, else counts are `null` and the state becomes
  `error`;
- `failures.json`: at most 20 entries `{test, message}`, each cut to 500 characters, control characters removed;
- `steps.json`: at most 20 entries `{name, scheme?, ok, seconds}`; `name` from a fixed list (`source`, `simulators`,
  `build-for-testing`, `helper`, `test-without-building`, `results`; later `resolve-packages`);
- `shots/*.png` is a real PNG: the 8-byte signature; `IHDR` first with length 13, width and height 1-16384, a valid bit
  depth and colour type; every chunk length within the file and every CRC right (`zlib.crc32`); `IEND` last with nothing
  after it. Anything else (a text file, a JPEG, a PNG with a bad CRC or data after `IEND`) is refused as "not a real
  picture". (Re-encoding before an upload is for card 4.)
- `log.txt` (made here, not by the broker): from `full.log`, first every line matching `error:`, `** BUILD FAILED **`,
  `** TEST FAILED **`, `failed (`, `XCTAssert`, `Fatal`, then `warning:` lines, then the tail, until 200 KB; a line over
  2 KB is cut; invalid UTF-8 replaced.

### 10.3 The folder the person gets

`--out <folder>` (must not exist; made with `mkdir`, never an existing folder) or `<data>/apple/runs/<id>/result/`:

```
result/
  result.json
  log.txt
  shots/01-<name>.png ...
```

```json
{
  "v": 1,
  "run": "20270101-101500-3fa4",
  "kind": "phone",
  "commit": "<sha>",
  "state": "failed",
  "reason": null,
  "counts": { "passed": 11, "failed": 1, "skipped": 0 },
  "failures": [{ "test": "CallTests/testEndCall", "message": "XCTAssertEqual failed ..." }],
  "steps": [{ "name": "build-for-testing", "scheme": "Caller", "ok": true, "seconds": 210 }],
  "startedAt": "...", "endedAt": "...", "seconds": 400,
  "sourceBytes": 4200000,
  "leftOut": [],
  "shots": [{ "file": "shots/01-call-screen.png", "width": 1179, "height": 2556, "bytes": 812345 }],
  "refused": [{ "entry": "shots/readme.png", "why": "not a real picture" }],
  "reset": "done",
  "note": "The counts and pictures were written by the build itself: a pass shows no mistake was found, not that the code is safe."
}
```

The terminal output follows report 1.7 without the server lines. Exit codes of `apple run`: 0 passed, 1 failed or
build failed, 2 refused or stopped, 4 timeout or limit, 5 error, 6 the reset after the run failed (whatever the run
state, so it is never missed).

## 11. Files to add and change

| File | Change |
|---|---|
| `apps/runner/src/cli.ts` | import and call `registerAppleCommands(program)` in `buildProgram()` next to `registerSetupCommand`. Nothing else. |
| `apps/runner/src/apple/cli.ts` | commander wiring of the six commands (description texts in plain words), platform gate, exit codes. |
| `apple/system.ts` | `AppleSystem` and `realAppleSystem()` (the only place the Guildwise app side starts `sudo`, `dscl`, `dsmemberutil`, `git`, `pgrep`). |
| `apple/paths.ts` | `APPLE_ROOT`, `BROKER_PATH`, slot paths, sudo file name, data subpaths; mirrored constants in `guildwise-admin` kept equal by a test. |
| `apple/names.ts` | the rules of 3.4. |
| `apple/mark.ts` | `readMark`, `markCheck` (3.3). |
| `apple/recipe.ts` | the `zod` schema and `checkRecipe` (5.2). |
| `apple/source.ts` | the git commands (5.1), the source checks, the left-out list. |
| `apple/tar-read.ts`, `apple/tar-write.ts` | strict ustar reader (source and results); a small writer only if the builder needs it in tests (the broker's writer is in `guildwise-admin`). |
| `apple/png.ts` | the PNG check. |
| `apple/limits.ts` | limits defaults and ranges, `limits.json` reading, lock, queue, history. |
| `apple/broker-client.ts` | exact sudo argv per verb, the stdin header, stream caps, exit mapping. |
| `apple/results.ts` | result folder, short log, `result.json`. |
| `apple/run.ts`, `apple/stop.ts`, `apple/check.ts`, `apple/setup.ts` | the commands. |
| `apps/runner/src/box/macos-apple-profile.ts` | the profile (section 9). |
| `apps/runner/admin/guildwise-admin.cjs` | a delimited `apple` section: `appleSetup`, `appleRemove`, `sudoersLine`, `appleProfileRules`, `markCheck` (CJS twin), the broker (`brokerMain`: `hello`, `run`, `reset`, `stop`), the tar writer; `main()` dispatches to `brokerMain` when `__filename === BROKER_PATH` before anything else, and `apple setup|remove` otherwise; `USAGE` and the header comment list the new commands; `sys` gains `start`, `killAllOfMine`, `statfs`; exports for tests. `RESERVED_INSTANCES` is unchanged (no path under `/usr/local/lib/guildwise` is added). |
| `apps/runner/test/apple/*.test.ts`, `test/apple/fake-mac.ts`, `test/macos-apple-profile.test.ts`, `test/admin-apple.test.ts` | section 13. |
| `docs/APPLE-BUILDS.md` (new) | set up and use, what the profile holds, the Mac steps of section 12, what was not tested on a Mac. |
| `docs/RUNNER.md` | a short "Apple builds on a Mac" section pointing to `docs/APPLE-BUILDS.md`. |
| `docs/MAC-CHECKLIST.md` | an "Apple builds" section pointing to the steps in `docs/APPLE-BUILDS.md`. |

Not changed: `apps/server` (the setup script templates included), `apps/web`, `apps/desktop`, `packages/shared` (apart
from the optional plain-words scope line), the Guildwise Caller repository. Callers of what changes: `buildProgram()` is
used by the CLI entry and by tests that build the program (`grep -rn buildProgram apps/runner`); they gain one command
group. `guildwise-admin`'s `main()` gains one branch at its top; every existing admin test must still pass, and a test
shows the admin file run under its own path never enters broker mode.

## 12. Steps for a test on a real Mac (goes into `docs/APPLE-BUILDS.md`, plain words)

For the owner side, later; it does not hold up this card. Use a Mac with Apple silicon, Xcode installed and opened once
(licence accepted, iPhone and Watch simulators installed), and a repository with an Apple recipe (for the companion app,
`ios/` with `.guildwise/apple-recipe.json` as in 5.2).

0. **Update the tools.** Run the setup of the Guildwise app again on the Mac. *You see:* "Root-owned tools installed ...".
1. **Another user first.** Make a standard user `otherbuilds` in System Settings, or use one that tools already use for
   builds. Note its user id (`id -u otherbuilds`) and start a long process as it (`sudo -u otherbuilds sleep 3600 &`).
   *You see:* the process in `ps -U otherbuilds`.
2. **Setup.** `guildwise-runner apple setup`. *You see:* one password question; lines for the build user `_gwapple1`,
   the broker, the sudo line, "signing identities the build user can reach: 0"; a list of open home folders and a
   question. Answer `n`. *You see:* "Nothing was changed" and `ls -ld /Users/*` unchanged.
3. **Check.** `guildwise-runner apple check`. *You see:* every line "ok", including the simulator service line "own".
   **If that line says "other" or "none", stop here and report it: simulators do not start under sudo on this Mac
   (section 14, risk 1).**
4. **A build run.** `guildwise-runner apple run <repository folder> --commit <a commit> --kind build`. *You see:*
   progress, then "passed", a result folder with `result.json` and `log.txt`, no `shots`.
5. **A phone run.** `... --kind phone`. *You see:* test counts, pictures in `shots/` that open in Preview.
6. **A watch run.** `... --kind watch`. *You see:* counts for the watch scheme.
7. **Network off.** Put a test in a branch that fetches a web address from a build script (a Run Script phase with
   `curl https://example.com`), commit, run `--kind build`. *You see:* the build step fails on the network, the log says
   so near the top.
8. **Stop halfway.** Start a phone run; while it builds, in a second terminal `guildwise-runner apple stop`. *You see:* the
   run ends within seconds as "stopped"; `ps -U _gwapple1` shows nothing; a new run is refused as stopped.
9. **Start.** `guildwise-runner apple start`, then a build run. *You see:* it runs.
10. **Reset.** After any run: `sudo ls -la /Library/GuildwiseApple/people/1/home`. *You see:* only `Library` and `runs`
    (empty), no `LaunchAgents`.
11. **The other user is left alone.** *You see:* the `otherbuilds` process from step 1 still running, its home unchanged,
    `id -u otherbuilds` the same.
12. **Remove.** `guildwise-runner apple remove`. *You see:* one password question; `dscl . -read /Users/_gwapple1` fails;
    `/Library/GuildwiseApple` and `/etc/sudoers.d/guildwise_apple_1` are gone; `otherbuilds` and its process are still
    there.
13. **Setup refuses a user it did not make.** Make a standard user called `_gwapple1` by hand, then run
    `guildwise-runner apple setup`. *You see:* "A user called _gwapple1 is already on this Mac and was not made by
    this setup. It is left alone." Then delete that user by hand.

## 13. Tests on Linux (the proof of this card)

All in `apps/runner/test`, with the fake Mac (`test/apple/fake-mac.ts`): users and groups as a table with
`GeneratedUID`s, a process table, a temp root for system paths, a recorded call list, a network switch, a recorded
`chmod`. The broker is run in-process (`brokerMain(argv, fakeSys)`), with `start` answered by scripted fake `xcodebuild`
children that write chosen files (including hostile ones) into the run folder.

| # | Test (file) | Card test plan |
|---|---|---|
| T1 | `apple-recipe.test.ts`: valid recipe for each kind; unknown key at each level; bad kind; `tablet` and `packages` refused as reserved; missing fields; `..`, absolute, `\`, control characters, odd characters in every path and name field; `=` or `,` in a device name; both `project` and `workspace` | 1 |
| T2 | `apple-names.test.ts`: every rule of 3.4 with each refused shape (user, run id, commit, simulator name, udid, result names) | 2 |
| T3 | `apple-source.test.ts`: the exact git argv list; no call reads a path under the working folder (a planted working-tree file with other content never shows up); the `pax_global_header` sha check; symlink leaving `projectPath`, hard link, device, `..`; secret masks; left-out list from `export-ignore` (a real temporary repository) | 3 |
| T4 | `apple-broker-commands.test.ts`: for build, phone, watch, the exact list of argv the broker starts (prefix, source, simctl, xcodebuild, helper, xcresulttool); only the two actions; every destination a simulator; the four signing settings; none of the forbidden flags; profile path in every prefix; child environment exactly the five variables | 3 |
| T5 | `admin-apple.test.ts`: `sudoersLine` exact text; refuses root, a bad name, slot 0 or 10; `visudo -cf` is called before the rename; `verify` does not report `guildwise_apple_1` | 4 |
| T6 | `apple-limits.test.ts`: each row of section 6 | 5 |
| T7 | `apple-reset.test.ts`: reset verb called after success, failure, timeout, stop, crash (signal), refused, an exception in the Guildwise app; pre-reset in the broker; `active.json` removed only on an ok reset and a reset first on the next command when it stayed | 6 |
| T8 | `apple-results.test.ts`: hostile results folder through the broker's packer and the Guildwise app's reader (link to a file outside, link to a folder, a `.png` that is text, a PNG with a bad CRC, data after `IEND`, a 50 MB log, 500 files, a name with `..`), and hand-made hostile tar streams (symlink and hard-link entries, absolute and `../` names, pax long names, a 200 MB entry): refused or cut, nothing outside the result folder, no link created or followed, `result.json` valid | 7 |
| T9 | `apple-stop.test.ts`: a run blocked in `xcodebuild` is stopped halfway: flag written, `stop` verb kills, run state `stopped`, reset after; with the fake network off; a run after the stop is refused; `start` allows the next | 8 |
| T10 | `apple-other-users.test.ts` and `admin-apple.test.ts`: remove, reset and process ending refused for a wrong user id, a missing mark, a mark owned by a non-root uid, a mark writable by group, a mark that is a link, a parent folder not root-owned, a different `GeneratedUID`, a user that was there before setup; the mark changed between two steps; no mutating call is recorded for them | 9 |
| T11 | `apple-setup.test.ts` and `admin-apple.test.ts`: exactly one `sudo` call with the terminal attached (the password is sudo's, never read by the Guildwise app); printed admin command and exit 3 for a private-space user; the open-homes list; `n`, empty, no terminal and `--dry-run` give no `chmod`; `y` gives `chmod -h 700` on exactly the listed folders; a re-run changes nothing | 10 |
| T12 | `admin-apple.test.ts`: remove after setup leaves the temp root exactly as it was before setup (tree comparison), with files of other users and an unknown file in `APPLE_ROOT` untouched; the call list holds only calls for `_gwapple1`, its group, its files and the sudo file | 11 |
| T13 | `macos-apple-profile.test.ts`: the exact text; the 9.3 rules accept it; each broken variant is refused by `guildwise-admin` | 12 |
| T14 | `apple-cli.test.ts`: on `linux` and `win32`, each of the six commands prints the plain message, exits 2, and the fake records no call; same for `guildwise-admin apple setup` on Linux | 13 |
| T15 | the existing suite (`pnpm --filter @aom/runner test`), in particular `admin-*.test.ts` and the CLI tests | 14 |
| T16 | `apple-no-real-names.test.ts`: the new source, test, fixture and doc files hold no IPv4 or IPv6 address outside loopback and the documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`), no host name other than `localhost` and the reserved `example.com` / `example.org`, and no e-mail address | 15 |
| T17 | `apple-check.test.ts`: every check line for a complete setup; each missing or wrong item reported (broker not root-owned or older than `guildwise-admin`, profile out of date, sudo file missing, `hello` failing, identities > 0, no runtimes); the fake records no mutating call | check |

## 14. Risks and what is not proven

1. **Simulators under `sudo -u` (highest).** The gate outside the product reaches the build user over SSH, which gives
   it a login session of its own. `sudo -u` keeps the caller's session; whether CoreSimulator then starts a service for
   the build user, refuses, or talks to another user's service is not known without a Mac. `hello` reports
   `simulatorService` (`own` / `other` / `none`, from `pgrep -U <uid> -x CoreSimulatorService` after a `simctl list`), and
   `run` refuses unless it is `own`. If the Mac test (step 3) fails, a follow-up changes only how the broker is started
   (for example an SSH connection to the Mac itself as the build user, or a root-owned start through `launchctl asuser`);
   `broker-client.ts` holds the start in one function so the contract, the checks and the tests stay.
2. **The loose profile** may still break something (for example ad hoc signing needing the Security Server, or a write
   outside the home). The Mac test shows it; the fallback is to drop the one rule and record it in the docs.
3. **Exact tool forms** (`xcresulttool get test-results summary`, `export attachments`) depend on the Xcode version; the
   broker reports the Xcode version in `hello`, and the Mac test confirms them.
4. **`ulimit -u 2000`** may be too low with two simulators running; the Mac test shows it.
5. **`guildwise-admin` grows** by about 1,000 lines. It stays one self-contained file because the setup script installs
   only that file; splitting it needs a server change (a later card may do that).
6. **The broker is a copy.** After an update of `guildwise-admin` the copy is older until `apple setup` runs again;
   `apple check` says so.
7. **`guildwise-admin uninstall`** does not yet remove Apple builds of the user it removes. It should at least say so;
   suggested as a follow-up, not in this card.
8. **Results are written by the build.** Unchanged from report section 7; every result says so.

What was not tested on a Mac (to repeat in the card report of the build): every real macOS call (dscl, dseditgroup,
dsmemberutil, sudo and the sudo line, visudo, pgrep, pkill, sandbox-exec and the profile, nice, ulimit, tar, simctl,
xcodebuild, xcresulttool, security), the simulator service under sudo, the network denial, the reset on a real home, the
timings of stop, and all of section 12.

## 15. How each acceptance criterion is met

| Acceptance criterion | Where |
|---|---|
| Design written and approved before the build | this report (design gate) |
| Six commands exist; not macOS → plain message, no change | 1, 11 (`apple/cli.ts`), T14 |
| Password once; hidden non-admin build user; broker only an admin can change; admin-only mark with name and uid; exactly one sudo line with an exact-text test | 4.1, 3.3, 4.4, T5, T11 |
| Open home folders listed; changed only on yes; a test for no | 4.2, T11 |
| Check reports, changes nothing | 1, T17 |
| Run accepts only build, phone, watch; bad recipe refused before anything runs (each case) | 5.2, 3.4, T1, T2 |
| Source from the commit by git, never the working folder, exact commands tested | 5.1, T3 |
| Exact commands: only the two actions, simulators only, signing off, no network beyond the Mac | 8.1, 9, T4, T13 (network as far as the profile holds it: 9.4) |
| Limits of 8.1 on every run, each tested | 6, T6 |
| Full reset after every outcome, each tested | 4.3, 5.3, T7 |
| Result folder: counts, short log errors first, checked pictures; hostile folder refused or cut, links not followed | 10, T8 |
| Stop at once, works without network, halfway test with reset; start allows runs again | 7, T9 |
| Remove takes everything setup made and nothing else; remove and reset refuse users setup did not make | 4.5, T10, T12 |
| Before every kill or home reset, uid and mark checked; refused when either fails | 3.3, 4.3, 4.5, 7.1, T10 |
| Disk layout and recipe leave room for a second person, a tablet kind, a package step | 3, 5.2 (table), 10.3 (`steps`) |
| Profile in its own file with a text test; loose profile; docs say what it holds | 9, T13, `docs/APPLE-BUILDS.md` |
| All macOS calls through one small interface; Linux suite with a fake passes | 2, T15 |
| Mac steps in plain words with what to see | 12 |
| Card report says what was not tested on a Mac | 14 (the builder repeats it in the handoff) |
| No real person, computer or address | T16 |
| No server change; nothing to release/guildwise2.0 | 11 |
