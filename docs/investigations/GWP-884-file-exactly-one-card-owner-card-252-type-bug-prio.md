# GWP-884: the same handoff refusal posted twice, and a timing-dependent server test

Core CI on `development` 1f15001e8 (run 52497133828) is red with two tests. This note gives the cause of each and the
design of the fix.

## R1: a handoff refusal is posted on the card twice

### Question

`apps/runner/test/handoff-checks.test.ts`, case "refuses a handoff whose changed file fails a confirmed check", expects
one refusal comment on the card and gets two.

### Findings

- `ShiftSupervisor.postRefusal` (`apps/runner/src/shifts/supervisor.ts:8331`) hashes the refusal text it is given and
  posts the card comment only when the hash differs from `s.lastRefusalHash`. The caller (`supervisor.ts:8257`) passes
  `r.refusal`, the full text the agent gets back.
- `refusalText` (`apps/runner/src/checks/run.ts:679`) adds a paragraph when a blocking row came from the shift's check
  cache (`run.ts:758-761`): `"<name>" refused with a result from an earlier run at this commit (cached in this shift). ...`
  `runHandoffChecks` fills the `cachedNames` argument from `cachedOf` (`run.ts:1494`).
- A cache hit (`run.ts:1059-1061`) returns the stored evidence and the stored log path unchanged, so a cached refusal
  of the same commit differs from the fresh one **only** by that paragraph. Its hash is different, so it is posted again.
- In the test, the second `post()` at the same commit is that cache hit: comment 1 (fresh), comment 2 (cached).
- `r.refusal` is read nowhere else in `src` (only the supervisor); `RunChecksResult` is also built by hand in
  `apps/runner/test/repair-check-runner.test.ts:24`, so any new field must be optional.
- I could not run the harness test in the design sandbox: the check launcher needs bubblewrap, which the sandbox does not
  have (the check ends as `error`, "the service sandbox (bubblewrap) is not available"). On CI it runs.

### Options

1. **Strip the paragraph in the supervisor by string matching** before hashing. Fragile: it couples the supervisor to the
   wording in `run.ts`, and a wording change silently brings the double post back.
2. **A marker in the text** to split on. Changes the text the agent sees; the card forbids wording changes.
3. **A separate dedupe key on the result (recommended).** `runHandoffChecks` already knows which rows were cached; it
   also returns the refusal text built without the cached names. `refusalText` is pure and cheap, so it is simply called
   a second time with `cachedNames = []` when there were cached rows. The supervisor hashes that key; the agent still
   gets `r.refusal`.

### Design (option 3)

`apps/runner/src/checks/run.ts`

```ts
export interface RunChecksResult {
  ...
  /** The text that refuses the handoff (empty when nothing blocks). */
  refusal: string;
  /**
   * The refusal without the note that a result came from the shift's cache: the same refusal reads the same whether its
   * results are fresh or cached, so the card gets it once. Absent: use `refusal`.
   */
  refusalKey?: string;
  ...
}
```

In `runHandoffChecks`, where `refusal` is built (`run.ts:1487`): lift the row list and the cached names into locals, then

```ts
const refusal = blocking.length ? refusalText(rowsOfBlocking, i.scope, guardText, cachedNames) : '';
const refusalKey = cachedNames.length ? refusalText(rowsOfBlocking, i.scope, guardText) : refusal;
...
return { evidence, blocking, refusal, refusalKey, summary, couldNotRun, guards, ... };
```

The key of a cached refusal is then byte-for-byte the text of the fresh refusal at that commit (same rows, same logs, no
paragraph, so also the same `REFUSAL_MAX` cut).

`apps/runner/src/shifts/supervisor.ts:8257`

```ts
this.postRefusal(s, r.refusalKey ?? r.refusal, r.evidence, headSha);
return { refused: r.refusal }; // unchanged: the agent keeps the paragraph
```

`postRefusal` itself is unchanged (it only uses its text argument for the hash; the posted note is built from the
evidence). Optionally rename its parameter to `dedupeText` for clarity; nothing else.

Do not touch the wording of `refusalText`, the misplaced doc comment above `checkLoad`, or any other refusal path.

### Tests

- `apps/runner/test/handoff-checks.test.ts` case at line 79: keep every assertion (one comment at line 105). Add
  `expect(again?.json.error).toContain('refused with a result from an earlier run at this commit');` and
  `expect(first?.json.error).not.toContain('refused with a result from an earlier run at this commit');`.
- New case next to it: a really different refusal is posted again. For example: commit `a.txt` with `BAD-FORMAT`, post
  (refused, comment 1); commit `b.txt` with `BAD-FORMAT` as well (new head, the findings now name two files), post
  (refused, comment 2); fix both, post (accepted). Expect `comments()` length 2 and one outcome.
- `apps/runner/test/handoff-check-cache.test.ts`, case "a cached refusal says so ..." (line 128; runs without
  bubblewrap, it uses its own launcher): add a run where the cached and the fresh result fail the same way and assert
  `second.refusalKey === first.refusal`, `second.refusal !== second.refusalKey`, `first.refusalKey === first.refusal`.
  (In the existing case the first run fails and the second is cached, so `second.refusalKey` should equal `first.refusal`
  there too; check that it does before relying on it.)
