# Runner: the restart-after-reply timer outlives the runner, and an unreadable outbox folder ends the process

## Question

Core CI on `development` ("Runner tests", run 51920905815) passed all tests but reported one unhandled error:
`ENOENT: no such file or directory, scandir ".../outbox"` from `Outbox.fileFor` <- `Outbox.has` <- the
`replyAcked` closure in `Runner` <- the poll timer of `RestartAfterReply`, while
`apps/runner/test/aom-ceo-front-door.test.ts` ran. Why, and how do we fix it without changing the restart
protocol, the outbox format or the acknowledgement semantics?

## Findings

### How the error happens

1. The front-door test "`job start` opens the guard hook locally; `runner restart` schedules the restart after the
   reply is acknowledged" makes an owner turn call `runner.restart`. `ChatManager.runnerRestart`
   (`apps/runner/src/chat/chat.ts:771`) calls `RestartAfterReply.request`, and when the turn ends
   (`chat.ts:456`) it calls `turnFinished(chatId, terminalFrameId)`. That arms the poll.
2. The poll (`apps/runner/src/restart-after-reply.ts:47-67`) re-arms itself every `pollMs` (1 s) with
   `setTimeout(...).unref()` until the reply is acked and the runner is idle, or 10 minutes pass. The timer handle is
   discarded, and there is no `stop()`.
3. `afterEach` calls `h.stop()` -> `Runner.stop()` (`apps/runner/src/runner.ts:2888`). Nothing there ends the poll.
   The timer is unref'd, but the Vitest worker stays alive for the other files, so the poll keeps firing.
4. `cleanupTmp()` removes the data folder in `afterAll`. The next tick calls
   `replyAcked` -> `this.outbox.has(frame)` (`runner.ts:1762`) -> `fileFor` -> `readdirSync(dir)`, which throws ENOENT.
   The throw is inside a timer callback: Vitest records it as an unhandled error, and in production it would be an
   uncaught exception that ends the runner process.

The test result depends on timing (whether the harness's idle state and the server ack allow the restart to fire
before the stop), which is why it shows up only now and then.

### Current code

- `RestartAfterReply`: the state is `pending`, `armed` and `done`. `armed` and `done` are never reset, so one instance
  waits at most once. No try/catch in `tick`: a throw from `replyAcked`, `isIdle`, `restart` or `log` escapes.
- `Outbox.fileFor` (`apps/runner/src/connection/outbox.ts:34`) is an unguarded `readdirSync`. `add` returns false on
  any write error, and `list` checks `existsSync` first. `ack` and `has` go through `fileFor`. `discard` calls `ack`.
- Callers of `has`/`ack` in `apps/runner/src`:
  - `runner.ts:1762` `replyAcked: (frame) => !frame || !this.outbox.has(frame)`: the only caller of `has`.
  - `connection/client.ts:322` `this.opts.outbox.ack(msg.ackOf)` in the WebSocket `onFrame` handler. A throw there is
    also an uncaught exception, so the `ack` fix protects this path too.
  - `runner.ts:960` `outbox.discard(...)` -> `ack`.
- `ChatManager` only holds a reference (`chat.ts:153`, `restart?: RestartAfterReply`), built and passed in by
  `Runner` (`runner.ts:1761-1770`). `Runner` is the only owner, and `Runner.stop()` is the only shutdown that needs
  to stop it. `host.ts` just forwards `requestRestart`, so it needs no change.
- `RunnerOptions.restartTiming` (`runner.ts:809`) already exposes `pollMs | maxWaitMs | later | now` as a test seam,
  so a Runner-level test can drive the poll by hand.

### The design point: an unreadable folder must not count as acknowledged

`replyAcked` is `!has(frame)`. If `has()` simply returned `false` on every read error, an unreadable folder (EACCES,
EIO, ENOTDIR, ...) would look like "the server acknowledged the reply", and the runner would restart while the reply
might still be waiting to go out. The card forbids this. Only ENOENT (no folder) may mean "nothing there".

## Options

| | Option | Verdict |
|---|---|---|
| A | `has()` returns false on any error | Rejected: counts an unreadable folder as acknowledged. |
| B | `has()` keeps throwing on non-ENOENT errors, and the poll catches them | Works, but `ack()` still throws in the WebSocket handler, and the poll uses exceptions for control flow. |
| C | **A tri-state `Outbox.lookup(id)`: `'queued' \| 'gone' \| 'unreadable'`.** `has()` and `ack()` are built on it and never throw. `replyAcked` may return `'unknown'`, and `RestartAfterReply` treats that as "not acked" and warns once per wait | **Chosen.** Explicit, no throw on any path, and the format, the protocol and the existing tests stay as they are. |

## Recommendation and design

### 1. `apps/runner/src/connection/outbox.ts`

Replace `fileFor` with a lookup that tells the three cases apart, and build `has`/`ack` on it:

