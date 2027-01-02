# GWP-690 Merge check: a card must not land while one of its suites could not run

## Question

`judgeBatch` (`apps/server/src/commands/merge-check-verdict.ts`) returns `red` (or `unknown_base`) as soon as a
suite has a failure of the cards' own, before it looks at suites that could not run. For a batch of one card where
suite A fails and suite B could not run, `laneStep` sends the card to a confirm run. The confirm job holds only A's
failing files. When they pass, the card lands as "flaky", although B never ran. Which fix closes this: (a) judge the
whole job as "did not run" and requeue it, or (b) run B in full inside the confirm job?

## Findings (code read on base 2bf3e0165)

1. `judgeBatch` (merge-check-verdict.ts:156-191). Order of checks today: conflict, limit (job timed out, `reasonKind:
   'limit'`, or any suite `timed_out`), job not done / no suites -> `not_run`, then the per-suite loop, then
   **line 188** `cardFailing.length > 0 -> red | unknown_base`, and only then **line 189** `could_not_run -> not_run`.
   The JSDoc says "A suite that could not run is never green", but the red path skips that rule.
2. `laneStep` (same file, 261-292): `red` + one entry + not a confirm -> `{ kind: 'confirm', failing: cardFailing }`.
   On the confirm run, `green` -> `land` with `flaky = firstFailing`.
3. `onBatchResult` (merge-check-queue.ts:843-865) builds the confirm job from `failingTests(step.failing, ...)` only,
   so only suite A (and only its failing files) is in `job.tests`. The runner (`apps/runner/src/merge-check/job.ts`)
   reports one suite result per `job.tests` entry, so the confirm result has no B at all: nothing can say "B did not
   run" there. The confirm then judges green and `dispatchLanding` runs. **This is the bug.**
4. The same hole is reached from a bigger batch: `red` with more than one entry -> `split` (the cut ignores B). Each
   smaller batch whose run again has A failing and B not running is red again, until a batch of one goes to confirm
   and lands as in (3). A batch where A passes and B could not run is already `not_run`, so only the red path leaks.
5. `unknown_base` has the same order problem: A fails, B could not run, base tree unknown -> a baseline job is sent for
   A's files, then the batch is tested again. This does not land anything by itself (the retest is a full job), but it
   spends a baseline job on a run that cannot be judged anyway.
6. The `not_run` path is complete and bounded: `laneStep` -> `requeue` with `pause = attempts + 1 >=
   MERGE_CHECK_NOT_RUN_MAX` (3); `onBatchResult` requeue case (897-925) writes `MergeCheckEntryRequeued` with
   `attempts + 1` for every open entry, keeps each entry's `batch_cap` and its queue place, and on `pause` appends
   `MergeCheckLanePaused` + `pausedDeskItem`. Attempts are kept across requeues (projection `merge-check.ts:129`).
7. A confirm job is only ever built in the `confirm` case of `onBatchResult`; `nextLaneJob` never builds one. So if a
   first run with a `could_not_run` suite can never be `red`, no confirm can follow such a run.
8. The stored batch verdict (`merge_check_batches.verdict`, from `MergeCheckBatchFinished`) is written only; nothing in
   the server or web reads it to decide anything. Shared `mergeCheckVerdict` (packages/shared) says `failed` when any
   suite failed; `judgeBatch` builds on it and does not need it changed.
9. The requeue note is `the merge check did not run: ${result.reason ?? 'no reason given'}`. For a job that is `done`
   with one suite `could_not_run`, `result.reason` is normally null, so the note and the pause Desk item would say
   "no reason given" while the suite's own `reason` says why (missing tool, checkout of the suite, etc.).

## Options

| | (a) whole job counts as "did not run" | (b) confirm runs B in full as well |
|---|---|---|
| Change | `judgeBatch`: check `could_not_run` before the red/unknown_base return (one line moved) | `laneStep`/`onBatchResult`: carry the not-run suites into the confirm step, add `{ suite: B }` (no `files`) to the confirm `tests`; confirm verdict must also require B present and passed |
| Protocol | none | none strictly (a `tests` entry without `files` already means the whole suite), but the confirm job grows to a full suite run and the confirm verdict needs new state (which suites must be present) |
| Limit | reuses the existing `not_run` requeue, attempts, pause and Desk item exactly | a confirm whose B again cannot run must also count attempts; new path to keep bounded |
| Bigger batches | no split on a part run; the batch waits whole, then judges normally | split still happens on a part run, every split batch repeats B's failure; only the batch of one gets the full-B confirm |
| Real A failure | found on the next run where B runs (red -> confirm -> fail as today) | found on the confirm |
| Cost | one extra full job when B could not run (it had to run anyway) | a confirm that is as long as suite B; more code and tests |
| Risk | very low; behaviour for batches where all suites ran is untouched | medium; touches confirm, flaky reporting and `failingTests` |

