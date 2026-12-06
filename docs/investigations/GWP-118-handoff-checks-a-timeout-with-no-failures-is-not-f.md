# GWP-118: a handoff check that runs out of time with no failures is "not finished, no failures"

## Question

Today a builder's handoff unit run that runs out of time (its own timeout or the handoff deadline) is a `timeout`, which
refuses the handoff exactly like a failing test. Suites after it are `error` "not run: the handoff deadline was reached",
which also refuses. The builder then runs into the same timeout again, and the owner has to waive it (GWP-79, GWP-83,
GWP-92 and more in the decision log: every one of them was "only slow passes, no failures").

How do we:

1. report "ran out of time, no failing test" as its own outcome, and suites that were never reached as "not run:
   deadline reached";
2. refuse the first such handoff on a card (with that wording), accept the second one and send the card on with a note;
3. keep the per-card count on the server, so it survives runner restarts and new builder shifts;
4. make the Test stage run those suites in full with each suite's own timeout, and name them in the tester's brief;

without ever letting a failing test through?

## Findings

### Runner (`apps/runner/src/checks/run.ts`)

- `noVerdict()` (line 253) turns `c.timedOut` into `{ status: 'timeout' }` **before** anything looks at the output, so
  `judgeUnit()` (line 296) never sees failures printed before the cut. A timed-out run with a failing test is reported
  the same way as one with only passes.
- `runGroup()` (line 529) marks a job that the budget did not reach as `fail('error', 'not run: the handoff deadline was
  reached' | 'not run: the N-minute budget was used up')`. It uses the same `error` status as a missing tool or a broken
  launch, so the server cannot tell them apart.
- `budgetCut` (line 606) replaces the summary with "timed out: the N-minute budget for these runs ran out".
- `failingTestFiles()` (`checks/units.ts:86`) only matches `FAIL <file>` lines. Jest prints those per file as it goes.
  **Vitest's default reporter in a non-TTY run prints `FAIL` lines only in the final "Failed Tests" summary**, which a
  run that is killed never reaches. During the run it prints `❯ test/x.test.ts (12 tests | 1 failed)` and `× <test name>`
  lines. So on its own, "no FAIL line" does not mean "no failure" in a cut-off vitest output. Classifying a timeout needs
  a wider failure detector (see the design). This is the main trap of the card.
- Results are cached per head and per job within a shift (`s.checkCache`; `error`/`timeout` are never cached). If the
  builder runs `aom handoff` again at the same head, the passed runs are not repeated, so the unfinished ones get the whole
  budget. That makes the first refusal useful: suites that were "not run" the first time often finish the second time.

### Runner (`apps/runner/src/shifts/supervisor.ts`)

- `handoffChecks()` (line 4747) refuses locally whenever `r.blocking.length > 0` and posts the refusal on the card with
  `postRefusal()` (line 4920, fire and forget, deduplicated by text per shift). The runner keeps no per-card memory, and
  it should not: a restart or a new shift would lose it.
- When the report is sent (line 5799) the runner waits for the server's verdict and passes a server refusal straight to
  the agent (`rejected(result.error)`); the shift goes on (`applyTerminalVerdict` sets `reportState = 'none'`). So the
  server can refuse a build handoff by itself, and the builder sees the text and can try again.
- A tester shift with `brief.regressionUnits` starts `startRegressionUnits()` (line 2061, 4943): the runner runs those
  unit suites **whole**, one after the other, each with its own `timeoutMin`, in the background, and reports each result
  itself (`test.suite`, `kind: 'unit'`, `measured: true`). `RegressionUnits.passProblem()` refuses `aom test pass` while
  one is running or failed, and `failSections()` adds a `Bug:` section per failing file to `aom test fail`. This works
  for **any** card whose brief carries `regressionUnits`, not only suite cards. It is exactly the "full suite with its own
  timeout in Test" this card needs.

### Server

- `applyShiftReport()` (`commands/shifts.ts:228`) runs inside `withInbox()` (`runner-gateway/handlers.ts:265`), which
  **commits the transaction even when the result is `accepted: false`**, and stores the result for duplicate deliveries.
  So the server can record "this card was refused once for unfinished checks" in the same transaction in which it refuses.
  The card row is locked `FOR UPDATE` (line 243), so two reports on one card cannot race.
- `leanHandoff()` (line 1033) calls `checkEvidenceProblem()` (`packages/shared/src/cards/lean-v6.ts:122`), which refuses
  any `timeout`/`error` under policy 2: the server's defence in depth.
