# Work shifts wait for the first tools check while it makes progress

## Question

After a start with a large Guildwise tools folder (measured on devbox, 2027-01-01, commit e4022a46c: 5.5 GB, about
66,800 files, load 40), the first check of the folder takes longer than the fixed 60 s that session starts wait for it.
Card, tester and DevOps shifts then start with toolchains off and fail for a reason that is not theirs.

What has to change so that:

- work shifts wait as long as the check makes progress (the 60 s becomes an idle limit) and say so in plain words,
- chats and Ada keep the fixed 60 s,
- the verdict, the pins, the trust steps and the DevOps sub-folder rules stay exactly as they are,
- the lease stays alive and a cancel ends the wait at once,
- the reader is faster (bounded concurrency), and
- tests never read the real tools folder?

The card also includes two small test repairs.

## Findings

### 1. The gate today (`apps/runner/src/box/first-tool-check.ts`)

- `FirstToolCheck` runs one `check()` callback. A fixed timer of `limitMs` (default `FIRST_TOOL_CHECK_LIMIT_MS = 60_000`)
  settles one shared promise with `timeout`, sets `offReason = 'first tool-folder check timed out after 60 s'` and logs
  once. A late success clears `offReason`. A late failure replaces it. `noteVerdict()` clears it after the gate settled.
- The gate has no progress signal of any kind.
- It is built in `Runner.start` (`apps/runner/src/runner.ts` ~2789). The check callback awaits `this.adopting`, then
  `treePins.checked(r)` for each root in `guard().whole`.
- Who waits:
  - `ShiftSupervisor.run` at `apps/runner/src/shifts/supervisor.ts:3484` (`await this.deps.firstToolCheck?.()`). Every
    shift kind that reaches the session start waits here: card (builder, reviewer, tester…), devops, release_prep, ceo
    (Ada), question, ba_task and consult. A hygiene DevOps shift returns earlier.
  - `ChatManager` at `apps/runner/src/chat/chat.ts:1416` and `:1634` (chats, CEO owner turns).
  - Both get `() => this.firstToolCheck?.wait()` from `runner.ts:1842` and `:1915`.
- `toolsOffNote` (`runner.ts` ~3546) uses `firstToolCheck.reason()` while the root is still `pending`.

### 2. Where the time goes (`apps/runner/src/box/tree-hash.ts`, `tool-box.ts`)

- `TreePins.checked(root)` first calls `warm(root)`, which is `warmTree`. It then runs a synchronous `status(root)`,
  which is `rootTreeHash`.
- `warmTree` is fully sequential. It does one awaited `readdir` per folder, one awaited `lstat` per entry, and one
  `open` + `stat` + stream + `stat` + `close` per uncached file, one after another.
  - Every one of those calls is a libuv thread-pool round trip. With 66,800 entries that is more than 270,000
    sequential round trips. At load 40 each round trip costs far more than on an idle machine.
  - This cost applies even on a second start with a full digest cache. The files are not read again, but every entry
    is still `lstat`ed one by one.
  - So a second start is "fast" only compared with re-hashing 5.5 GB. It is still serial stat latency.
- After `warmTree`, `rootTreeHash` walks the whole tree again, synchronously (`readdirSync` + `lstatSync`, cache hits).
  That blocks the event loop for the length of one warm walk over the metadata.
- Kept results: `DigestCache` is sealed with the policy key in `<policyDir>/tree-pin-cache.json`, and `warmTree` saves
  it once at the end (`cache.save()`).
  - `policyDir` is outside the data folder (`~/.config/aom-runner` by default, `AOM_RUNNER_POLICY_DIR` in tests). A
    fresh data folder therefore keeps the cache.
  - A fresh policy folder, or a stop before the first warm ends, reads everything again.
- Adoption (`Runner.adoptTreePins`, the first start of a new version) goes through the same `TreePins.warm`, one warm
  per root at a time. Its reading is the same reading the first check waits on.
- Conclusion: a reader that reports progress (entries seen, bytes hashed) gives an honest "still working" signal. That
  covers adoption, the first check and a status-triggered warm alike. A bounded pool for the fs calls attacks the real
  cost, which is serial latency, not bandwidth.

