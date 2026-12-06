# N11a: a staging lock for each tool and version that works across processes

## Question

`withEnsureLock` (`apps/runner/src/toolchain/ensure-lock.ts`) is a promise mutex, so it only covers the process that holds it. Several processes can still stage the same archive into `<toolchainsRoot>.stage` at the same moment and use the same names (`<tool>-<version>-<file>` and `<tool>-<version>.partial`):

- the terminal install (`guildwise-runner pdf-renderer install`, setup item 11, `extras install`);
- a runner process running `env.ensure`;
- a second runner process (one per pairing, all with the same account home and so the same toolchains root).

`installArchive` removes and recreates both names (`rmSync(file)`, `rmSync(partial)`) before it writes, so a second process wipes the first one's download or half-unpacked folder while the first is still working. The goal is a file lock for each tool and version that has exactly one holder across processes, recovers from crashed holders, has a time limit, and never breaks a lock that a live process holds.

## Findings

1. **All installs go through `installArchive`.** `runUserInstall` is called only through `createUserInstaller().install` (from `ensure.ts`, `playwright.ts`, `extras.ts`, the terminal `installE2eBrowserNow`/`pdfRendererCmd`, setup) and from tests. A lock inside `installArchive` covers every caller, and no caller has to change.
2. **The check for an existing install runs before the download** (`existsSync(present)`). A process that waited has to check again after it gets the lock, or it downloads a second time.
3. **The stage folder is a sibling of the root** (`~/.local/share/guildwise/toolchains.stage`), not inside it. Tree pins (`TreePins.fullHash(root)`, `keepingToolPin`) never see files there, so lock files do not change any pin.
4. **Existing tests require an empty stage folder after an install** (`user-install.test.ts:200, :901`, `extras.test.ts:107`, `toolchain-playwright-pins.test.ts:106`). So lock files must sit directly in `.stage` and be removed on every exit path. A `.locks/` subfolder would be left behind and break these tests.
5. **Helpers that already exist:** `pidAlive(pid)` and `procStartTime(pid)` in `apps/runner/src/runs/proc.ts`. `pidAlive` treats `EPERM` as alive, and `procStartTime` reads `/proc/<pid>/stat` on Linux and runs `ps -o lstart=` on macOS. Both are built on Node built-ins only.
6. **Every waiter would break a plain `open(path, 'wx')` followed by a write.** Between the create and the write the file exists but is empty. A waiter that reads it then sees unparseable content, applies the stale rule (requirement 3) and deletes a lock a live holder has. The record has to show up at the lock path in full in one atomic step.
7. **Removing a stale lock and creating a new one with `wx` is not enough on its own.** Two waiters A and B both read the same stale record S. A unlinks it and creates L_A. B then calls `unlink(path)`, which removes L_A, because unlink works on the path, not on the file B saw. Both then think they hold the lock. Removal needs its own guard.
8. **Cancellation:** `runUserInstall` has no AbortSignal. Cancellation means a thrown error (an exec timeout, an error from the download) or the process dying (Ctrl-C at the terminal, SIGKILL). A `finally` covers the thrown errors. Process death leaves a lock with a dead pid behind, and the stale rule covers that. A `.partial` or download left behind is already safe, because `installArchive` removes both names before it writes.
9. **Node 22.23** (`.nvmrc`, `engines`). Tests already spawn `process.execPath -e ...` (`runner-v3-units.test.ts:415`), so a cross-process test can run under vitest.

## Options compared

| Option | Atomic with content | Safe stale takeover | Notes |
|---|---|---|---|
| A. `open('wx')` then write; stale = dead pid or unparseable; unlink, then `wx` again | no (empty-file window, finding 6) | no (finding 7) | The literal wording of the card. It can break a live lock. |
| B. Like A, but a fresh empty or unparseable file counts as alive for N seconds (by mtime) | partly | no | The real fs mtime and the injected clock disagree, so AC 2 ("unparseable, goes ahead at once") is slow or flaky. |
| **C. Write the record to a unique temp file (`wx`), then `link(tmp, lock)`; take over a stale lock under a `.reap` guard that re-reads the record first** | yes: `link` fails with `EEXIST` and the lock path only ever holds a complete record | yes | Node built-ins only. Works on Linux and macOS local filesystems. Falls back to direct `wx` where hard links are not supported. |
| D. `mkdir` lock folder | yes for the create | no | Content has to go in a second file, so finding 6 comes back. Leaves folders behind. |
| E. `flock` | yes | the kernel releases it on death | Not in Node core, which the constraints rule out. |