- `handoffRefusalEvents()` (`commands/handoff-checks.ts:14`) stores a refusal as a card thread message with
  `data.handoffChecks` (event store, no schema change), and raises a desk alert "Handoff check X cannot run" when the same
  check had `error`/`timeout` in the project's previous refusal too.
- `thread_messages.thread_id` is the card id (`cardMessage()` in `commands/common.ts:32`), and the projection is applied
  in the same transaction (see the comment in `handoffRefusalEvents`). A per-card count can be a query over the card's
  thread messages: it is rebuilt from the event store and needs no migration.
- `checksBrief()` (`runner-gateway/brief.ts:487`) gives a suite card's tester `regressionUnits` (every confirmed unit
  suite of the repository). The server's Test gate `openUnits()` (`commands/test-environments.ts:982`) only requires unit
  results for suite cards. The suite-card branch at `shifts.ts:585` lets a pass through, with a note on the card, when the
  tester's runner has no `checks:2`.
- `leanBrief()` (`brief.ts:596`) already sends `buildEvidence.checks` to the review stages and to the tester. The prompt
  renders each check with `checkEvidenceLines()` (`packages/shared/src/prompt/shift-prompt.ts:23`), and `timeout` reads as
  "could not run".
- In the code workflow the build handoff goes to `pre_review`, then `review`, then owner approval or `test_deploy`, then
  `test`. "Goes on to Test" therefore means that **the build handoff is accepted and the card follows its normal path
  through review into Test**. No stage is skipped (the reviewers see the note too).

## Options

### Where the once-per-card decision is made

| Option | How | For | Against |
|---|---|---|---|
| A. Runner decides, count from the brief | Server sends `checks.unfinishedRefusals` in the brief; the runner adds its own in-shift count | The refusal stays local and fast | Two sources of truth. The in-shift part is runner memory: a lost fire-and-forget comment means the server never saw refusal 1, but the runner accepts refusal 2. Fails "count read from the server". |
| B. Server decides (recommended) | For an "unfinished only" result the runner does not refuse. It sends the handoff with the evidence. In one transaction the server counts earlier unfinished refusals of the card: 0 means record and refuse, 1 or more means accept and add the note | One place, atomic under the card lock, survives restarts by construction, no runner state | The first refusal costs a round trip (seconds). A report that is queued in the outbox while the server is unreachable is refused later instead of at once. Any server refusal already behaves this way. |
| C. Dedicated RPC (`checks.unfinished`) before the report | The runner asks the server, which records and answers | Explicit | Two round trips. The decision and the handoff are separate transactions, so the logic is split across both. |

**Recommendation: B.**

### How the outcome is represented

| Option | For | Against |
|---|---|---|
| New `CheckStatus` values (`unfinished`, `not_run`) | Reads naturally | An older server's zod enum refuses the **whole** `shift.report`. An older runner's brief schema refuses `buildEvidence.checks` with an unknown status (so `checksForRunner` would need another downgrade path). Every switch on the status needs a new branch. |
| Keep `status: 'timeout'` and add an optional field `unfinished: 'timed_out' \| 'not_run'` (recommended) | Forward and backward compatible: zod strips the unknown key, so an older server or runner sees a plain `timeout` and refuses or shows it as today (fails safe). `checkStatusPasses` is unchanged, so nothing passes by accident. | Code that shows the status must also look at the field (three small places) |

**Recommendation: the optional field.**

## Design

### Rules (the contract)

1. A **unit** run (`kind: 'unit'`) that runs out of time (its own `handoffTimeoutMin` or the group/total budget) and whose
   output shows **no failure** gets `status: 'timeout'`, `unfinished: 'timed_out'`, summary `not finished, no failures:
   timed out after N minutes` (or `... : the N-minute budget for these runs ran out` when the budget cut it), plus the
   pass counts when the output printed any (`... (212 tests passed before the cut)`).
2. A unit run that runs out of time **with any failure in its output** is `failed` (not `timeout`). It lists the failing
   files it saw and says `(timed out before the run finished)`. It refuses every time.
3. A unit job that the budget or the deadline never reached gets `status: 'timeout'`, `unfinished: 'not_run'`, summary
   `not run: deadline reached`.
4. **Checks** (`kind: 'check'`: lint, format, typecheck) are unchanged: a timeout is a plain `timeout` and a check that
   was not reached is `error`. Both refuse every time. Reason: the Test stage has no runner mechanism that reruns a check
   in full, and the card's constraint is "the allowance never skips the full suites". The docs must say this.