### 3. Lease and stop during the wait

- Server lease (`apps/server/src/dispatcher/claim.ts`): a claim sets `lease_expires_at = now + 1 h`. The heartbeat
  handler (`apps/server/src/runner-gateway/handlers.ts` ~1880) renews the lease to `now + 1 h` for every shift id in
  `heartbeat.activeShifts`. `reaper.releaseExpiredLeases` reclaims expired leases.
- Runner heartbeat (`runner.ts:1570`): `activeShifts: this.supervisor.activeShifts()`. That list keeps only
  `s.session || s.resumed`.
  - A fresh shift that waits before its session starts is therefore **not** in the heartbeat, and its lease is not
    renewed.
  - Today the lease simply runs on the 1 h from the claim. A long first check after a long worktree preparation can
    run past it.
- Reporting a waiting shift in the heartbeat is safe on the server as it is:
  - `stopIfClaimLost` finds a holder for a card claim, for a devops request (`status='running'` is set at
    `DevOpsShiftDispatched`) and for question, ba_task, ceo and release_prep.
  - The missed-heartbeat rule only looks at shifts the server has as `running`, and these are still `starting`.
  - No server change is needed.
- Stop: `handleStop` sets `s.stopReason`, aborts `s.prepAbort` and `s.stopAbort`, and stops `s.session` if there is one.
  - A stop that arrives before the session starts is handled at `supervisor.ts:3960`: "stop arrived while preparing".
    The session is stopped at once and the outcome is `stopped`.
  - `stopAll` (runner stop) goes through `handleStop` too.
  - So `s.stopAbort.signal` is the right signal to end the tools wait.

### 4. Test isolation (R7)

- `e2e/support/runner.ts` `runnerEnv()` already gives every E2E runner its own folders (commits d50f57a38 and
  84a328168, 2026-12-28):
  - `AOM_RUNNER_TOOLCHAINS_ROOT = <home>-toolchains` (not created) and `AOM_RUNNER_POLICY_DIR = <home>-policy`.
  - `mockToolchainsRoot()` honours the first only with `AOM_RUNNER_MOCK=1`, which `runnerEnv` sets.
  - `e2e/support/runner.test.ts` already asserts the path.
  - core-loop starts its runner through `startRunner()`, so **core-loop (incl. AC5) is already isolated on this base**.
    No E2E change is needed for this card. The tester verifies it.
- `apps/runner/test/dist.test.ts` starts `pair` / `repos add` / `start` with the inherited environment. It sets no
  `AOM_RUNNER_TOOLCHAINS_ROOT`, no `AOM_RUNNER_POLICY_DIR` and no `AOM_RUNNER_MOCK=1` (it only passes `pair --mock`). It
  therefore checks the **real** tools folder with the **real** policy folder. That is the case to fix, with the same
  three variables.
- The in-process runner tests already use their own folder (`harness.ts`: `toolchainsRoot: join(dataDir,
  'test-toolchains')`, and `policyDir: tmp(...)`).
- Outside this card: `e2e/combined/support/host.ts` sets a fake `HOME` but no `AOM_RUNNER_TOOLCHAINS_ROOT`.
  `toolchainsRoot()` uses the password-database home, not `$HOME`, so combined runners read the real folder. I put
  this on the backlog as a suggestion. It is not core-loop.

### 5. The two repairs

- `apps/web/src/components/hr/Recommendations.tsx` ~102: `setTimeout(..., 3000)` in `apply.mutate`'s `onSuccess` is
  neither kept nor cleared. The test is `apps/web/src/test/hr.test.tsx` (not under `components/hr/`).
- `apps/runner/test/claude-subagents-real.test.ts:249`: `expect(results[0]).toContain('not one of your delegation
  targets')`.
  - The guard's words come from `apps/runner/src/delegate/subagent-guard.ts:79`.
  - Under load, Claude Code's own permission rule refuses first, with its "… has been denied …" text.

## Options

**Progress signal**