`link()` is the usual way to create an exclusive lock that holds content (the same approach as `lockfile`/`proper-lockfile`). Like `O_EXCL`, it is atomic and exclusive, and the temp file itself is created with `'wx'`. That satisfies requirement 1 and also closes the window in finding 6.

## Recommendation

Option C, in a new module `apps/runner/src/toolchain/stage-lock.ts`, called from `installArchive` only on the path where the tool is not installed yet.

## Design

### Files

| File | Change |
|---|---|
| `apps/runner/src/toolchain/stage-lock.ts` (new) | `withStageLock`, the lock record, acquire/reap/release, `StageLockTimeoutError`, `StageLockDeps` with defaults |
| `apps/runner/src/toolchain/user-install.ts` | `UserInstallDeps.stageLock?: Partial<StageLockDeps>`. `installArchive` wraps the download, verify, unpack and move block in `withStageLock` and checks `present` again inside. The timeout error is turned into a `UserInstallError`. |
| `apps/runner/test/user-install-lock.test.ts` (new) | the tests below |
| `docs/RUNNER.md` | new `#### Staging lock` under `### Stack tools` (draft below) |

No caller changes: `ensure.ts`, `playwright.ts`, `extras.ts`, `stacks.ts`, `sources.ts`, `storage/pdf.ts` and `cli.ts` keep using `createUserInstaller`/`runUserInstall`, whose signatures do not change. `ensure-lock.ts` does not change.

### Names in `<root>.stage` (stage and `.partial` names unchanged)

- `<tool>-<version>.lock`: the lock
- `<tool>-<version>.lock.reap`: the guard, held for a few milliseconds while a stale lock is removed
- `<tool>-<version>.lock.<pid>.<8 hex>.tmp`: the temp file the record is written to before `link`, removed at once

The names are `.lock*` after the version, while downloads are `-<file>` after the version and the unpack folder is `.partial`, so they cannot clash for the same tool and version. All of them are gone after every install, so the existing "stage folder is empty" checks still pass.

### Lock record (JSON, one line, mode 0600)

```json
{"pid":12345,"host":"ws-01","startedAt":"2026-12-06T08:00:00.000Z","startTime":"123456","token":"<randomUUID>"}
```

`startTime` is `procStartTime(process.pid)`, or `null`. `token` tells this holder apart from any other process or call. `host` is for diagnosis only (see Risks).

### API

```ts
// stage-lock.ts: Node built-ins plus runs/proc.ts only
export interface StageLockDeps {
  now(): number;                                 // default Date.now
  sleep(ms: number): Promise<void>;              // default setTimeout promise (unref'd)
  isAlive(pid: number): boolean;                 // default pidAlive (runs/proc.ts)
  startTime(pid: number): Promise<string | null>;// default procStartTime
  host(): string;                                // default os.hostname
  timeoutMs: number;                             // default 30 * 60_000
  pollMinMs: number;                             // default 200
  pollMaxMs: number;                             // default 5_000
  noticeEveryMs: number;                         // default 60_000 (repeat the "waiting" log line)
}
export interface LockHolder { pid: number; host?: string; startedAt?: string; raw: string }
export class StageLockTimeoutError extends Error {
  constructor(readonly lockPath: string, readonly holder: LockHolder | null, readonly waitedMs: number) { ... }
}
export function stageLockPath(stage: string, tool: string, version: string): string; // join(stage, `${tool}-${version}.lock`)
export async function withStageLock<T>(
  o: { stage: string; tool: string; version: string },
  deps: Partial<StageLockDeps> | undefined,
  log: (l: string) => void,
  fn: () => Promise<T>,
): Promise<T>;
```