## Recommendation: option (a)

A suite that could not run means the job cannot judge the batch: we do not know whether B passes, and B's failure
(when it runs) might be the very reason a card is bad. So the job as a whole "did not run". This reuses the existing,
already-bounded path (`MERGE_CHECK_NOT_RUN_MAX`, lane pause, Desk item), changes no payload or event type, and keeps
every verdict of a job where all suites ran exactly as today. A real failure of A is not lost: the next job runs every
suite again (the entry is requeued, not discarded) and, once B runs, A's failure gives `red` -> confirm -> `fail`
(batch of one) or `split` (bigger batch) as today. If B never runs, the lane pauses after 3 jobs with a Desk item and
nothing lands, which is the "nothing lands untested" rule.

Option (b) is rejected: more code on the confirm path, a confirm as long as the full suite, and the split of a bigger
batch would still run on part results.

## Design

### 1. `apps/server/src/commands/merge-check-verdict.ts`

`judgeBatch`: keep the per-suite loop as is (so the lists stay filled for the record and the note), and move the
`could_not_run` check above the red return:

```ts
  // a suite that could not run: the job cannot judge the batch, whatever else failed (a part run never blames,
  // confirms, splits or lands a card); the cards are tested again in full
  if (result.suites.some((s) => s.outcome === 'could_not_run')) return { ...out, verdict: 'not_run' };
  if (out.cardFailing.length > 0) return { ...out, verdict: baseFailing === null ? 'unknown_base' : 'red' };
  return { ...out, verdict: 'green' };
```

- Keep `limit` before it (a `timed_out` suite stays `limit`, as today).
- Update the JSDoc of `judgeBatch` ("A suite that could not run is never green" -> "... makes the whole job not run:
  never green, red or a baseline") and of `JudgedBatch.cardFailing` (on `not_run` the lists only show what failed in
  the suites that ran; nothing acts on them).
- Add a small helper for the note (finding 9), next to `judgeBatch`:

```ts
/** Why a job did not run, for the card note and the Desk item: the job's reason, else the suites that could not run. */
export function notRunReason(result: MergeCheckResult): string {
  if (result.reason) return result.reason;
  const parts = result.suites
    .filter((s) => s.outcome === 'could_not_run')
    .map((s) => `suite ${s.name} could not run${s.reason ? `: ${s.reason}` : ''}`);
  return parts.length > 0 ? parts.join('; ') : 'no reason given';
}
```

`laneStep` and `BatchContext` need no change.

### 2. `apps/server/src/commands/merge-check-queue.ts`

Only the note text: in the `requeue` case of `onBatchResult` (line ~901) use
`` `the merge check did not run: ${notRunReason(result)}` ``, and the same in the baseline "did not run N times" note
(line ~770). No other change: the requeue, attempts, pause, `MergeCheckLanePaused` and `pausedDeskItem` path is
reused as it is. Event types and payload shapes stay the same; only the `verdict` value in `MergeCheckBatchFinished`
for such a job becomes `not_run` (nothing reads it, finding 8).