- (a) A callback from the reader into the check.
- (b) A monotonic counter on `TreePins` that the gate polls. **Chosen: (b).**
  - It covers every reader of the root (adoption, the check, a status-triggered warm) without threading a callback
    through `checked`/`warm`/`adopting`.
  - It is trivial to fake in a unit test (a getter the test bumps).
  - The counter counts entries visited **and** bytes hashed. One very large file (an Android system image at load 40)
    then never reads as "no progress".

**Where the two modes live**

- (a) Two gate objects.
- (b) One `FirstToolCheck` with the existing `wait()` (fixed, unchanged) and a new `waitWhileReading()` (idle limit).
  **Chosen: (b).**
  - It keeps one check, one reason and one log.
  - Every existing test of `wait()` passes unchanged.

**Lease**

- (a) Widen `activeShifts()`.
- (b) A separate heartbeat list. **Chosen: (b).**
  - `activeShifts()` also feeds `hello` and the approvals page, and `devops.test.ts` / `m7-shifts.test.ts` assert it.
    A new `heartbeatShiftIds()` changes only what renews the lease.

**Cancel**

- (a) Race the wait against `s.stopAbort.signal` and let the existing "stop arrived while preparing" path end the
  shift. **Chosen: (a).**
  - This is how every other preparation step handles a stop: prep is aborted and the session is stopped at once.
- (b) A new early-exit end path before the session. Rejected: a new end path in `run()` is a larger regression surface
  than the card needs.

**Concurrency**

- A small local limiter (no new dependency) that gates every fs call of `warmTree`: `readdir`, `lstat` and the file
  read. **Default 8.** libuv's default pool has 4 threads, so 8 keeps it busy while the sha256 runs on the main thread.
  It is bounded so that a first check does not swamp a busy machine.
- `warmTree` only fills the digest cache. The verdict is computed by the unchanged, sorted, synchronous
  `rootTreeHash`, so the order of reads cannot change the verdict.

## Recommendation / design

### D1. `FirstToolCheck` (`apps/runner/src/box/first-tool-check.ts`)

Keep everything that exists: the constructor check callback, `wait()`, `reason()`, `noteVerdict()`, the fixed timer,
the texts and the late-success and late-failure rules. Add the following.

```ts
export type FirstToolCheckOutcome =
  | { kind: 'done' } | { kind: 'timeout' } | { kind: 'failed'; reason: string }
  | { kind: 'cancelled' }; // only from waitWhileReading

export interface ReadProgress { entries: number; bytes: number }

constructor(check, o: {
  log: (m: string) => void;
  limitMs?: number;                 // fixed limit of wait() AND idle limit of waitWhileReading()
  progress?: () => ReadProgress;    // absent: never any progress (idle counts from construction)
  tickMs?: number;                  // default min(1000, limitMs / 4)
})

/** Card, tester and DevOps work: waits while the check reads; ends after limitMs with no progress, or on abort. */
waitWhileReading(o: {
  signal?: AbortSignal;
  onWaiting?: () => void;                     // called once, only when it really has to wait
  onProgress?: (p: ReadProgress) => void;     // at most every progressEveryMs (default 30 s)
  progressEveryMs?: number;
}): Promise<FirstToolCheckOutcome>
```

- Keep a second promise, `finished`, that settles when the check itself resolves or rejects. It is independent of the
  fixed timer.
- `waitWhileReading` resolves as follows:
  - At once with `done`/`failed` if `finished` already settled.
  - At once with `cancelled` if the signal is already aborted.
  - Otherwise:
    - call `onWaiting()`,
    - start an unref'd interval of `tickMs` that compares `progress()` with the last value seen and stores the time of
      the last change,
    - resolve with `finished`'s outcome when it settles,
    - resolve with `cancelled` on `signal` abort (listener `{ once: true }`),
    - resolve with `timeout` when `now - lastChangeAt >= limitMs`.
  - The idle clock starts when the gate is constructed (the last change is construction time), **not** when the waiter
    joins. A waiter arriving after 60 s of silence therefore stops at once.
  - Always clear the interval and remove the abort listener.