The timeout error is its own class so that `stage-lock.ts` does not import `user-install.ts` (which imports it: a cycle). `installArchive` catches it and throws a `UserInstallError`.

### `installArchive` after the change (the inner block stays as it is)

```ts
const present = a.present ?? dest;
if (existsSync(present)) {
  log(`  ${a.tool} ${a.version}: already installed`);
} else {
  const tmp = stageDir(root);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    await withStageLock({ stage: tmp, tool: a.tool, version: a.version }, deps.stageLock, log, async () => {
      if (existsSync(present)) {                 // another process finished it while we waited
        log(`  ${a.tool} ${a.version}: already installed (by another install)`);
        return;
      }
      /* existing block, unchanged: file name, rmSync, download, digest check, partial, unpack, markers, move, finally cleanup, "installed in" log */
    });
  } catch (err) {
    if (err instanceof StageLockTimeoutError) throw new UserInstallError(timeoutMessage(a, err));
    throw err;
  }
}
/* bins linking unchanged (outside the lock, as today) */
```

`tool`/`version` are already checked against `^[\w.+-]+$` before this point, so lock names cannot escape the stage folder.

Timeout message (names tool, version, lock path and pid, as AC 3 asks):

```
another install of <tool> <version> is still running (pid <pid>[ on <host>], since <startedAt>): gave up after <n> min waiting for <lockPath>. The lock was left in place; if pid <pid> is not a Guildwise install, remove <lockPath> and try again.
```

### Acquire loop

```
acquire(path):
  deadline = now() + timeoutMs; delay = pollMinMs; lastNotice = -Infinity; last = null
  loop:
    if tryCreate(path, record) -> held.add(token); return
    h = readHolder(path)                    // {gone} | {raw, rec|null}
    if h.gone: continue                     // released between our create and read: retry at once
    last = h
    if await isStale(h):
      if await reap(path, h): continue      // removed: retry the create at once (no sleep)
    if now() >= deadline: throw new StageLockTimeoutError(path, holderOf(last), waited)
    if now() - lastNotice >= noticeEveryMs:
      log(`  ${tool} ${version}: waiting for another install (pid ${pid}, since ${startedAt}); lock ${path}`)
      lastNotice = now()
    await sleep(min(delay, deadline - now())); delay = min(delay * 2, pollMaxMs)
```

**tryCreate(path, json)**: write `json` to `<path>.<pid>.<hex>.tmp` with `{ flag: 'wx', mode: 0o600 }`, then `linkSync(tmp, path)`. On `EEXIST` return false. If `link` is not supported (`EPERM`, `ENOTSUP`, `ENOSYS`, `EXDEV`), fall back to `openSync(path, 'wx')` plus `writeSync` (the empty-file window comes back only on such filesystems). Always `rmSync(tmp, { force: true })` in a `finally`.

**readHolder(path)**: `readFileSync`. `ENOENT` → `{gone}`. Other read errors or JSON that does not parse → `{raw, rec: null}`. A record whose `pid` is not a positive integer counts as `rec: null`.

**isStale(h)**, with each rule in this order:
1. `rec === null` (unreadable, unparseable, no valid pid) → stale.
2. `rec.pid === process.pid`: stale unless `held` (a module-level `Set<string>` of tokens this process holds) contains `rec.token`. This covers a lock left by an earlier run of this process that had the same pid (containers often reuse pids). Two calls in the same process (AC 1) see the real token in `held` and wait.
3. `!isAlive(rec.pid)` → stale.
4. `rec.startTime` set and `await startTime(rec.pid)` is a non-null value that is different → stale (the pid was reused). A `null` from `startTime` never counts as stale, so a broken `ps` cannot break a live lock.
5. Otherwise alive. Never removed.

**reap(path, observed)**: take `<path>.reap` with `tryCreate`.
- If the guard is held by someone else: when the guard is itself stale by the same rules, `unlinkSync` it (best effort, ignore `ENOENT`). Either way return false, so the caller sleeps and tries again.
- If we hold the guard: read `path` again. If it is gone, return true. If `raw === observed.raw` and it is still stale, `unlinkSync(path)` and log `  removed a stale lock for <tool> <version> (pid <pid>, since <startedAt>)`. Release the guard in a `finally`, removing it only if it still holds our token. Return true.

