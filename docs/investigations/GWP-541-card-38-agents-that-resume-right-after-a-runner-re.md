# GWP-541: sessions that start right after a runner restart lose their toolchains

## Question

After a restart the runner resumed eight shifts within about 2 s, while the first check of the Guildwise tool folder
took about 4 s (cold digest cache). Every session started in that window got "toolchains off ... still being checked"
and kept it for its whole life (no node tools on PATH, no `PLAYWRIGHT_BROWSERS_PATH`). How should the runner hold
session starts until the first check has a result, with a 60 s limit, without weakening the check?

## Findings (code read on `development` at 47309b28d)

1. **The check.** `TreePins.status(root)` (`apps/runner/src/box/tool-box.ts:407`) computes the tree hash synchronously
   with a 32 MB read budget. With a cold digest cache the budget runs out, the result is `pending`, and only then a
   background `warm(root)` (`:429`) starts. `warm()` swallows its own errors (`.catch(err => this.warn(...))`, `:437`),
   so nobody can tell a failed warm from a finished one. `warmTree` (`tree-hash.ts:345`) is async I/O plus one sleep of
   `racyMs` (2 s) when it meets files younger than that.
2. **The start sequence.** `Runner.start()` (`runner.ts:2393`) calls `adoptTreePins()` (`:2404`, which on the first
   start of a version warms and pins in the background as `this.adopting`) and later `this.supervisor.resumePersisted()`
   (`:2515`) without waiting for anything tool-related. `resumePersisted` (`supervisor.ts:1601`) fires `handleStart`
   for every persisted shift (`void`), so all of them race into `run()` at once. `client.start()` (heartbeat, new
   shifts, chats) follows at `:2521`.
3. **Where a session reads the verdict.** There are exactly three places where an agent session takes its toolchains,
   each by one synchronous `ToolchainRegistry.resolve()`:
   - `ShiftSupervisor.run()` (`supervisor.ts:2825`): PATH (`agentPath`, `:2972`), `toolchainReadDirs`, the toolchain
     note in the instructions (`:2827`) and the tester's `PLAYWRIGHT_BROWSERS_PATH`, which is only set when the browser
     cache lies in one of `tc.readDirs` (`:2851-2857`).
   - `ChatManager.runSessionTurn()` (`chat/chat.ts:1374`) and `ChatManager.run()` (`chat/chat.ts:1579`).

   `resolve()` asks `treeOk`/`pathOk` (`runner.ts:1420-1426`), which ask `TreePins.ok/pathOk` -> `status()`. A
   `pending` root drops every entry under it, and `onDropped` -> `Runner.toolsOffNote()` (`runner.ts:3079`) writes
   "the Guildwise tool folder is still being checked after a start or an install". The session keeps that PATH and
   note for its life: nothing re-resolves it.