- On idle timeout:
  - set `offReason` to the **same** text as today, `first tool-folder check timed out after ${secs} s` (so the
    existing note and the existing runner test still match),
  - log once: `first tool-folder check made no progress for ${secs} s: sessions start with toolchains off while it runs`,
  - mark the gate settled (`outcome`) so that `noteVerdict()` works as today.
- A later finish clears or replaces the reason exactly as today.
- `cancelled` sets no reason.
- `wait()` keeps its behaviour unchanged, including for a slow check that is still progressing. That is R3: chats and Ada
  still get their 60 s.

### D2. Progress counter and bounded reading (`tree-hash.ts`, `tool-box.ts`)

- `warmTree(root, cache, o)` gets these new options:
  - `concurrency?: number`, default `WARM_CONCURRENCY = 8` (exported const). Values below 1 are treated as 1.
  - `progress?: { entries: number; bytes: number }`, a mutable counter object.
- Shape of the new walk:

  ```ts
  const limit = limiter(o.concurrency ?? WARM_CONCURRENCY); // local helper: run(fn) => Promise, at most n in flight
  const reads: Promise<void>[] = [];
  const walk = async (dir: string) => {
    const names = await limit(() => readdir(dir)).catch(() => null); if (!names) return;
    const stats = await Promise.all(names.sort().map((n) => limit(() => lstat(join(dir, n), { bigint: true })).catch(() => null)));
    const dirs: string[] = [];
    names.forEach((n, i) => { /* progress.entries++; dirs: push unless excluded; files: racy rule as today,
                                else reads.push(limit(() => hashInto(cache, p, st, progress))) */ });
    for (const d of dirs) await walk(d);         // recursion is NOT inside a limiter slot (no deadlock)
  };
  await walk(realRoot); await Promise.all(reads); /* racy second pass as today */ cache.save();
  ```

  - `hashInto` is today's open / stat / stream / stat / close block. It adds `chunk.length` to `progress.bytes` per
    chunk.
  - Errors are swallowed exactly as today: the synchronous check decides.
- `rootTreeHash` gets an optional `onEntry?: () => void`, called once per entry. It is only a counter bump. The verdict,
  the hash input and the ordering are untouched.
- `TreePins`:
  - holds `private readonly readProgress = { entries: 0, bytes: 0 }`,
  - passes it to `warmTree` and to `rootTreeHash` (as `onEntry`),
  - exposes `progress(): ReadProgress` (a copy).
  - There is no change to the pins, `toStatus`, `checked`, `excludeOf`, the subroot rules or the cache format.
- Kept results stay as today (`DigestCache`, sealed, in the policy folder). Optional, and only if it stays small: save the
  cache every 30 s during a long warm, so that a stop during the very first read keeps what was read. Not required by
  the card; leave it out if it complicates the change.

### D3. Runner wiring (`runner.ts`)

- In `Runner.start`: `new FirstToolCheck(check, { log, progress: () => this.treePins.progress() })`.
- Supervisor dependency (`runner.ts:1842`): give it the gate itself:
  `firstToolCheck: () => this.firstToolCheck ?? undefined`.
  - It must be a getter that is read on each call, because `first-tool-check-runner.test.ts` swaps
    `runner.firstToolCheck`.
- Chat dependency (`runner.ts:1915`): **unchanged**, `() => this.firstToolCheck?.wait()`.
- `buildHeartbeat` (`runner.ts:1570`): `activeShifts: this.supervisor.heartbeatShiftIds()`.
- `hello` and `runningShifts()` keep `activeShifts()`.

### D4. Supervisor (`shifts/supervisor.ts`)

- Dependency type:
  `firstToolCheck?: () => Pick<FirstToolCheck, 'wait' | 'waitWhileReading'> | undefined`.
- Add `ActiveShift.waitingForTools?: boolean`.
- Exported pure helper:

  ```ts
  /** Card (incl. tester and reviewer), DevOps and release prep work waits while the first tools check reads; others 60 s. */
  export const waitsWhileToolsRead = (kind: string): boolean => kind === 'card' || kind === 'devops' || kind === 'release_prep';
  ```

  ceo (Ada), consult, question and ba_task keep `wait()`, as do chats (chat.ts).