Because the record is compared under the guard, a waiter that observed S and arrives late sees L_A (different `raw`) and goes back to waiting. That closes finding 7.

**release(path, token)**: in the `finally` around `fn()` (success, `UserInstallError`, any other throw). Read the lock and `unlinkSync` it only if `rec.token === token` (ignore `ENOENT`). Otherwise log that the lock was replaced and leave it. Then `held.delete(token)`. Errors during release are logged and do not hide `fn`'s own error.

### Deadlocks and lock order

- `withEnsureLock` is in-process and, where it is used, is always taken first (runner `env.ensure` → `installer.install` → `runUserInstall` → stage lock). Nothing ever waits on `withEnsureLock` while it holds a stage lock: the stage lock is held only around one archive's download, unpack and move, and no code in that block takes the ensure lock.
- Stage locks are never nested. A plan's archives are handled one after another, and each lock is released before the next archive. A plan that lists the same tool and version twice takes the lock twice in turn, not inside itself.
- A runner that holds its ensure lock and waits on a terminal install's stage lock just waits (up to `timeoutMs`). The terminal process never waits for the runner's ensure lock, so there is no cycle. The same holds for two runner processes.
- Different tools and different versions use different lock names, so they never wait on each other (AC 5).

### Data model and config

There is no persisted state apart from the short-lived lock files. No config key and no environment variable: the time limit is fixed (30 min, which covers the 20 min unpack limit plus a slow Chromium or .NET download) and can be changed only through `UserInstallDeps.stageLock` in tests.

## Acceptance criteria → design

| AC | Covered by | Test (in `user-install-lock.test.ts`) |
|---|---|---|
| Two concurrent installs of the same tool and version: one waits, staged and unpacked once, both installed | acquire loop, then the second `present` check inside the lock | (1) two `runUserInstall` calls on the same `deps` (a `world()`-style fixture: tmp home, real tar), `download` held on a deferred promise. Check `downloads.length === 1`, one "waiting for another install" log line, a single "already installed (by another install)" line, both calls resolved, stage folder empty. Injected `sleep` hands control to the event loop (`setImmediate`) and moves a fake clock forward. |
| Dead pid or unparseable lock is removed, the install goes ahead without waiting | `isStale` rules 1 and 3, `reap` | (2a) create `<stage>/t-1.lock` with `{pid: 999999,...}` and `isAlive: () => false`. (2b) create it with content `garbage`. Check the install succeeded, `sleep` was never called, the log has the removal line, and the lock is gone afterwards. |
| Live pid past the time limit gives a `UserInstallError` naming tool, version, path and pid, and the lock stays | rule 5 plus the deadline | (3) a lock with `pid: 4242`, `isAlive: () => true`, `timeoutMs: 1000`, a fake clock moved forward by `sleep`. `expect(runUserInstall(...)).rejects` is an instance of `UserInstallError` whose message has `t`, `1`, the lock path and `4242`. The file is still there, unchanged, and nothing was downloaded. |
| An install that fails partway leaves no lock, and the next one starts at once | `finally` release | (4a) `download` throws. (4b) an `exec` for unzip/tar that returns exit 1. (4c) checksum mismatch. Each time: no `.lock` in stage, and a second install with good fixtures succeeds with `sleep` never called. |
| Different tools or versions do not block each other | names per tool and version | (5) hold `t 1`'s download on a deferred, start `t 2` and `u 1`: both finish while `t 1` is still held, and `sleep` is never called. |
| Lock works across processes | `link`/`wx` semantics | (6a) child `process.execPath -e` creates the lock with `writeFileSync(p, JSON.stringify({pid: process.pid, ...}), {flag: 'wx'})`, prints `held`, waits for a line on stdin, unlinks, exits. The parent starts an install with the real `isAlive`, waits for the "waiting" log, writes to the child's stdin, and the install then finishes with one download. (6b) the same child, killed with SIGKILL: the parent removes the stale lock and goes ahead. (6c) the parent holds the lock inside `withStageLock` while a child tries `writeFileSync(p, 'x', {flag: 'wx'})` and must exit with `EEXIST`. |
| Existing ensure-lock, tool-pin-lib, tool-pin-lib-runner, runner-pdf-repair tests pass unchanged | the stage lock is optional and defaults to real deps. Without contention it never sleeps, and all its files are removed. | run those files plus `user-install`, `extras`, `toolchain-playwright*` |
| docs/RUNNER.md describes the lock | the docs section below | |