4. **No watchdog in the way.** The shift idle watchdog (`supervisor.ts:1863`) only looks at shifts with a session; a
   stop that arrives before the session exists is already handled right after the session starts (`:3268`, "stop
   arrived while preparing"). The shift holds its slot from `this.active.set` (`:1511`) on.
5. **Name clash.** `Runner.toolGate()` already exists (`runner.ts:5037`, the DevOps install PATH gate). The new gate
   needs another name.

## Options

| | Where the hold is | Verdict |
|---|---|---|
| A | `await` the first check in `Runner.start()` before `resumePersisted()` | Rejected. It also holds `client.start()` (heartbeat, server lease) for up to 60 s and does not cover shifts and chats that arrive later through the connection. |
| B | Make `resolve()` (or `status()`) block / re-resolve the session later | Rejected. `resolve()` is synchronous and used by run environments, release jobs and the DevOps install path; making it wait changes many callers. Re-resolving a running session is not possible (PATH is fixed at spawn). |
| C | **One shared "first check" promise owned by the runner, awaited right before each of the three `resolve()` calls** | **Chosen.** One check, one deadline, no change to the check itself, the heartbeat and connection keep running, slots are kept (the shift is already in `active`), and later re-checks never wait because the promise is settled. |

## Design (option C)

### New module `apps/runner/src/box/first-tool-check.ts`

```ts
/** GWP-541: how long session starts wait for the first tool-folder check after a start (fixed, not configurable). */
export const FIRST_TOOL_CHECK_LIMIT_MS = 60_000;

export type FirstToolCheckOutcome =
  | { kind: 'done' }                       // the check reached a verdict (ok, changed, unpinned, refused, absent)
  | { kind: 'timeout' }                    // still running at the limit
  | { kind: 'failed'; reason: string };    // threw, or no verdict after a full read

export class FirstToolCheck {
  private outcome: FirstToolCheckOutcome | null = null;
  private offReason: string | null = null;  // the text for toolsOffNote while it applies
  private readonly settled: Promise<FirstToolCheckOutcome>;
  constructor(check: () => Promise<void>, o: { log: (m: string) => void; limitMs?: number }) {
    // started once, in the constructor; the deadline counts from here
    // race(check -> done | failed(reason), setTimeout(limit) -> timeout); clear the timer when settled
    // on timeout: log once "first tool-folder check timed out after 60 s: sessions start with toolchains off";
    //             offReason = 'first tool-folder check timed out after 60 s'; when the check itself finishes later,
    //             offReason = null (later sessions follow today's rules)
    // on failure: log once "first tool-folder check failed: <reason>: ..."; offReason = `first tool-folder check failed: ${reason}`
  }
  /** Resolves when the first check has an outcome or the limit passed; at once afterwards. Never rejects. */
  wait(): Promise<FirstToolCheckOutcome>;
  /** Why toolchains are off because of the first check (null when it passed, or no longer applies). */
  reason(): string | null;
  /** A whole root reached a non-pending verdict after the gate settled: the first-check reason no longer applies. */
  noteVerdict(): void;
}
```

Keep `reason` short (`String(err)`, cut to about 200 characters, like the runner's other log lines). Use
`setTimeout(...).unref?.()` so the timer never keeps a process alive. The class has no knowledge of `TreePins`: the
check is injected, which makes the unit test fully deterministic with fake timers.

### `TreePins` (`box/tool-box.ts`): a check that reports its failure

`warm()` keeps its signature and behaviour for every current caller. Add:

```ts
private warmErrors = new Map<string, string>();
// in warm(): this.warmErrors.delete(root) when a warm starts; in its catch: this.warmErrors.set(root, String(err)) (still warn)

/** GWP-541: the verdict of `root` after a full asynchronous read. Throws when the read failed or reached no verdict. */
async checked(root: string): Promise<RootStatus> {
  await this.warm(root);
  const err = this.warmErrors.get(root);
  if (err) throw new Error(err);
  this.memo.delete(root);
  const s = this.status(root);
  if (s.state === 'pending') throw new Error(s.reason ?? 'the folder is still being checked');
  return s;
}
```

`checked()` never pins, never trusts anything and never changes a verdict: it reads the same `status()` every session
reads afterwards. `failed` (a link out, a mount, a device) is a verdict, not a check failure: the gate opens and the
refusal stays exactly as today.

### `Runner` (`runner.ts`)

- Field `private firstToolCheck: FirstToolCheck | null = null;`
- In `start()`, directly after `this.adoptTreePins()` (`:2404`), so the 60 s count from the start of the first check:

  ```ts
  const g = this.guard();
  this.firstToolCheck = new FirstToolCheck(async () => {
    if (this.adopting) await this.adopting;        // first start of a version: its warm + pin is the first check
    for (const r of g.whole) await this.treePins.checked(r);  // the tool folder and its pinned DevOps subroots
  }, { log: (m) => this.log.warn(m) });
  ```

  Not in the refused-start branch (no sessions start there). One instance per process; nothing is persisted, so every
  restart checks again (no trusted result across restarts).
- Supervisor deps (`:1478`) and chat deps (`~:1660-1707`): `firstToolCheck: () => this.firstToolCheck?.wait()` (returns
  `undefined` when there is no gate, for example a runner that never ran `start()`).
- `toolsOffNote()` (`:3079`): only the pending branch changes. Keep the order: an environment preparation in flight
  first (unchanged), then

  ```ts
  : this.adopting || g.whole.some((r) => this.treePins.status(r).state === 'pending')
    ? (this.firstToolCheck?.reason() ?? 'the Guildwise tool folder is still being checked after a start or an install')
    : "a tool folder changed outside Guildwise's own installs (the owner is asked on this computer)";
  ```

  So the session note stays the same one line, `Not available right now: <names> (<why>).`, with the timeout or failure
  text as the `why`. The changed/refused branch and its text are untouched (requirement 5).
- `noteTreeStatus()` (`:3013`): when `st.state !== 'pending'` call `this.firstToolCheck?.noteVerdict()` first (only
  for the tool-folder root, `this.opts.toolchainsRoot ?? toolchainsRoot()`, so a ready subroot does not clear the
  reason of a pending tool folder). After that, later pending states (an install, `aom toolchain add`) show today's
  text again.

### `ShiftSupervisor` (`shifts/supervisor.ts`)

- `SupervisorDeps`: `firstToolCheck?: () => Promise<unknown> | undefined;` with a doc comment (GWP-541).
- `run()`: one line right before `const tc = this.deps.toolchains?.resolve();` (`:2825`):
  `await this.deps.firstToolCheck?.();`. Everything before it (worktree, sandbox, prompt texts) already ran in
  parallel with the check, so the hold costs only the remaining check time. The shift is already in `active` (slot
  kept), the resume order is the order in which shifts reached this line, and no shift is rejected, re-queued or failed
  by the wait.
- Nothing else in the supervisor changes: the toolchain note, PATH and `PLAYWRIGHT_BROWSERS_PATH` all come from that one
  `tc`, so a passed gate gives exactly the warm-runner result (requirement 3).

### `ChatManager` (`chat/chat.ts`)

- `ChatDeps`: the same optional `firstToolCheck`.
- `await this.deps.firstToolCheck?.();` right before the `resolve()` in `runSessionTurn()` (`:1374`) and in `run()`
  (`:1579`). After the first check this is an already-resolved promise (one microtask), so later chat turns are not
  slowed. The "review S3: resolves once per turn" rule stays true.

### What does not change

- `TreePins.status/ok/pathOk/pin/pinAsync`, `tree-hash.ts`, `ToolchainRegistry.resolve()`, the trust steps, the pin
  file, the refusal codes and notes.
- Run environments, release jobs, the DevOps install gate (`toolGate()`): they are not agent sessions and keep today's
  behaviour.
- No server, web, desktop or shared-protocol change.

## Risks and traps

- **Do not await in `start()`.** That would hold the heartbeat and the connection (option A).
- **`warm()` swallows errors.** Use the new `warmErrors` map; do not change `warm()`'s return type, `pinAsync` and the
  adoption rely on it resolving.
- **Tests that build a tool folder right before the start** (`tool-pin-lib-runner.test.ts`): `warmTree` waits
  `racyMs` (2 s) for young files, so those tests' first shift or chat now waits about 2 s. That is expected; keep their
  timeouts. Harness runners use `<dataDir>/test-toolchains`, which is normally absent, so most harness tests see
  `absent` at once and do not wait.
- **A stop during the hold** is handled as today ("stop arrived while preparing", `supervisor.ts:3268`): the session
  starts after the gate and is stopped at once. Racing the wait against the stop is not needed for this card.
- **Never turn the gate into trust.** The gate only awaits; the session still reads `resolve()`. A timeout or failure
  leaves the folder pending/failed, which drops the entries (off), never adds them.
- **GWP-553** (pnpm upgrade, `toolchain/ensure.ts`) changes the tool folder pin; no code overlap with this design.

## Acceptance criteria -> design -> test

| Acceptance criterion | Design | Test (builder) |
|---|---|---|
| Slow first check, unchanged folder: the resumed session starts after the check and has the toolchain PATH entries and `PLAYWRIGHT_BROWSERS_PATH` | `FirstToolCheck` in `start()`, awaited in `ShiftSupervisor.run()` before `resolve()` | Harness test in a new `apps/runner/test/first-tool-check-runner.test.ts` (Linux, like `tool-pin-lib-runner.test.ts`): a pinned tool folder with a `bin` entry and a `ms-playwright` cache, `TreePins.prototype.warm` patched to wait for a deferred the test releases (about 5 s, or released by hand), a persisted tester shift in `active-shifts`; assert the mock session did not start before the release and its env has the bin folder on PATH and `PLAYWRIGHT_BROWSERS_PATH` |
| Changed folder: refused, sessions off, same note and code | Gate only awaits; `toolsOffNote` changed branch untouched | Same file: change a pinned bin before the start; the session env lacks the folder, the note is today's "changed outside Guildwise's own installs" text and the trust step code equals `fullHash` (as in the existing test at `tool-pin-lib-runner.test.ts:103`) |
| Blocked check: no session held over 60 s; sessions start off with the timeout note | `FIRST_TOOL_CHECK_LIMIT_MS` race; `reason()` in `toolsOffNote` | Unit `apps/runner/test/first-tool-check.test.ts` with fake timers: a never-resolving check; `wait()` pending at 59 999 ms, resolved `timeout` at 60 000 ms, one log line, `reason()` is the timeout text; when the check finishes late `reason()` is null. Supervisor-level test with an injected `firstToolCheck` and a toolchain registry whose `onDropped` returns the note: the instructions contain "first tool-folder check timed out after 60 s" |
| Failed check: sessions start at once, note names the failure | `failed` outcome; `TreePins.checked()` throws on a warm error or a pending verdict | Unit: a rejecting check resolves `failed` with the reason at once (no timer advance), one log line; `tool-pin-lib.test.ts`: `checked()` throws when `warmTree` fails (for example a cache whose `save` throws) |
| At least 8 sessions share one check, run once, same result | One instance, one promise, created once in `start()` | Unit: 8 `wait()` calls, the injected check called once, all get the same object. Runner level: 8 persisted shifts, `TreePins.prototype.checked` (or `warm` for the tool folder) counted once from the gate |
| Later re-checks do not hold sessions | The promise is settled; later `wait()` resolves at once | Unit: after `done`, `wait()` resolves without advancing timers. Runner level: after start, make the folder pending (clear the cache / simulate an install) and start a chat: it starts at once with today's "still being checked" note |
| Existing tool-box, tree-hash and supervisor suites pass | No behaviour change outside the hold | Run `tool-pin-lib.test.ts`, `tool-pin-lib-runner.test.ts`, `gate-fixes-3-units.test.ts`, the tree-hash tests, `supervisor.test.ts`, `supervisor-start-notes.test.ts`, the chat tests |

Requirement 7 (no pin or no folder: no 60 s wait) is covered by `checked()` returning `absent`/`unpinned` at once;
add a unit or runner-level case with an absent tool folder that asserts the gate settles `done` with no timer advance.

## Recommendation

Build option C: a `FirstToolCheck` (new `box/first-tool-check.ts`) created once in `Runner.start()` after
`adoptTreePins()`, awaited right before the three session `resolve()` calls (supervisor `run()`, chat `run()` and
`runSessionTurn()`), with `TreePins.checked()` as the check and the timeout/failure text fed through the existing
pending branch of `toolsOffNote()`. Expected size: about 150-250 changed lines including tests.
