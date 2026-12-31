# GWP-906: uninstall on a Mac stops at "processes are still running"

Owner card reference: 274. Type: bug. Module: `apps/runner` only.

## Question

On macOS `guildwise-admin uninstall` stops at step `processes` with
`processes of guildwise-runner-uat are still running: stop them, then run uninstall again`, although the only process
left is `/usr/sbin/distnoted agent` (parent 1), a part of macOS. How do we make the step pass on a Mac without letting a
real runner process survive, keep Linux as it is, and give a stop message a non-technical person can act on?

## Findings

Code today (`apps/runner/admin/guildwise-admin.cjs`):

- `processesOf(sys, name)` (line 2918): `pgrep -u <name>`, read-only, returns a boolean.
- `uninstallPlan` step `processes` (lines 3056-3081), only for a dedicated runner (not `--user`):
  - present: `(!mac && exists(linger)) || (lookupUser(L.user) && processesOf(L.user))`.
  - remove: Linux first `loginctl disable-linger`, `loginctl terminate-user`, removes the linger file. Then on both
    platforms one `pkill -KILL -u <user>`, a wait loop of at most 20 x 500 ms on `processesOf`, and an `AdminError`
    when something is still there.
- On Linux `terminate-user` ends the user's systemd session, so nothing restarts the processes. On a Mac nothing ends
  the user's launchd domain (`user/<uid>`): launchd starts per-user agents again on demand (distnoted, cfprefsd,
  trustd, ...). The single kill happens before the loop, so a restarted agent holds the step for the whole 10 s and
  the step can never pass.
- Later steps of a dedicated runner (`legacy`, `docker-acl`, `app-link`, `readers`, `settings`, `state`, `home`,
  `user`, `tools`, `shared`) do **not** look at processes again: `home` is `removeRunnerHome` (an `fs.rmSync` as
  root), `user` is `dscl . -delete /Users/<user>` as root. `app-link` runs `rm` as the *person* (alice), not as the
  runner user. So an agent that comes back does not stop a later step by a check; the real risks are:
  1. an agent (cfprefsd writes `~/Library/Preferences`) creating a file inside the home while `fs.rmSync` walks it
     (`ENOTEMPTY`), so `home` fails, and
  2. an agent creating the home folder again after it was removed, so the home is not really gone at the end, and
  3. an agent process of a deleted uid running on (a later account with the same uid would own it).
- `ps` on macOS: `comm` is the command without its arguments (argv[0]; for launchd agents the full program path, as
  the owner's listing `/usr/sbin/distnoted agent` shows); `uid` is the effective user id (the same id `pgrep -u`
  matches). Both keywords exist in procps on Linux (`comm` = kernel task name, at most 15 characters, never the
  arguments). `-A -ww -o ...` works on both. The runner already lists processes this way on macOS
  (`apps/runner/src/shifts/ps-procs.ts`: `ps -A -ww -E -o pid=,ppid=,uid=,command=`).
- `launchctl bootout user/<uid>` (as root) tears down that user's launchd domain; it fails (non-zero) when there is no
  such domain, which is normal for a user that never logged in.
- The fake system (`apps/runner/test/admin/fake-system.ts`) answers `pgrep` with exit 1 always, `pkill` and
  `launchctl` with exit 0, and has no process table. The darwin `failAt` list has no `processes` case. The Linux case
  named `apparmor` is in fact the processes stop (pkill fails, pgrep keeps answering `4242`).

## Options

**A. Kill harder only (bootout + kill per pass), keep the stop.** Not enough: launchd can start an agent between the
last kill and the last check; the step still fails sometimes.

**B. Ignore processes on a Mac.** Unsafe: a runner node process could survive the uninstall.

**C. Bootout + kill per pass + strict allow rule on the program path + final sweep after the user is gone
(chosen).** The card's points 1-6; the allow rule is a pure prefix check on the program path, any other process still
stops. A last bootout + kill by numeric uid after `dscl -delete` and a second home removal close risks 2 and 3 above.

Variant considered and **not** chosen: cross-checking argv[0] (`comm`) against the kernel's accounting name (`ucomm`)
to resist a process that rewrites its argv[0] to `/usr/sbin/...`. It needs a second listing joined by pid and guesses
about the 16-character truncation; the final sweep (kill by uid after the user is removed) already ends such a process,
and a mismatch on a real Mac would bring the bug back. Left out on purpose.

## Design