Also unit-test `stage-lock.ts` directly: the reap race (two acquirers both see the same stale record, and only one ends up holding the lock: pre-create the stale lock and run two `withStageLock` calls together, with an `fn` that records overlap), the same-pid-but-not-held rule, and the reused-pid start time rule.

## Draft for docs/RUNNER.md (`#### Staging lock`, under `### Stack tools`)

> Every download is staged in `~/.local/share/guildwise/toolchains.stage/`, next to the toolchains folder. Before a tool version is downloaded, the installer creates `toolchains.stage/<tool>-<version>.lock`. It holds the installing process's pid, host, start time and a token. A second process (the terminal `pdf-renderer install`, `extras install`, setup, or a runner for another pairing) that wants the same tool and version waits. It logs `waiting for another install (pid …)` once a minute, and when the lock is released it checks again and reports `already installed (by another install)` instead of downloading a second time. Different tools, and different versions of one tool, never wait for each other.
>
> A lock whose pid is no longer running, whose pid now belongs to a different process, or whose content cannot be read is stale: the next install removes it and goes ahead at once. A lock held by a running process is never removed. The wait lasts at most 30 minutes, after which the install fails with a message naming the tool, version, lock file and pid, and the lock is left in place.
>
> A lock left behind (for example after the machine lost power during an install) normally clears itself on the next install. If an install reports the time limit, check the pid with `ps -p <pid>`. If it is not a Guildwise install, remove the `.lock` file and press Check again (or run the install again). Files ending in `.lock.reap` or `.tmp` in that folder can be removed the same way when no install is running.

## Risks

- **pid reuse:** handled by the start time rule (rule 4) and the same-pid rule (rule 2). If `ps`/`/proc` cannot answer, a reused pid looks alive, and the operator removes the file after the timeout message. That is the safe failure.
- **Hostname is diagnostic only.** On macOS the hostname changes with the network, so comparing hosts would make stale locks impossible to remove there. A home folder shared across machines (NFS) is not supported for the toolchains root anyway, since it holds binaries for one platform. This is written down, not guarded against.
- **Filesystems without hard links** fall back to `wx` plus a write. The empty-file window then exists again but is a few microseconds long.
- **A crash inside the reap guard window** (a few milliseconds) leaves a `.reap` file, which the next waiter removes by the same stale rule. In theory two reapers could then overlap, but each one compares the record before it unlinks, so a lock just taken by someone else is not removed.
- **Linking bins stays outside the lock.** Two processes linking the same `bin/<name>` at the same moment could hit `EEXIST` in `symlinkSync`. That race already exists today and is out of scope. If the builder wants, linking can move inside the lock on the install path, but the "already installed" fast path stays without a lock.
- **merge-mode archives:** two different .NET SDK versions going into the same `into.dir` at once still merge without coordination (they use different locks by design, AC 5). That is the same as today.
- **Runner waiting up to 30 min while it holds its ensure lock:** other `env.ensure` calls in that process queue behind it, and `holdForRestart` gives up after its own time limit. This is acceptable, because the alternative is corrupt staging.

## Manual check (for the tester or UAT)

On a workstation, with the runner stopped (`pdf-renderer install` refuses while the runner runs), start `guildwise-runner pdf-renderer install` in two terminals at the same time, or start one terminal install and then the runner. One logs "waiting for another install", both finish, and `ls ~/.local/share/guildwise/toolchains.stage` is empty afterwards.