5. A handoff is **unfinished-only** when it has at least one blocking result and every blocking result is
   `kind === 'unit' && status === 'timeout' && unfinished !== undefined`. Anything else that blocks (a failure in any check
   or unit run, an `error`, an environment problem, a stopped run, a check timeout) makes it a normal refusal, judged
   exactly as today.
6. Unfinished-only, and the card has **no** earlier unfinished refusal: the server refuses with the "not finished, no
   failures" wording and records the refusal on the card.
7. Unfinished-only, and the card **has** an earlier unfinished refusal: the server accepts the handoff. A system note on
   the card names the unfinished and not-run suites. The Test stage runs them in full.
8. The count is per card and only ever grows: no rework round, new shift, runner restart, head change or failure resets
   it. Failures never read or write it. So a later failure is always refused (rule 5), whatever the count.

### Data model

`packages/shared/src/cards/lean-v6.ts`, in `CheckEvidenceSchema`:

```ts
/**
 * A unit run that ran out of time with no failing test in its output (`timed_out`), or one the handoff deadline never
 * reached (`not_run`). Only with `status: 'timeout'` and `kind: 'unit'`. Absent: older runners, or any other result.
 */
unfinished: z.enum(['timed_out', 'not_run']).optional(),
```

The per-card count is **not a new column**. It is the number of the card's thread messages written by the server's
unfinished refusal (rule 6), marked `data.handoffChecks.unfinished === true`:

```sql
SELECT count(*)::int AS n FROM thread_messages
 WHERE thread_id = $1 AND data->'handoffChecks'->>'unfinished' = 'true'
```

It is stored in the event store (`ThreadMessagePosted`), so it survives restarts and projection rebuilds, and it is
serialised by the `FOR UPDATE` on the card row in `applyShiftReport`. Only the server writes that flag, never the runner
or an agent: the runner's own refusal comments carry `handoffChecks.refused` without `unfinished`, so they never count.

### Shared helpers (`packages/shared/src/cards/lean-v6.ts`)

```ts
/** The blocking results when every one of them is a unit run that did not finish with no failures (rule 5); else null. */
export function unfinishedOnly(c: readonly CheckEvidence[] | undefined | null, policy?: number): CheckEvidence[] | null {
  if (policy === undefined || policy < CHECKS_POLICY) return null;
  const blocking = (c ?? []).filter((x) => !checkStatusPasses(x.status));
  if (blocking.length === 0) return null;
  return blocking.every((x) => x.kind === 'unit' && x.status === 'timeout' && x.unfinished) ? blocking : null;
}

/** 'unit "apps/server" timed out, "apps/web" and "packages/shared" not run' */
export function unfinishedList(c: readonly CheckEvidence[]): string;

/** The first refusal (rule 6) and the acceptance note (rule 7): one place, the server and the tests use them. */
export function unfinishedRefusalText(c: readonly CheckEvidence[]): string;
export function unfinishedAcceptedNote(c: readonly CheckEvidence[]): string;
```

- `checkEvidenceProblem(c, policy, opts?: { allowUnfinished?: boolean })`: with `allowUnfinished` and
  `unfinishedOnly(c, policy)` non-null it returns null. Otherwise it behaves as today, but for an `unfinished` result it
  says "did not finish (no failures)" instead of "did not produce a verdict".
- `checkStatusLabel(status, unfinished?)`: `timed_out` reads "not finished, no failures" and `not_run` reads "not run:
  deadline reached". `checkEvidenceRows()` passes `x.unfinished` (owner approval and review-risk rows pick it up).

Wording (adjust freely, but keep these facts in it):

- Refusal: `Handoff checks not finished (no failures): unit "apps/server" timed out after 10 minutes; "apps/web" and
  "packages/shared" not run (deadline reached). No test failed, so this is not a failure in your code. This first time
  the handoff is refused so the checks can try again: run \`aom handoff\` again (the checks that passed at this commit are
  not run again in this shift, so the unfinished ones get the time). If they again end with no failures, the handoff is
  accepted and these suites run in full in Test. A failing test always refuses. Nothing was handed on.`
- Note: `Handoff checks not finished (no failures): unit apps/server timed out, apps/web and packages/shared not run;
  the full suites run in Test.`

### Runner changes

`apps/runner/src/checks/units.ts`: add `failureSeen(output: string): string[] | true | false`, or equivalently keep
`failingTestFiles` and add a boolean detector. Any one of these in the stripped output counts as a failure:

- `FAIL <file>` (as today);
- a vitest file line with a failed count: `/^\s*[❯›>]?\s*\S+\.[cm]?[jt]sx?\s+\(\d+ tests?\s*\|\s*[1-9]\d* failed/m`.
  Take the file from it, so the refusal can list it;
- a failed test mark at the start of a line: `/^\s*[×✗✕]\s+\S/m` (vitest `×`, jest `✕`);
- a summary with failures: `/\b[1-9]\d* failed\b/i` (already used by `judgeUnit`).

Be conservative: when unsure, it is a failure. A false positive only refuses, as today. Add fixtures from real cut-off
vitest and jest output to the tests.

`apps/runner/src/checks/run.ts`:

- `judgeUnit(timeoutMin, c, failing)`: before returning the `noVerdict` timeout, if `c.timedOut` and a failure was seen,
  return `{ status: 'failed', summary: '<n> test files failing (timed out before the run finished)' }`. If `c.timedOut`
  and none was seen, return `{ status: 'timeout', unfinished: 'timed_out', summary: 'not finished, no failures: timed out
  after N minutes' }`. Widen the local `Verdict` type to `Pick<CheckEvidence, 'status' | 'summary' | 'unfinished'>`.
  `aborted` and `spawnError` stay `error` (rule 5). `judge()` for checks is unchanged.
- The budget cut (line 606-620): keep the "not finished, no failures:" prefix when `budgetCut` replaces the summary (for
  example `not finished, no failures: the 7-minute budget for these runs ran out`). Copy `unfinished` onto the evidence.
  Keep the `tail`.