All in `apps/runner/admin/guildwise-admin.cjs`, next to `processesOf`. No new dependency. Linux commands and their
order stay exactly as today; only the text of the stop error changes (plus one read-only `ps` call on the stop path,
to name the processes).

### New helpers (near `processesOf`, line ~2918)

```js
/** Program paths of macOS's own background programs: a process of the runner user counts as one only with these. */
const MAC_SYSTEM_PREFIXES = ['/usr/sbin/', '/usr/libexec/', '/System/'];

/**
 * The processes of `uid` (pid and program, never the arguments: `comm` is the command without them), or null when
 * `ps` could not run. `comm` is last, so a program path with spaces stays whole.
 */
function userProcesses(sys, uid) {
  const r = mustRun(sys, 'ps', ['-A', '-ww', '-o', 'pid=,uid=,comm='], { readOnly: true, allowFail: true });
  if (r.code !== 0) return null;
  const out = [];
  for (const line of String(r.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m && Number(m[2]) === uid) out.push({ pid: Number(m[1]), program: m[3] });
  }
  return out;
}

/** Strict: an absolute, normalised program path below /usr/sbin, /usr/libexec or /System (no list of names). */
function isMacSystemProcess(p) {
  const prog = p.program;
  return (
    prog === path.posix.normalize(prog) &&
    !/\p{Cc}/u.test(prog) &&
    MAC_SYSTEM_PREFIXES.some((pre) => prog.startsWith(pre))
  );
}

/** The program's name for a message: the file name of its first word only, so nothing after a space can show. */
function programName(p) {
  return printable(path.posix.basename(p.program.trim().split(/\s/)[0] || '') || '?').slice(0, 40);
}

/** The stop of the `processes` step: at most five processes by pid and name (those that block first), then advice. */
function stillRunningMessage(user, left) {
  const list = (left || [])
    .slice()
    .sort((a, b) => Number(isMacSystemProcess(a)) - Number(isMacSystemProcess(b)) || a.pid - b.pid);
  const shown = list.slice(0, 5).map((p) => `${p.pid} ${programName(p)}`);
  const more = list.length > 5 ? `, and ${list.length - 5} more` : '';
  return `Programs of ${user} are still running and would not stop${shown.length ? ` (${shown.join(', ')}${more})` : ''}. Restart the computer, then run uninstall again.`;
}

/** macOS: ends the user's launchd domain (launchd would start its agents again), then kills what is left. */
function endMacUser(sys, uid) {
  // no domain for a user that never logged in is normal: never a stop
  mustRun(sys, 'launchctl', ['bootout', `user/${uid}`], { allowFail: true });
  mustRun(sys, 'pkill', ['-KILL', '-u', String(uid)], { allowFail: true });
}
```

Notes for the builder:
- Never use `command=` or `args=` in the `ps` call; the arguments can hold secrets. `comm=` only.
- `printable` already strips control characters and caps at 200; `programName` also caps at 40.
- A `ps` that fails (`null`) or finds nothing while `pgrep` still does is **not** proof that only macOS agents are
  left: on a Mac that stops too (message without the list).
- `bootout` failure: silent (`allowFail`), no note: a missing domain is the normal case and a note would be noise
  (the card allows "at most notes"; the plain line in point 3 must stay the only extra line).

### The `processes` step (replace the body of `remove`, lines ~3064-3079)