Baseline jobs (`kind === 'base'`): a baseline job with A failing and B not running now judges `not_run` instead of
`red`. `baseFailingOf` already gave `null` for it (nothing learned), and the armed-lane counting at lines 756-783 now
counts it like any other baseline job that did not run. That is the intended rule ("a suite that could not run is
never a result"), so no extra code.

### 3. Not changed

- `packages/shared/src/runs/merge-check.ts` (`mergeCheckVerdict`): unchanged; its other callers keep their results.
- Runner and the `mergecheck.run` payload: unchanged.
- `failingTests`, `dispatchBatch`, `nextLaneJob`, `suitesOf`: unchanged.

### Residual risk (accepted)

A confirm job sent by the old code (first run: A red, B not run) and answered after the deploy would still land when
A passes, because the entry only stores `firstFailing`. This needs a confirm in flight at the moment of the deploy
whose first run had a suite that could not run; it is one-off and rare. Guarding it would need a lookup of the
entry's previous batch; not worth it. Say so in the handoff.

## Tests

### Unit: `apps/server/test/merge-check-verdict.test.ts`

- **Changed expectation** `it('is red even when another suite could not run')` (line 244) contradicts the card: it
  becomes "did not run when another suite could not run, even with a failure of the cards" and expects
  `verdict: 'not_run'`, with `cardFailing` still listing `a.ts` (informational). Justify this in the handoff (AC5).
- judgeBatch: A fails + B `could_not_run` with `baseFailing === null` -> `not_run` (not `unknown_base`).
- judgeBatch: A fails + B `timed_out` -> still `limit` (order unchanged).
- laneStep with that judged result: batch of one -> `{ kind: 'requeue', reason: 'not_run', pause: false }` (no
  `confirm`); batch of three -> `requeue`, not `split`; `attempts: 2` -> `pause: true`.
- `notRunReason`: job reason wins; else names the suite(s) and their reason; else "no reason given".
- `simulate` (the lane driven by these decisions): add an option such as `cannotRun?: (job: number) => boolean` that
  adds `suite('web', { outcome: 'could_not_run' })` to that job's result (not on a confirm job: the confirm holds only
  the failing suite, as the real one does), and handle `case 'requeue'` (keep the entries, count `notRun` jobs; stop on
  `pause` and return `paused: true`). Cases:
  - AC1: `['A']`, job 1 server fails and web cannot run; later jobs all run and pass -> `landed: ['A']`, jobs = 2, and
    no confirm happened after job 1. Variant with the server test flaky (fails once): job 1 fails + web not run ->
    requeue; job 2 all run, server passes -> land (the flaky first failure is never confirmed on a part run).
  - AC3: job 1 server fails + web not run; job 2 all run, server fails -> confirm -> fails again -> `back: ['A']`.
  - AC2: `['A','B','C']` with C breaking the server test; job 1 web cannot run -> requeue all three (no split); then
    as today `[ABC]` red, split, ... -> `landed: ['A','B']`, `back: ['C']`.
  - AC4: web never runs -> `paused` after `MERGE_CHECK_NOT_RUN_MAX` jobs, nothing landed or sent back.

### DB-backed: `apps/server/test/merge-check-queue.test.ts`

Give the project a second confirmed unit suite `web` in these tests (same shape as `server`, `name: 'web'`), and let
the fake service answer one suite result per `job.tests` entry, with a switch for which suite could not run on which
job (for example `svc.cannotRun?: (n: number, purpose: string) => string[]` returning suite names). A
`could_not_run` suite result: `outcome: 'could_not_run', reason: 'tool missing', passed: 0, failed: 0, failing: []`.

- AC1 (one card): job 1 server fails (`x.test.ts`) and web could not run -> no `mergecheck.run` with only
  `x.test.ts` (no confirm job), no `mergecheck.land`; the entry is `queued` with `attempts = 1` and a note naming
  "suite web could not run". Job 2 runs both suites and passes -> `mergecheck.land`, card `done`.
- AC2 (three cards, `queueTogether`): job 1 of `[A,B,C]` with server failing and web not running -> all three
  requeued, `attempts = 1`, no land, no split caps; then with web running and C breaking the server test ->
  A and B land, C goes back (as test (d)).
- AC3: job 1 server fails + web not run; job 2 both run, server fails; confirm fails -> card in Build,
  `MergeCheckFailed` event for the card listing `x.test.ts`, evidence message with the log (as test (b)).
- AC4: web never runs while server fails -> after 3 jobs `merge_check_lanes.paused = true`, one open
  `desk_items` row with `subkind='merge_check_paused'` whose text names the suite, entry `queued` with
  `attempts = 3`, no `mergecheck.land` and no `finalize.execute`.

Run: `apps/server/test/merge-check-verdict.test.ts`, `apps/server/test/merge-check-queue.test.ts` (DB tests need their
own run id: `AOM_TEST_RUN_ID=gwp690$RANDOM npx vitest run <files>`, per the ledger), and the server typecheck.

## Acceptance criteria -> design

| AC | Covered by |
|---|---|
| Batch of one: A fails, B not run, no landing until B ran and passed | `judgeBatch` order change: the first run is `not_run`, so no confirm is sent; landing only after a full job with B (unit `simulate` AC1 + DB AC1) |
| Same with three cards | Same verdict for any batch size; requeue keeps places, no split on a part run (unit + DB AC2) |
| A fails again after B ran -> MergeCheckFailed with A's tests | Unchanged red -> confirm -> fail path once all suites ran (unit + DB AC3) |
| Repeated not_run counts against `MERGE_CHECK_NOT_RUN_MAX`, pause + Desk item | Reused requeue path, attempts + 1 per job, `pause` at 3 (unit + DB AC4) |
| Existing verdict/queue tests pass | All pass except the one expectation at verdict test line 244, which the card reverses (justify in handoff) |
| Handoff names the option | Option (a), reasons above |

## Group and overlap

GWP-664 (review) and GWP-594 (build) change `merge-check-queue.ts` in the same group. This card touches only the
requeue note line(s) there, so a merge conflict, if any, is small. No dependency is needed.