- `runGroup` "not reached" (line 565): for `job.kind === 'unit'` push `status: 'timeout'`, `unfinished: 'not_run'`,
  summary `not run: deadline reached` (both for `deadlineCut` and for the group's own budget). For checks, keep `error`
  as today. **GWP-119 may restructure this loop (parallel groups).** Whatever the structure, the rule is: a unit job that
  never started because time ran out is `not_run`.
- `refusalText()`: for an `unfinished` result write `the unit tests "X" (\`cmd\`) did not finish (no failures): <summary>.`
  instead of "did not produce a verdict". This text appears when a failure elsewhere refuses the handoff anyway.
- `summary` bits: `unit tests "X" not finished (no failures)` and `unit tests "X" not run (deadline reached)`.
- Export a tiny `isUnfinishedOnly(blocking)` (or use the shared `unfinishedOnly(evidence, CHECKS_POLICY)`).

`apps/runner/src/shifts/supervisor.ts` `handoffChecks()` (line 4866):

```ts
if (r.blocking.length && !unfinishedOnly(r.evidence, CHECKS_POLICY)) {
  this.postRefusal(s, r.refusal, r.evidence, headSha);
  return { refused: r.refusal };
}
// unfinished-only: the server decides (first time on the card: refused and recorded; later: accepted with a note)
return { attach: { ...attach, headSha: attach.headSha ?? headSha, checks: r.evidence, checksPolicy: CHECKS_POLICY }, summary: r.summary };
```

No `postRefusal` for unfinished-only: the server writes the card message itself. The runner holds no count.

Test stage (optional, recommended): in `startRegressionUnits()`, when `brief.handoffUnfinished` is present, pass
`runId: checkRunId(msg.shiftId, s.startSha ?? '')` to `runs.checkLaunch`. The `apps/server` suite then uses its own
`aom_test_<id>` database instead of the shared `aom_test`. Today only suite cards run whole unit suites in a tester shift.
With this card, ordinary cards do too, and two testers running `apps/server` at the same time on `aom_test` could collide.
Suite cards stay unchanged.

### Server changes

`apps/server/src/commands/handoff-checks.ts`:

- `unfinishedRefusals(db, cardId): Promise<number>`: the query above.
- `unfinishedRefusalEvent(card, agentId, text, checks, headSha)`: `cardMessage(card, { kind: 'agent', agentId },
  'comment', text, { handoffChecks: { refused: true, unfinished: true, headSha, checks } })`.
- `handoffRefusalEvents()`: leave results with `unfinished` out of `broken` (the desk alert "cannot run" is wrong for
  them), and out of the "again" lookback.

`apps/server/src/commands/shifts.ts`, `case 'ReviewRequested'`, inside `if (stage.requireBuildEvidence)`:

```ts
const unfinished = unfinishedOnly(msg.checks, msg.checksPolicy);
const built = leanHandoff(ctx, agent.id, payloadData, msg, { allowUnfinished: !!unfinished });
if (!built.ok) return { accepted: false, error: built.error };   // any other problem: no count
if (unfinished) {
  if ((await unfinishedRefusals(tx, cardId)) === 0) {
    const text = unfinishedRefusalText(unfinished);
    await ctx.store.append([unfinishedRefusalEvent(card, agent.id, text, msg.checks ?? [], msg.headSha)], { tx });
    return { accepted: false, error: text };                       // committed: withInbox commits on accepted:false
  }
  followUps.push(cardMessage(card, { kind: 'system' }, 'system', unfinishedAcceptedNote(unfinished)));
}
```

- This goes before `storeCardDiff`, so a refused handoff writes nothing else.
- `leanHandoff(..., opts)` passes `allowUnfinished` to `checkEvidenceProblem`.
- The existing `unjudged` follow-up (line 402) filters out `c.unfinished`, so those suites are covered by the new note and
  not also reported as "could not run".
- The `otherChecks` path (tester and writer handoffs, no build evidence) stays as it is. Those handoffs have no unit
  runs, so the allowance never applies there.

`apps/server/src/runner-gateway/brief.ts`:

- `checksBrief(card, project, stage, agent, policy2)`: add `id` to the `stage` type. For `stage.id === 'test'` and a
  tester (not DevOps) with `policy2`, read `card.build_evidence?.checks`. The names of the unit results with `unfinished`
  that are still confirmed unit suites of the repo (`unitSuites(s, repo)`, matched by name case-insensitively) become
  `regressionUnits`, merged with the suite-card ones and deduplicated. Also send `handoffUnfinished: { note:
  unfinishedAcceptedNote(those), suites: names }`. The latest build evidence decides: a later build round that finished
  its checks clears it automatically.
- `ShiftBriefSchema` (`packages/shared/src/protocol/runner.ts`, next to `regressionUnits` at line 666): add
  `handoffUnfinished: z.object({ note: z.string().max(1000), suites: z.array(z.string().max(60)).max(UNIT_SUITES_MAX) }).optional()`.
  An older runner strips it and still runs `regressionUnits`.

`apps/server/src/commands/test-environments.ts` (the server's Test gate, defence in depth): `openUnits(card, settings,
results)` also requires a passing measured result in this shift for the card's handoff-unfinished unit suites (the same
names as above) on a card that is not a suite card. As on the suite-card branch, when the tester's runner has no
`checks:2`, the pass goes through with a card note ("did not run: the workstation's runner is older ..."). Without that
exception the card would be stuck. The simplest way: give `openSuitesOf` / `openUnits` the "policy 2" flag from the
caller (`runnerHasChecksPolicy(tx, ws.id)`).

### Prompt (`packages/shared/src/prompt/shift-prompt.ts`)

- `checkEvidenceLines()`: `timed_out` reads `- unit tests X: \`cmd\` not finished, no failures: <summary>; runs in full in
  Test`, and `not_run` reads `... not run: deadline reached; runs in full in Test`. Do not call them "could not run".
- New section when `brief.handoffUnfinished` is present (tester at Test): **"Unit suites the runner runs in full"**: the
  note, then one line per `regressionUnits` suite (`- apps/server: \`<cmd>\` in apps/server, up to <timeoutMin> minutes`),
  then "The runner runs and reports them itself; do not run or report them with `aom test suite`. `aom test pass` waits
  until they pass; a failure is reported with `aom test fail` (the runner adds the failing files)."
- "Checks on handoff" (builder) gets one sentence: "A unit run that runs out of time with no failing test is 'not
  finished, no failures': the first time on a card it refuses the handoff so you can try again; the second time the
  handoff goes on and the suite runs in full in Test. A failing test always refuses."

### Docs (`docs/RUNNER.md`, "Handoff checks", line 2331)

- "Time bound" bullet: replace "a run cut by the deadline is a `timeout`, which refuses" with a pointer to the new bullet.
- New bullet **"Not finished, no failures (GWP-118)"**: rules 1 to 8 above, in prose. Cover: the failure detector in
  cut-off output; that checks (lint, format, typecheck) do not get the allowance and why; that the server decides and
  keeps the count (card thread message `handoffChecks.unfinished`, never reset); the first refusal's advice (the cache
  makes the retry useful); the card note; that the Test brief carries `regressionUnits` and `handoffUnfinished`, the
  runner runs them whole with each suite's own `timeoutMin`, and `aom test pass` waits for them; and the compatibility
  with older runners and servers (an older server refuses as before; an older tester runner gets a card note).