- Replace line 3484 with `await this.waitForFirstToolCheck(s);`:

  ```ts
  private async waitForFirstToolCheck(s: ActiveShift): Promise<void> {
    const gate = this.deps.firstToolCheck?.();
    if (!gate) return;
    if (!waitsWhileToolsRead(s.msg.kind)) { await gate.wait(); return; }
    s.waitingForTools = true;
    const t0 = Date.now();
    try {
      const out = await gate.waitWhileReading({
        signal: s.stopAbort.signal,
        onWaiting: () => { this.addProgress(s, 'status', TOOLS_CHECK_LINE); this.flushProgress(s); },
        onProgress: (p) => { this.addProgress(s, 'status', `${TOOLS_CHECK_LINE}: ${p.entries.toLocaleString('en')} files read so far`); this.flushProgress(s); },
      });
      // one closing line only when it waited: "Tools checked (N files, M s)" / "...made no progress for 60 s: this shift starts without its tools"
    } finally { s.waitingForTools = false; }
  }
  const TOOLS_CHECK_LINE = 'Checking the tools on this computer (first start)';
  ```

- After a `cancelled` outcome, change nothing else. `s.stopReason` is already set, and the existing code at line 3960
  stops the session at once with outcome `stopped`. Do **not** add a new end path.
- `heartbeatShiftIds(): string[]` returns the ids of `active` shifts where
  `s.session || s.resumed || s.waitingForTools`.
  - Keep `activeShifts()` as it is.
  - Resumed shifts are already included. Fresh shifts are included only while they wait, so the lease is renewed
    every heartbeat (15 s), to `now + 1 h` on the server.
- The DevOps kind skips the toolchain note but still waits: keep it that way.

### D5. Tests

1. `apps/runner/test/first-tool-check.test.ts`: **add** a `describe('waitWhileReading')` block. Use fake timers and a
   progress getter the test bumps. Leave the existing cases untouched.
   - A reader that progresses every 10 s for 150 s: no resolution at 60 s or 120 s. Resolves `done` when the check
     ends. `onWaiting` is called once. `onProgress` is called.
   - Progress stops at 30 s: resolves `timeout` at 90 s (not at 60 s). The reason is
     `first tool-folder check timed out after 60 s`. Exactly one log.
   - The same progressing reader: `wait()` still resolves `timeout` at 60 s. This is R3 (chat/Ada).
   - Abort at 20 s: resolves `cancelled` within the same tick. `reason()` stays null. No timer is left
     (`vi.getTimerCount()` is back to its value before the call).
   - Already finished: resolves at once and `onWaiting` is not called. A failing check resolves `failed` at once.
   - A waiter that joins after 60 s of no progress resolves `timeout` at once.
   - A large file: only `bytes` changes, and that counts as progress.
2. `apps/runner/test/first-tool-check-runner.test.ts`: **add** cases. Real timers, with a `FirstToolCheck` injected as
   the existing cases do, with `limitMs: 400` and a `progress` getter driven by a `setInterval` the test controls.
   - A card shift keeps waiting past 400 ms while progress moves (hold for about 2 s). After release the tool bin is on
     PATH. `server.of('shift.progress')` contains `Checking the tools on this computer (first start)`.
   - Lease: `startHarness({ heartbeatSec: 1 })`, a wait of about 3.5 s. At least 2 `heartbeat` frames carry the
     shift's id in `activeShifts` during the wait. After the wait, the shift is reported as before.
   - Cancel: `server.send('shift.stop', { shiftId, reason: … })` during the wait. The wait ends within 1 s (measure
     with `Date.now()`). `shift.ended` has outcome `stopped`, not a failure. No "toolchains off" failure note is
     needed.
   - Stall: progress stops. The shift starts after about 400 ms with the tools off and the existing note. The existing
     "never finishes" case already covers this; keep it.
   - `waitsWhileToolsRead`: true for card and devops (and release_prep), false for ceo, consult, question and ba_task.