```ts
/** Where entry `id` stands: its file is there, it is gone (also: no folder at all), or the folder cannot be read. */
export type OutboxLookup = 'queued' | 'gone' | 'unreadable';

private find(id: string): { file: string } | 'gone' | 'unreadable' {
  let names: string[];
  try {
    names = readdirSync(this.dir);
  } catch (err) {
    // only an absent folder means "nothing there"; any other error (EACCES, ENOTDIR, EIO) proves nothing
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unreadable';
  }
  const file = names.find((f) => f.endsWith(`-${id}.json`));
  return file ? { file } : 'gone';
}

lookup(id: string): OutboxLookup {
  const f = this.find(id);
  return typeof f === 'string' ? f : 'queued';
}

/** Never throws: false when the entry is not there (or the folder is gone, or the file could not be removed). */
ack(id: string): boolean {
  const f = this.find(id);
  if (typeof f === 'string') return false;
  try {
    unlinkSync(join(this.dir, f.file));
    return true;
  } catch {
    return false; // already removed (ENOENT race) or not removable: the entry is resent, which is safe (same id)
  }
}

/**
 * True while the entry is, or may still be, queued. An unreadable folder answers true: it cannot prove the entry was
 * acknowledged. Use `lookup` to tell "queued" from "unreadable".
 */
has(id: string): boolean {
  return this.lookup(id) !== 'gone';
}
```

- Missing folder: `has()` returns false and `ack()` returns false. Neither throws, which matches `add`/`list`.
- Unreadable folder: `has()` returns true ("may still be queued") and `ack()` returns false. Neither throws.
- `discard` inherits the fix through `ack`. `list`/`count` are out of scope (they can still throw on a non-ENOENT
  `readdirSync`, but they are not on the failing path). Do not change them in this card.
- The constructor is unchanged (it creates the folder, and a failure there should stay loud at startup).

### 2. `apps/runner/src/restart-after-reply.ts`

- `RestartDeps.replyAcked` widens to `(frameId: string | undefined) => boolean | 'unknown'`. `'unknown'` means "could
  not check": it is treated as not acknowledged. The existing tests return booleans, so they still type-check.
- Add `private stopped = false` and `private timer: ReturnType<typeof setTimeout> | undefined`. The default `later`
  keeps the handle so that `stop()` can clear it:
  `deps.later ?? ((fn, ms) => { this.timer = setTimeout(fn, ms); this.timer.unref(); })`.
  The seam's signature does not change (the existing test's `later` returns a number, which is fine for `=> void`).
- `stop(): void`: set `stopped = true`, `clearTimeout(this.timer)`, `timer = undefined`. Idempotent.
- `request()` after stop: ignored (nothing is recorded). `turnFinished()` after stop: returns before arming.
- `tick`: the first line is `if (this.done || this.stopped) return;`, so a tick queued through the `later` seam (which
  `stop()` cannot cancel) still calls no dependency.
- Wrap the body of `tick` in try/catch:
  - `replyAcked` returns `'unknown'`: `acked = false`. On the first time in this wait, warn
    `'cannot read the outbox folder to check that the reply was acknowledged: waiting (at most 10 minutes)'`. Use one
    flag per wait (a local `let warnedUnreadable = false` next to `since` in `turnFinished`).
  - A throw from `replyAcked`/`isIdle`: catch it, warn once per wait (a second local flag),
    `restart-after-reply check failed: <message>`, treat it as "not ready", and fall through to the forced-limit check
    and the re-arm. So a dependency that keeps throwing still ends at the 10-minute limit with exactly one restart,
    and never escapes.
  - A throw from `restart()` (or `log`): `done` is already true before the call, so catch it, warn, and do not re-arm.
  - The re-arm `this.later(tick, pollMs)` happens only when `!this.stopped`.
  - Put the try/catch around the body, not just the dependency calls, so nothing in the callback can escape. Guard
    the catch's own `log?.warn` call with an inner try/catch too.
- The normal path does not change: the same order (acked && idle, or forced), the same messages, one restart.

Sketch:

```ts
turnFinished(chatId: string, frameId?: string): void {
  if (this.stopped || !this.pending || this.pending.by !== chatId || this.armed) return;
  this.armed = true;
  const since = this.now();
  const warned = { unreadable: false, failed: false };
  const tick = (): void => {
    if (this.done || this.stopped) return;
    try {
      let ready = false;
      try {
        const acked = this.deps.replyAcked(frameId);
        if (acked === 'unknown' && !warned.unreadable) {
          warned.unreadable = true;
          this.deps.log?.warn('cannot read the outbox folder ...: waiting (at most 10 minutes)');
        }
        ready = acked === true && this.deps.isIdle();
      } catch (err) {
        if (!warned.failed) { warned.failed = true; this.deps.log?.warn(`restart-after-reply check failed: ${msg(err)}`); }
      }
      const forced = this.now() - since >= (this.deps.maxWaitMs ?? 600_000);
      if (ready || forced) {
        if (!ready) this.deps.log?.warn('waited 10 minutes ... restarting anyway (the outbox is durable)');
        this.done = true;
        this.deps.log?.info(`restarting as asked by ...`);
        this.deps.restart();
        return;
      }
    } catch (err) {
      try { this.deps.log?.warn(`restart-after-reply: ${msg(err)}`); } catch { /* never escape the timer */ }
      if (this.done) return;
    }
    if (!this.stopped) this.later(tick, this.deps.pollMs ?? 1000);
  };
  this.later(tick, 0);
}
```