## Acceptance criteria → design

| Criterion | Where | Test |
|---|---|---|
| A suite that times out with only passes is "not finished, no failures", not failed | `judgeUnit` and the budget-cut path in `run.ts`, `unfinished` field | `apps/runner` unit: a fake spawn prints vitest pass lines and hangs, so the result is `timeout` + `unfinished: 'timed_out'` + summary prefix. Same output cut by the total budget: same outcome, budget text. A cut-off run with `❯ x.test.ts (3 tests \| 1 failed)` / `×` / `FAIL` / `1 failed` gives `failed`. An unreached unit job gives `not_run`. An unreached check gives `error` (unchanged). A check timeout has no `unfinished`. |
| First such timeout on a card refuses with that wording | Runner forwards the unfinished-only result. The server's `ReviewRequested` path counts 0, records and refuses | Runner (`supervisor.test.ts` / `handoff-checks-offline.test.ts`): unfinished-only, so no local refusal, no `postRefusal`, `checks` attached. Server: first report gives `accepted: false` with `unfinishedRefusalText`, and the card thread has one message with `handoffChecks.unfinished`. |
| A second one is accepted, the card goes on (review, then Test), with the note | Server count ≥ 1, accept, system note | Server: second report is accepted, a `ReviewRequested` follows, and the system message equals `unfinishedAcceptedNote` and names the timed-out and not-run suites. |
| Count survives a runner restart | Count = card thread messages in the DB | Server: refuse in shift 1, end it, claim with a **new shift** (new runner connection), send unfinished-only: accepted. No runner state is involved. |
| Any failing test always refuses, and a failure resets nothing | Rule 5: mixed results never reach the allowance. The count is only written by rule 6 | Server: after one unfinished refusal, a report with one `failed` unit result plus `unfinished` ones is refused with the normal check text (also on the 3rd or 4th attempt), and the count stays 1. Runner: a timeout after a failure gives `failed`, refused locally. |
| The Test brief names the suites to run in full | `checksBrief` for `test` + `handoffUnfinished`, prompt section | Server brief test: card with build evidence holding `unfinished` unit results, a tester at Test with `checks:2` gets `regressionUnits` = those suites and `handoffUnfinished.note`. A tester without `checks:2` gets neither. A later evidence without `unfinished` gives neither. Prompt test: the section lists the suites and timeouts. Test gate: `aom test pass` is refused while they have no measured pass. |
| RUNNER.md describes the outcome and the rule | Docs bullet above | Review |

## Risks and traps

- **Classifying a cut-off vitest output as "no failures" when it had one.** This is the core risk. Mitigation: the wider
  detector above, conservative by default, with real fixtures. Even if the detector misses one, the allowance never
  skips the suite: it runs in full in Test, and `aom test pass` is refused until it passes.
- **Hung suites.** A suite that hangs at start (no passes at all) also reads as "not finished, no failures". It is
  accepted the second time and then runs whole in Test, where it times out, and the tester cannot pass. That is safe, and
  it is the right place to surface it.
- **Group overlap.** GWP-116 changes the budget (`HANDOFF_WORK_BUDGET_MS`, supervisor ~4822), GWP-117 changes the unit
  scope in `units.ts`/`run.ts`, and GWP-119 changes the scheduling in `runGroup`. Keep the group order 116, 117, 119, 118
  and apply the rules to whatever loop GWP-119 leaves. Do not change budget, scope or parallelism here.
- **Compatibility.** New runner with an older server: `unfinished` is stripped and the server refuses as a timeout
  (today's behaviour). Older runner with a new server: never sends `unfinished`, so there is no allowance. Older tester
  runner: no `regressionUnits` for it (policy 2 gate) and a card note at pass. No migration.
- **Outbox.** If the server is unreachable when the first unfinished-only report is sent, the agent is told "Queued" and
  the server refuses it later. This is the same as any other server refusal of a queued report. It is acceptable, but
  mention it in the docs.
- **Shared test database in Test.** Ordinary cards now run whole unit suites in tester shifts, so the regression launch
  should get a run id for these runs (see the runner changes).
- **Wording leaks.** The refusal and note texts go to the card thread and the agent. They must not mention internal
  names, only suites, commands and times.

## Out of scope

The budget computation (GWP-116), the "related scope too wide" narrowing (GWP-117), parallel suites (GWP-119), and an
allowance for lint, format or typecheck timeouts.