```js
() => {
  if (!mac) {
    mustRun(sys, 'loginctl', ['disable-linger', L.user], { allowFail: true });
    mustRun(sys, 'loginctl', ['terminate-user', L.user], { allowFail: true });
    removeRootPath(sys, linger);
  }
  const cur = lookupUser(sys, L.user);
  if (cur) {
    const kill = () => mustRun(sys, 'pkill', ['-KILL', '-u', L.user], { allowFail: true });
    const sleep = typeof sys.sleep === 'function' ? sys.sleep : sleepMs;
    if (mac) mustRun(sys, 'launchctl', ['bootout', `user/${cur.uid}`], { allowFail: true });
    kill();
    for (let i = 0; i < 20 && processesOf(sys, L.user); i++) {
      sleep(500);
      if (mac) kill(); // launchd may have started an agent again
    }
    if (processesOf(sys, L.user)) {
      const left = userProcesses(sys, cur.uid);
      if (mac && left && left.length > 0 && left.every(isMacSystemProcess))
        note(sys, `Only macOS's own background programs of ${L.user} were still running; the uninstall goes on (they end with the user).`);
      else throw new AdminError(stillRunningMessage(L.user, left));
    }
  }
},
```

- Linux: same commands in the same order (`loginctl` x2, `pkill`, `pgrep` loop); the kill per pass is darwin only, as
  the card's point 6 / AC 9 require. `lookupUser` is called once instead of being used as a boolean: same `getent`.
- darwin: `launchctl bootout user/<uid>` with the uid from `lookupUser`, before the first `pkill`; then a kill after
  every sleep. The default instance and a named instance differ only in `L.user` (and its uid).
- The kept `present()` is unchanged.
- The note is printed once per run of the step (exactly one line).

### Later steps on darwin (point 5)

1. `removeRunnerHome` (line 2911): on darwin only, let `fs.rmSync` retry while an agent writes into the folder:
   `fs.rmSync(P(sys, u.home), { recursive: true, force: true, ...(sys.platform === 'darwin' ? { maxRetries: 5, retryDelay: 200 } : {}) })`.
   No guard changes.
2. The dedicated `home` step: on darwin, before `removeRunnerHome`, quiet the user again when it still exists:
   `if (mac) { const cur = lookupUser(sys, L.user); if (cur) endMacUser(sys, cur.uid); }`. No check and no stop:
   a process that remains does not block the folder removal on a Mac.
3. The dedicated `user` step, darwin branch, after `dscl . -delete /Users/<user>`:
   ```js
   if (cur) {
     endMacUser(sys, cur.uid); // an agent of the removed uid must not run on
     if (lstatOf(sys, cur.home)) removeRunnerHome(sys, L, cur); // an agent made the home again
   }
   ```
   `removeRunnerHome` keeps all its guards (`checkSafeAbs`, basename = user name, `NEVER_HOME`, `isRunnerUserName`,
   `u.home === L.macHome`, real folder, owned by the uid). If it throws here the user is already gone; a rerun finds
   the `home` item present through the progress record and removes it (existing behaviour).

Nothing changes for `--user` (a runner as a person): it has no `processes` step and its user stays.

### Docs

- `docs/RUNNER.md`, section "Uninstalling a runner", "What it removes": after "the runner user's processes and its
  lingering" add one sentence: on macOS the user's launchd domain is ended first (`launchctl bootout user/<uid>`), the
  kill repeats while waiting, and when only macOS's own background programs (program below `/usr/sbin/`,
  `/usr/libexec/` or `/System/`) are left the uninstall goes on; anything else stops it with the pids and names and the
  advice to restart the computer and run uninstall again. The doc test in `admin-uninstall.test.ts` only checks for
  words that stay.
- `docs/MAC-CHECKLIST.md`: add one unchecked item "Uninstall of a runner finishes on a Mac" (uninstall a UAT runner;
  expect at most the one line about macOS's own background programs; afterwards `dscl . -read /Users/<user>` fails and
  `/var/<user>` is gone). This is the owner's manual check; it does not block the card.

## Tests

### Fake system (`apps/runner/test/admin/fake-system.ts`)

Add a process table, default empty (so every existing test behaves as today):

```ts
export interface FakeProc {
  pid: number;
  uid: number;
  comm: string;          // program path (what `ps -o comm=` shows)
  args?: string;         // only for a `command=` listing; tests put a secret here
  /** 'stops' (default): gone after a kill; 'returns': back with a new pid after each kill; 'stays': ignores kills */
  mode?: 'stops' | 'returns' | 'stays';
}
// fakeSystem opts: procs?: FakeProc[]; return value: procs (the live, mutable array)
```

Default answers (after `handle`, which still wins):
- `pgrep -u <name|uid>`: the pids of matching procs, one per line; exit 0 when any, else 1. Match a name through the
  users table (uid of that user) or a numeric uid directly.
- `pkill -KILL -u <name|uid>`: removes `stops` procs, gives `returns` procs a new pid (for example `pid + 1000`),
  leaves `stays`; exit 0 when any matched, else 1.
- `ps ... -o <cols>`: one line per proc for the requested columns `pid=`, `uid=`, `comm=` (and `command=` as
  `comm + ' ' + args`, so a wrong column makes the secret test fail).
- `launchctl`: exit 0 as today (tests make `bootout user/...` fail through `handle`).

`machine()` in the test file passes `procs` through and returns them.

### Test cases (`apps/runner/test/admin-uninstall.test.ts`)

Inside the existing `describe.each` (default and `uat` instance, linux and darwin), add a `describe('processes of
the runner user')`; get the runner uid with `m.users.get(L.user)!.uid` after `installed()`.

| # | Test (platform) | Checks | AC |
|---|---|---|---|
| 1 | darwin: bootout first | one `stops` proc; uninstall 0; first `launchctl bootout user/<uid>` call index < first `pkill` index; uid is the runner's | 1 |
| 2 | darwin: bootout fails | handle answers `launchctl bootout user/*` with exit 3; uninstall 0; `state(m)` equals `before` (user and home gone) | 2, 7 |
| 3 | darwin: agent comes back | `{comm: '/usr/sbin/distnoted', mode: 'returns'}`; uninstall 0; `pkill` count > 2 (killed in the loop); exactly one output line matches `/macOS's own background programs/`; user gone, home gone (`state(m)` equals `before`) | 3, 4, 7 |
| 4 | darwin: agent rebuilds the home | as 3, plus a handle that on `dscl -delete /Users/<user>` writes `<home>/Library/Preferences/x.plist`; uninstall 0; home gone; a `pkill -KILL -u <uid>` call after the `dscl -delete` | 7 |
| 5 | darwin: strict rule | `returns` agent plus a `stays` proc at `/usr/local/bin/node`; and separately one at `<home>/.local/bin/guildwise-runner`, and one at `/usr/sbin/../../usr/local/bin/x` (not normalised); each: uninstall 1, error names it, user and home still there | 5 |
| 6 | darwin + linux: stop message | seven `stays` procs, the first with `args: '--token=SECRET123'`; uninstall 1; `m.err` contains `Restart the computer, then run uninstall again`, the pid and name of five, `and 2 more`, never `SECRET123` or `--token` | 6 |
| 7 | darwin + linux: second run | after 6, empty the proc table; second uninstall 0; `state(m)` equals `before` | 8 |
| 8 | darwin: `ps` fails | a `stays` agent at `/usr/sbin/x` and `ps` exit 1 through `handle`: uninstall stops (no proof) | 5 |
| 9 | failAt | add `{ step: 'processes', fail: (c) => c.cmd === 'pkill' }` to the darwin list; in the shared test drop the `!mac &&` of the pgrep branch so darwin gets the same "will not stop" handle (pgrep `4242`, and `ps` answering `4242 <uid> /usr/local/bin/node`), the Linux path is unchanged | 10, 8 |
| 10 | linux: order unchanged | one `stops` proc; the mutating calls of the step are `loginctl disable-linger`, `loginctl terminate-user`, one `pkill -KILL -u <user>`, no `launchctl` | 9 |

All existing tests stay as they are (no proc in the table → `pgrep` exit 1, as today). Run the whole `apps/runner`
unit suite (`pnpm --filter <runner package> test` or `vitest run` in `apps/runner`).

## Acceptance criteria → design

1. bootout with uid from `lookupUser`, before the first `pkill`, both instances → `processes` step darwin branch; test 1.
2. bootout failure never stops → `allowFail`, no note; test 2.
3. kill again on each pass → `if (mac) kill()` after every sleep; test 3 (pkill count).
4. only macOS agents left → `isMacSystemProcess` on every leftover + one `note`; test 3.
5. any other process stops → `throw` when not all pass the rule (or `ps` failed / empty); tests 5, 8.
6. stop message: pid + name, max five, no arguments, restart advice, both platforms → `stillRunningMessage`,
   `comm=` only; test 6.
7. later steps finish, user and home gone → no process checks after the step, `rmSync` retries, `home` pre-kill,
   sweep after `dscl -delete`; tests 2, 3, 4.
8. second run after the stop finishes → existing resume model; tests 7, 9.
9. Linux unchanged apart from the message → darwin-only branches; test 10 and the existing Linux tests.
10. darwin `failAt` case → test 9.

## Risks

- **No real Mac in the sandbox.** Everything darwin is tested only through the fake system. The owner checks it on
  their own Mac (uninstall of a UAT runner); that check does not block the card. The handoff must say this.
- `comm` is argv[0]: a process can rewrite it. Accepted (see Options); the sweep by uid after `dscl -delete` ends such
  a process anyway.
- A system agent below `/System/` whose path has spaces passes; one outside the three prefixes stops the uninstall
  (safe direction; the message says to restart, after which the user has no running agents).
- The 10 s wait now always runs to its end on a Mac while an agent keeps coming back. Acceptable for a one-off command.
- `launchctl bootout user/<uid>` semantics differ slightly between macOS versions; failure is harmless by design.