3. `apps/runner/test/tool-pin-lib.test.ts` (holds the `warmTree` and `rootTreeHash` tests). Add a new
   `describe`; leave the existing cases as they are:
   - The limiter never has more than n calls in flight (unit test of the helper with deferreds).
   - `warmTree` with concurrency 1 and with concurrency 8 on the same folder (nested folders, links, around 200 files)
     leaves identical cache contents, and `rootTreeHash` gives the same hash.
   - Kept results: a second `warmTree` with a `DigestCache` loaded again from the sealed file (use `tmp` and
     `ensurePolicyKey`) hashes 0 bytes (`progress.bytes === 0`), and gives the same verdict.
   - The progress counter grows with entries and bytes.
   - Every existing test passes **unchanged**: `first-tool-check*`, `tool-pin-lib*`, `gate-fixes-3-units`,
     `gate-fixes-5-units` (`checkFolder`), `restore-points-async` and `maintenance-restore`.
4. `apps/runner/test/dist.test.ts`:
   - Run `pair`, `repos add` and `start` with
     `env: { ...process.env, AOM_RUNNER_MOCK: '1', AOM_RUNNER_TOOLCHAINS_ROOT: `${dir}-toolchains`, AOM_RUNNER_POLICY_DIR: `${dir}-policy` }`.
     These are the same variables as `e2e/support/runner.ts`. Do not add a new switch.
   - Assert that the value is not `toolchainsRoot(accountHome())`.
   - The mock build shift ends `reported` within its 30 s.
5. `apps/web/src/test/hr.test.tsx`:
   - a new case: apply, then unmount at once, then advance 3 s (fake timers); no error and no state update after
     unmount (spy `console.error`);
   - run the file repeatedly (for example 20 times) in the handoff.
6. `apps/runner/test/claude-subagents-real.test.ts:249`:
   - `expect(results[0]).toMatch(/not one of your delegation targets|has been denied|permission/i)`. Confirm Claude
     Code's real deny text once and narrow the pattern to it.
   - Keep `expect(api.seen.subagentCalls).toHaveLength(1)`, which proves that the refused type never ran.
   - Add `expect(results[0]).not.toContain('SUB-REPLY')`. The test must still fail when the call is not refused.
   - The `asked` expectation stays: with either refusal the guard is never asked over the IPC for the refused type.

### D6. Recommendations.tsx (R8)

```tsx
const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
useEffect(() => () => { for (const t of timers.current) clearTimeout(t); timers.current.clear(); }, []);
// in onSuccess:
const t = setTimeout(() => { timers.current.delete(t); setApplied(/* as today */); }, 3000);
timers.current.add(t);
```

### D7. Measurement (R6, AC "the card carries the numbers")

- Add a small read-only script, `apps/runner/scripts/measure-tool-check.ts`, run with tsx:
  - Argument: a folder (default `toolchainsRoot()`).
  - It makes a temporary policy folder with `ensurePolicyKey`.
  - It runs `warmTree` and then `rootTreeHash` with a `DigestCache` backed by a file in that temporary folder, which is
    the first start. It then builds a new `DigestCache` from the same file and runs again, which is the second start.
  - It prints the files, the bytes, both durations, the concurrency, `os.loadavg()`, `os.cpus().length` and the
    hostname.
  - Run it once with `--concurrency 1`, the old behaviour, and once with the default.
  - It writes nothing outside its temporary folder and never touches the real pins or cache.
- If the builder's shell cannot read the large folder, ask DevOps (`aom devops`) to run it on devbox.
- Post the numbers with `aom comment`, in this form:

  > folder: N files, X GB. first start: A s (c=1) → B s (c=8). second start: C s → D s. machine: host, cpus, load.

#### Measured (2027-01-01)

The script measures one root, and leaves the `devops` subfolder out, as the tool folder's own pin does. The first
check at a start reads both: the tool folder and each `devops/<tool>/<version>`, which is its own root, one after the
other. So the script was run once on the tool folder and once with the `devops` folder as its argument.

Machine: devbox, 16 cores. Run as the runner user, commit 455384b89, with the tool folder mounted read-only and its
files already in the page cache.