Keep the existing order: `isIdle` is called only after `replyAcked`. Today `isIdle` is always called. Calling it only
when the reply was acked is equivalent for the result, but if the builder prefers to keep both calls, that is fine
too. The forced message must still appear only when the restart is forced.

### 3. `apps/runner/src/runner.ts`

- `replyAcked` becomes:
  ```ts
  replyAcked: (frame) => {
    if (!frame) return true;
    const s = this.outbox.lookup(frame);
    return s === 'unreadable' ? 'unknown' : s === 'gone';
  },
  ```
- `Runner.stop()`: make `this.restartAfterReply.stop();` the first statement, before `for (const t of this.timers)`.
  That also covers the `refusedReason` early return. A `turnFinished` that `chat.cancelAll` triggers later in stop is
  then a no-op.

### 4. No change

`chat.ts` (reference only, not an owner), `host.ts`, `client.ts` (it benefits from `ack` not throwing), `apps/server`,
`packages/shared`. No new dependencies and no docs.

## Risks

- **Widening the `replyAcked` return type**: the only implementers are the Runner closure and the test stubs (which
  return booleans), so it is safe. Check with `pnpm -C apps/runner typecheck`.
- **`has()` returning true on an unreadable folder**: deliberate, because the only caller reads `!has` as "acked". The
  doc comment says so.
- **`ack()` swallowing an `unlinkSync` error**: the entry stays and is resent with the same id, and the server dedupes
  by id. Before this change the same error crashed the process from the WebSocket handler.
- **Unreadable-folder tests**: `chmod 000` does not fail for root, and CI or sandboxes may run as root. Use ENOTDIR
  instead: create the `Outbox`, `rmSync` its folder, and `writeFileSync` a plain file at the same path. `readdirSync`
  then throws ENOTDIR, which is not ENOENT and so counts as unreadable, whoever runs the test.

## Acceptance criteria -> design -> test

| AC | Design | Test (new, in the file named) |
|---|---|---|
| `stop()` exists; no poll or restart after it, also with a poll already scheduled | §2 `stop()`, `stopped` checks in `request`/`turnFinished`/`tick`, `clearTimeout` | `restart-after-reply.test.ts`: request, turnFinished, stop, advance 15 min: `restarts === 0`, and a counting `replyAcked` is not called after stop. Also: stop, then request + turnFinished: nothing is scheduled (the timers array stays empty). Also: with the real default `later` and `vi.useFakeTimers()`, `stop()` clears the pending timer (`vi.getTimerCount() === 0`). |
| `Runner.stop()` calls it first; a restart requested before stop never runs after | §3 | New Runner-level test (e.g. `apps/runner/test/restart-after-reply-runner.test.ts`): `startHarness({}, { requestRestart: spy, restartTiming: { later: queue, now, pollMs: 1000 } })`, then `runner.restartAfterReply.request('c1')` and `turnFinished('c1', 'f1')` (the tick is queued, not run). Then `await h.stop()`, `rmSync(h.dataDir, ...)`, and run every queued fn and advance past 10 min: spy not called, no throw. |
| `has`/`ack` on a missing folder: false / no-op, no throw | §1 | `outbox.test.ts`: rm the folder; `has('x') === false`, `ack('x') === false`, `lookup('x') === 'gone'`, and `discard(() => true) === 0`. |
| Unreadable folder: no throw, not acked, wait runs to the 10-min limit, one warning | §1 + §2 + §3 | `outbox.test.ts`: folder replaced by a file (ENOTDIR): `has` is true, `ack` is false, `lookup` is `'unreadable'`, no throw. `restart-after-reply.test.ts`: `replyAcked: () => 'unknown'` with a recording log: after 9 min no restart and exactly 1 "cannot read the outbox" warning across ~540 polls; after 11 min, 1 restart. |
| An error in the poll never escapes | §2 try/catch | `restart-after-reply.test.ts`: `replyAcked` throws (and separately `isIdle` throws, and `restart` throws): `advance(...)` does not throw, one warning is logged, and the forced restart still happens once at the limit (when `restart` throws, it is called exactly once). With the real timer (`vi.useFakeTimers()` and `vi.advanceTimersByTime`) the throw does not surface either. |
| The normal path is unchanged; existing tests stay as they are | §2 keeps the order and messages | The existing `restart-after-reply.test.ts` and `outbox.test.ts` stay unedited and pass. |
| Front-door test passes 20 times in a row | Root cause removed by §3 `stop()` + §1 | QA: `for i in $(seq 20); do pnpm -C apps/runner exec vitest run test/aom-ceo-front-door.test.ts \|\| break; done`, and check that no "Unhandled Errors" block appears. |
| Type check, lint, runner suite | | `pnpm -C apps/runner typecheck`, the repo's biome lint, and `pnpm -C apps/runner test`. |

Do not touch `aom-ceo-front-door.test.ts`, the Vitest config (no `dangerouslyIgnoreUnhandledErrors`) or the existing
tests.