- Optional, also runnable without bubblewrap: a `ShiftSupervisor` unit test (built the same way as the `checksRerun`
  block in `handoff-check-cache.test.ts:156`, with a fake `transport.send`) calling the private `postRefusal` with text A,
  A, B: two sends.

The harness tests in `handoff-checks.test.ts` need bubblewrap. If the builder's shell refuses them for that reason, it is
the sandbox, not the change: ask DevOps (`aom devops`) to run that file, and say so in the handoff.

## R2: `test-env-limit-wait.test.ts` "recognised by the code alone (text: empty)"

### Question

Line 233 expected 7 `run.start` frames and got 6. Is the start after the ten-minute hold skipped (product) or late
(test)?

### Findings: a test race; the product always sends the retry

1. **The start is always created.** After `w.t.clock.advance(11 * 60_000)` the pass reaches `envFullFor`
   (`apps/server/src/commands/test-environments.ts:265`). `runnerFull` is false because `env_full_at` is older than
   `ENV_FULL_HOLD_MS` (10 min). `live` is 0 (the refused environment is `stopped`; `beforeEach` truncates
   `run_environments`). `ahead` is 0 (no other card waits; `freshKeepDevops` truncates `cards`, which cascades to
   `test_env_waits`). `caps.max` is 3 (the refusal's upsert keeps `limit: 3`). So `full` is false and the start row is
   written in the pass's transaction. No path keeps the hold past ten minutes; hypotheses (b) and (c) of the planning note
   do not hold.
2. **The frame is sent after the pass returns.** `testDeployPass` and `provisionPass` end with
   `if (wss.size) deliver(ctx, [...wss])` (`test-environments.ts:945` and `:735`). `deliver`
   (`apps/server/src/commands/workstation-setup.ts:270`) is fire and forget:
   `void Promise.resolve(gateway.deliverPending(id))`. `deliverPending` (`apps/server/src/runner-gateway/handlers.ts:1863`)
   then queries `runner_commands` (`claimPendingCommands`) and sends the frame. It has no in-flight guard that could drop
   a send, so the frame always goes out, just later.
3. **The barrier does not cover it.** The test's `pass()` (`test-env-limit-wait.test.ts:67`) awaits
   `dispatcher().run()` and then `r.barrier()`. The barrier (`apps/server/test/helpers/fake-runner.ts:250`) sends an
   `rpc.request` and waits for its answer: it proves the server handled the frames the runner sent, nothing about frames
   the server sends on its own. The rpc handler (`ledger.search`, a DB query) and `deliverPending` (another DB query)
   race; under load the rpc answer can arrive first and `startFrames()` is read one frame short.
4. **The rest of the file already waits.** Every other place that expects a start after a pass uses
   `r.waitFor('command', ...)` (lines 95-98, 150, 158, 259, 307). Line 233 is the only one that counts frames straight
   after `pass()`. That fits "the other cases of the same test passed": it fails only when the delivery loses the race.
5. **The hold check at line 229 is not affected.** It asserts that nothing is sent; no start row is created there
   (`runnerFull` is true), so no late frame can arrive from that pass.

I could not run the server suite in the design sandbox (it needs the test Postgres; `DATABASE_URL` is not set), so the
loop and load runs are left to the builder; the code path above is the evidence for the cause.

### Design: fix the test, no product change

`apps/server/test/test-env-limit-wait.test.ts`, lines 230-233:

```ts
// the safety net: tried again after ten minutes
w.t.clock.advance(11 * 60_000);
await pass();
// the start is written by the pass and sent after it (deliver is not awaited): wait for that frame
const retry = await envOf(card.id);
expect(retry).toMatchObject({ purpose: 'test', state: 'requested' });
expect(retry.id).not.toBe(env.id);
await r.waitFor('command', (f) => f.command === 'run.start' && f.payload.envId === retry.id);
expect(startFrames().length).toBe(before + 1);
```

`r.waitFor` resolves the moment the frame is there (already received or later) and fails after its bound (at least
30 s): a condition with a time limit, no fixed sleep. The `before + 1` expectation stays exactly as strict. `envOf`
orders by `created_at DESC`, and the new row is created at the advanced clock, so it is the retry.

Do not change `deliver`, the hold, the barrier helper, or any timeout.

## Acceptance criteria mapping

| Criterion | Where |
| --- | --- |
| One refusal comment, assertion unchanged | `refusalKey` hashed in `postRefusal`; `handoff-checks.test.ts:105` unchanged |
| Agent's second answer holds the cached paragraph | new `toContain` on `again?.json.error`; `refused: r.refusal` unchanged |
| A genuinely different refusal is posted again | new harness case (two comments); optional `postRefusal` unit test |
| Handoff names the R2 cause with evidence | R2 findings 1-5 above (test race; product always sends) |
| R2 case passes, condition wait, no fixed sleep | `r.waitFor` on the retry's `run.start` |
| Product fix if the product skips the retry | not needed: the retry row is always written and always delivered |
| 5+ runs each, R2 under load | builder: loop the two files (R2 needs the test DB; ask DevOps if absent) |
| Runner and server suites green, nothing else changes | two source lines in the runner plus one optional field; tests only otherwise |

## Risks

- `GWP-881` also works in `apps/runner`; the change in `supervisor.ts` is one line, so a conflict is unlikely and
  trivial.
- If a future change makes a cache hit return a different log path or summary, the key would differ again; the
  `handoff-check-cache.test.ts` equality assertion guards that.