| Folder | Entries | Size | First start, c=1 | First start, c=8 | Second start, c=1 | Second start, c=8 | Load |
|---|---|---|---|---|---|---|---|
| Tool folder without `devops` | 7,080 | 877 MB | 2.8 s | 1.2 s | 0.3 s | 0.3 s | 12 to 27 |
| `devops` subfolder | 118,555 | 6.15 GB | 50.3 s | 20.8 s | 6.5 s | 5.3 s | 14 to 25 |
| Together (first start) | | | 53 s | 22 s | | | |

- `du --apparent-size` gives 6.5 GB, and there are 87,043 files.
- Every verdict was `ok`, and the second start gave the same verdict.
- Eight readers are about 2.4 times as fast as one. A second start with the kept results is fast.
- At a load of 40 to 70, or with a cold disk, the first check still takes longer than 60 s, so waiting while it makes
  progress is still needed.
- The progress counter (`TreePins.readProgress`) is one counter for every root of the process. It keeps growing from
  one root to the next, so the idle limit does not end the wait between two roots. `tree-hash-warm.test.ts` tests
  this ("one progress across every root").

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Card, tester and DevOps shifts keep waiting past 60 s while files are read, then start with toolchains on | D1 `waitWhileReading`, D4 `waitsWhileToolsRead` (card covers tester and reviewer), D2 progress counter. Tests D5.1 and D5.2 |
| Plain-words progress line | D4 `TOOLS_CHECK_LINE` plus files read so far. Test D5.2 |
| No file read for 60 s: toolchains off with the existing reason. Unit test with a stalling reader | D1 idle timeout with the same reason text. Tests D5.1 and D5.2 (stall) |
| Chat or Ada starts after at most 60 s | chat.ts unchanged (`wait()`); ceo kind on `wait()`. Tests D5.1 (wait at 60 s) and D5.2 (kind helper) |
| Verdict unchanged, no pin, trust or sub-folder change, existing tests unchanged | D2 touches only the cache filler and a counter; `rootTreeHash` verdict logic, `toStatus` and `guardRoots` untouched. Test D5.3 (same hash at c=1 and c=8) plus the unchanged suites |
| Lease renewed during a long wait | D3 and D4 `heartbeatShiftIds`; the server renews 1 h per heartbeat. Test D5.2 (lease) |
| A cancel ends the wait at once, shift ends as cancelled or stopped | D1 abort, D4 existing stop path. Tests D5.1 and D5.2 (cancel) |
| Bounded concurrency; a second start reuses kept results | D2 limiter (8), `DigestCache` unchanged. Test D5.3 |
| Measured numbers on the card | D7 |
| dist.test.ts and core-loop on their own tools folder | D5.4 (dist). core-loop is already isolated by `runnerEnv` (`e2e/support/runner.ts:48`, asserted in `runner.test.ts`); the tester confirms |
| Recommendations timer cleared; hr.test.tsx clean when run repeatedly | D6, D5.5 |
| claude-subagents-real accepts either refusal, fails when not refused | D5.6 |

## Risks

- **Heartbeat semantics.** Only `buildHeartbeat` changes. `hello` still lists only shifts with sessions, so a reconnect
  during the wait behaves exactly as a reconnect during worktree preparation does today.
- **Event-loop stalls.** The final synchronous `rootTreeHash` still blocks while it walks. The `onEntry` bump makes the
  first tick after it see progress, so a long synchronous walk is not mistaken for idle.
- **A real hang with no progress.** For example, an NFS stall inside `open` stops the counter. After 60 s the shift
  falls back to tools off. That is the required safe direction, never unchecked tools.
- **Memory.** `reads` holds one promise per uncached file, about 67k closures: a few MB.
- **Conflicts with other cards in `runner.ts` and `supervisor.ts`** (GWP-920, GWP-922 per planning): the edits are
  small and local (two lines in `runner.ts`, one helper in `supervisor.ts`).
- **Group with GWP-924** (core-loop AC8, tester): this card needs no core-loop edit, so there is no overlap in that
  file.
