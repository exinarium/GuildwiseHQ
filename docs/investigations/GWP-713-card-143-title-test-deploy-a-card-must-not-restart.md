# Test deploy: no rebase on an environment start, and at most one restart before the review lapses

## Question

A lean-team card stood in Test deploy for hours. Its test environment was restarted more than 260 times, each time with
the note "the environment runs X but R was reviewed; it is restarted at the reviewed commit". Why does this happen, and
how do we stop it with a small, server-only change that also frees cards already caught in the loop?

## Findings

### Fault 1: an environment start for a Test deploy card can rebase the card branch

- `testEnvironmentPass` runs `testDeployPass` and then `provisionPass` in the same round
  (`apps/server/src/commands/test-environments.ts:655`).
- `testDeployPass` always starts with `{ noRebase: true }` (`:807-812`).
- `provisionPass` selects cards through `NEEDS_ENV_SQL` (`:669`). That query takes `st.kind IN ('agent','server')` with
  `st.environment = 'project'`, so it also picks up a card in the lean `test_deploy` stage (`kind: 'server'`,
  `environment: 'project'`, **no `envStrict`**: `packages/shared/src/workflows/builtin/code-v6.ts:259-271`). It passes
  `noRebase` only when `st.env_strict` is set (`:699`), so for `test_deploy` it passes nothing.
- `startTestRunInner` (`:442`) then computes
  `noRebase = opts.noRebase || keepsReviewedCommit(tx, card)`. `keepsReviewedCommit`
  (`verdict-binding.ts:141`) is true only for `POST_REVIEW_STAGES` (`test`, `docs`, `finalize`, so not `test_deploy`)
  **and** a classic-bound card. A lean card is `lean`, not `classic`, so it is false twice.
- Result: when `testDeployPass` finds the workstation full (`ENV_LIMIT_CODE`, the card waits) and a slot frees before
  `provisionPass` in the same round, `provisionPass` starts the environment **with `rebaseCard`**. The runner rebases the
  card branch R to X onto the base. This matches the incident log ("runner moved … 8767f4f -> fa069cc (rebase onto
  origin/development … (test environment run))").
- Other callers of `startTestRunIn`: `runProblemEvents` (`:1066`, a tester's "environment not ready" in an `envStrict`
  stage, which already passes `noRebase` for strict stages). There are no others.

### Fault 2: the restart at the reviewed commit has no end

- In `testDeployPass` (`:782-805`), a healthy environment whose card-repo commit `at` differs from `card.head_sha` (the
  reviewed commit; after a lean approval `head_sha == reviewed_sha`) is stopped (`failure_handled=true`, cause `failed`),
  a note is posted, and the next pass starts a new one.
- The runner always checks out the **tip of the card branch** (`sources[].commit` is `null` in `run.start`). Once the tip
  is X, every new environment runs X. A restart can never help, so the loop never ends. There is no counter, and no
  Desk item, because the stop is marked handled on purpose.
- The server never learns that the head moved. `CardHeadObserved` is emitted only at an agent shift start
  (`shifts.ts:1548`), and no agent works in Test deploy. So `card.head_sha` stays at R.

### Mechanisms that already exist and that the fix reuses

- **Persisted marker on the thread.** `thread_messages.data` is JSONB, and there is a precedent for deduplicating on it:
  `env-questions.ts:147` (`data->>'envAnswerOf'`). `cardMessage(card, author, kind, body, data)` already takes `data`.
  Projections run inline in the append transaction, so a note posted in one pass can be seen by the next query.
- **The review stage needs build evidence bound to the head.** `reviewShaProblem` (`shifts.ts:1165`) refuses an approval
  when `build_evidence.sha !== head_sha`. If a card goes back to Review at X while its evidence still says R, the reviewer
  cannot approve it and has to send it to Build. The existing carry rule (`CardHeadObserved` with `source: 'rebase'`,
  `code-v6.ts` projection) moves `build_evidence.sha` to the new commit and adds `rebasedFrom`. The review stage itself
  has `rebaseBefore: true` and carries evidence the same way at every review shift.
- **There is no existing event that moves a card from Test deploy to Review with the right resets:**
  - `ReviewRequested` (the builder's handoff) does the right resets, but its `fromStage` is `z.literal('build')`, and
    `track-record.ts:188` credits the last builder with a submission. Reusing it would forge history and metrics.
  - `StageCompleted` / `CardMovedByManager` do not reset `reviewed_sha`, `owner_approved_sha` or
    `test_deploy_state`. `StageCompleted` does not reset `review_approvals` either, and `ReviewApproved` does not reset
    it when the card leaves Review. A card sent back that way would pass a two-approval (high risk) review with a single
    new approval.
  - `EvidenceLapsed` (`verdictLapsedEvents`) is the existing "review lapsed after the review" path, but it goes to
    **Build** (rework round +1, evidence cleared). The card explicitly asks for **Review**.

## Options

### Fault 1 (no rebase)

| Option | Where | Covers | Verdict |
|---|---|---|---|
| A. In `startTestRunInner`, derive "this stage keeps its commit" from the card's stage row (`kind = 'server'` or `env_strict`) | one place, every caller | `testDeployPass`, `provisionPass`, `runProblemEvents`, and any future caller | **Recommended** |
| B. In `NEEDS_ENV_SQL`, return `(st.env_strict OR st.kind = 'server') AS strict` | `provisionPass` only | only today's faulty caller | could be added as well, but A already covers it |
| C. Exclude server stages from `NEEDS_ENV_SQL` | `provisionPass` | removes the race | changes the waiting-queue semantics of GWP-673 (`WAITER_STILL_DUE` mirrors this query) and is a larger behaviour change; rejected |

### Fault 2 (restart limit and where it is stored)

| Option | Survives a restart | Old-loop cards | Verdict |
|---|---|---|---|
| In-memory counter | no | no | ruled out by the card |
| New column on `cards` (for example `test_deploy_restart_sha`) | yes, but `cards` is a projection, so it needs an event too | yes (NULL means one more restart) | migration plus event plus projection, heavier than needed |
| Count the stopped `run_environments` rows | yes | yes | no clean window: older failed environments of earlier rounds would count, and it cannot tell "restart" stops from real failures without a new marker |
| **Marker on the restart note: `data.testDeployRestartOf = <reviewed sha>`**, plus a match on the old note text | yes | yes (the old notes match on text) | **Recommended**: no migration, reset for free when the reviewed commit changes |

### Fault 2 (how to send the card back)

| Option | Matches the card | Cost |
|---|---|---|
| `EvidenceLapsed` to Build (existing) | no (Build, not Review; rework round +1) | none |
| Reuse `ReviewRequested` | yes | forges a builder handoff (`fromStage: 'build'`, track record) |
| `StageCompleted` to `review` | partly | leaves `review_approvals`, `reviewed_sha`, `owner_approved_sha` stale (a review bypass for high-risk cards) |
| **New event `TestDeployReviewLapsed` with its own projection** | yes | one event schema in `packages/shared/src/events/code-v6.ts` and one projector |

The constraint "server-side only, no runner or protocol change" is about the runner and its wire protocol. The new
event is a server event-store record (defined in `packages/shared`, like every other server event). It changes nothing
in the runner or in `run.start`/`run.stop`. I take this as within the constraint; the builder should not change any
runner protocol schema.

## Recommendation and design

### 1. No rebase for a Test deploy start (`test-environments.ts`)

Add a helper next to `startTestRunInner` and use it in the `noRebase` line:

```ts
/**
 * Does the card's stage test the commit it has (the server-run Test deploy, or a strict environment stage)? An
 * environment started there never rebases the card branch, whichever pass starts it.
 */
async function stageKeepsCommit(db: Queryable, card: Row): Promise<boolean> {
  const st = await one<{ kind: string; env_strict: boolean | null }>(
    db,
    'SELECT kind, env_strict FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id=$2',
    [card.workflow_version_id, card.stage],
  );
  return st?.kind === 'server' || st?.env_strict === true;
}

// startTestRunInner
const noRebase =
  opts.noRebase === true || (await stageKeepsCommit(tx, card)) || (await keepsReviewedCommit(tx, card));
```

- `env_strict` stages already get `noRebase` from both of their callers, so including it changes nothing and makes the
  rule hold for any future caller.
- Agent stages without `env_strict` (classic `test`) keep the rebase exactly as today (`keepsReviewedCommit` still
  decides). Covered by the existing `integration-tests.test.ts:338` "rebases a classic card in Test onto the base only
  when it has no review verdict".
- Update the comment at `:440` and on `testDeployPass` to say that the guard lives here. `testDeployPass` may keep its
  explicit `{ noRebase: true }`.
- Export `provisionPass` (tests only; `testDeployPass` is already exported) so the race can be driven step by step.

### 2. At most one restart per reviewed commit, then the review lapses (`testDeployPass`)

Replace the body of the `card.head_sha && at && at !== card.head_sha` branch (`:786-804`):

```ts
const reviewed = String(card.head_sha);
// The env is stopped either way: marked handled so handleFailedEnvironments neither parks nor hard-stops the card.
await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [env.id]);
if (!(await restartedFor(tx, card.id, reviewed))) {
  await requestStopIn(ctx, tx, env, null, 'failed');
  await ctx.store.append([cardMessage(card, { kind: 'system' }, 'system',
    `Test deploy: the environment runs ${at.slice(0, 10)} but ${reviewed.slice(0, 10)} was reviewed; it is restarted at the reviewed commit.`,
    { envId: env.id, testDeployRestartOf: reviewed })], { tx });
  return env.workstation_id as string;
}
// Restarted once already and still another commit: the branch itself moved after the review.
await requestStopIn(ctx, tx, env, null, 'card_left_test');
await ctx.store.append(await reviewLapsedAtTestDeployEvents(tx, card, wf.definition, { envId: env.id, reviewed, actual: at }), { tx });
return env.workstation_id as string;
```

`restartedFor` (persisted, so it survives a server restart, and it works for cards already in the loop):

```ts
/** Was the environment already restarted once at this reviewed commit (this version's marker, or an older note)? */
async function restartedFor(db: Queryable, cardId: string, reviewed: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 AS ok FROM thread_messages
      WHERE thread_id=$1 AND (data->>'testDeployRestartOf' = $2
         OR (author_kind = 'system' AND body LIKE $3)) LIMIT 1`,
    [cardId, reviewed, `Test deploy: the environment runs % but ${reviewed.slice(0, 10)} was reviewed;%`],
  ));
}
```

- The old version wrote the same body without `data`. The `LIKE` branch therefore treats a card already in the loop
  (GWP-672) as "restarted once", so its next healthy environment at X lapses the review at once: zero more restarts.
  That meets "at most one more restart" and "the note at most once per reviewed commit". The SHA is hex, so it holds no
  LIKE wildcards.
- **Reset on a new approval** comes for free: the marker is keyed on the reviewed commit, and a new approval means a new
  `head_sha`/`reviewed_sha`, so the next lapse of a new review gets its own single restart.
- The stop cause `card_left_test` (runner end reason `verdict`) is the honest cause: the card leaves the environment
  stage. `requestStopIn` sends the `run.stop` at once, and the returned workstation is nudged by the existing `deliver`
  at the end of the pass. The `sweepTestEnvironments` path would stop it anyway on the next round, but stopping it
  here frees the slot in the same round.

### 3. The lapse: back to Review at the present commit

New event in `packages/shared/src/events/code-v6.ts` (next to `EvidenceLapsed` / `TestPassLapsed`):

```ts
/**
 * Test deploy: the test environment still ran another commit than the reviewed one after a restart, so the card branch
 * moved after the review. The card goes back to Review at the commit the branch is at (no rework round: nothing was
 * wrong with the change).
 */
defineEvent('TestDeployReviewLapsed', z.object({
  cardId: Id,
  envId: Id,
  reviewedSha: z.string().min(7).max(64),
  actualSha: z.string().min(7).max(64),
  fromStage: Stage,
  toStage: Stage,
})),
```

Projector in `apps/server/src/projections/code-v6.ts` (inside `mutateCard`, like `TestPassLapsed`):

```sql
UPDATE cards SET stage=$4, status='queued', queued_at=$2, updated_at=$2, head_sha=$3,
       build_evidence = CASE WHEN build_evidence->>'sha' = $5::text
                             THEN build_evidence || jsonb_build_object('sha', $3::text, 'rebasedFrom', $5::text)
                             ELSE build_evidence END,
       review_approvals=0, review_risk=NULL, reviewed_sha=NULL, tested_sha=NULL, tested_head_sha=NULL,
       test_deploy_state=NULL, owner_approval_required=NULL, owner_approval_reason=NULL, owner_approved_sha=NULL,
       merge_review=NULL, excluded_agent_ids='{}',
       finalize_state=NULL, finalize_error=NULL, finalize_desk_item_id=NULL,
       claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
       claimed_at=NULL, lease_expires_at=NULL
 WHERE id=$1
-- $1 cardId, $2 createdAt, $3 actualSha, $4 toStage, $5 reviewedSha
```

- The resets are the ones `ReviewRequested` does (`cards.ts:687`), so the new review starts clean: approvals counted
  from zero, the owner approval decided again by the next `ReviewApproved`, and no stale reviewed or tested commit.
- The build evidence is carried to X under the same rule as a clean rebase (`CardHeadObserved` 'rebase'). Without the
  carry, `reviewShaProblem` would refuse every approval and the card would go to Build after all. It is carried only
  when the evidence was for exactly R; otherwise the review refuses, which is the existing fail-closed path.
- Add `'TestDeployReviewLapsed'` to `TRIGGER_TYPES` in `apps/server/src/dispatcher/dispatcher.ts:49`, so a reviewer is
  dispatched at once.

Builder of the events (in `test-environments.ts`, or `verdict-binding.ts` beside `verdictLapsedEvents`):

```ts
async function reviewLapsedAtTestDeployEvents(db, card, def, i: { envId; reviewed; actual }): Promise<AppendInput[]> {
  const toStage = getStage(def, 'review') ? 'review' : null;
  // A workflow without a Review stage: the existing lapse path (Build, fresh evidence and a new review).
  if (!toStage) return verdictLapsedEvents(db, card, { verdict: 'review', boundSha: i.reviewed, actualSha: i.actual },
    { reason: 'the card branch moved after the review (seen at Test deploy)' });
  return [
    { streamId: streamId.card(card.id), event: { type: 'TestDeployReviewLapsed', payload: {
        cardId: card.id, envId: i.envId, reviewedSha: i.reviewed, actualSha: i.actual, fromStage: card.stage, toStage } },
      actor: SYSTEM_ACTOR, scope: projectScope(card.org_id, card.project_id) },
    cardMessage(card, { kind: 'system' }, 'system',
      `Test deploy: the review approved ${i.reviewed.slice(0, 10)} but the branch of ${card.ref} is at ${i.actual.slice(0, 10)}, ` +
      `and the test environment still ran ${i.actual.slice(0, 10)} after a restart at the reviewed commit. The branch moved after the ` +
      `review, so the approval no longer counts: the environment is stopped and ${card.ref} goes back to Review at ${i.actual.slice(0, 10)}. ` +
      'After a new approval it goes through Test deploy again.',
      { envId: i.envId, testDeployLapseOf: i.reviewed }),
  ];
}
```

No Desk item: a lapse is a normal workflow move, and the thread note explains it.

### What happens after the lapse (the third acceptance criterion)

The card is queued in Review at X with its evidence at X. The review shift rebases first (`rebaseBefore: true`): if the
base moved again, `applyShiftStarted` emits `CardHeadObserved` 'rebase' and carries the evidence X to X'. Otherwise
nothing changes. The approval sets `reviewed_sha` (and `head_sha` is the same commit), and the card goes on to owner
approval or Test deploy. Test deploy starts with no rebase (fix 1), the environment is healthy at the reviewed commit,
and the card goes to Test. There is no restart, because the marker is for R, not for the new commit.

## Files to change

| File | Change |
|---|---|
| `apps/server/src/commands/test-environments.ts` | `stageKeepsCommit` plus the `noRebase` line; `restartedFor`; the new branch in `testDeployPass`; `reviewLapsedAtTestDeployEvents` (or in `verdict-binding.ts`); export `provisionPass`; update the comments |
| `packages/shared/src/events/code-v6.ts` | `TestDeployReviewLapsed` event (server event store only, no runner protocol) |
| `apps/server/src/projections/code-v6.ts` | the `TestDeployReviewLapsed` projector |
| `apps/server/src/dispatcher/dispatcher.ts` | add the event to `TRIGGER_TYPES` |
| `apps/server/test/code-v6-deploy.test.ts` | new tests (below) |

About 150 to 200 changed lines including tests. No migration, no runner change.

## Risks

- **Carrying the build evidence across a head move the server did not observe.** In Test deploy no agent works, so in
  practice only an environment start rebases the branch (fault 1, now closed). The reviewer reads the full diff at X
  anyway, and this is the same rule the review stage applies at every rebased review shift. If the evidence was not for
  R, it is not carried, and the review refuses (fail-closed).
- **Text match on old notes.** It only decides "restart once more or lapse now" for cards from the old version. If the
  wording ever changes, the `data` marker is what counts from now on.
- **Group overlap.** GWP-703 (same group) edits `startTestRunInner` and the env-limit path in the same file, and GWP-715
  the stop path. Keep the `noRebase` change to one line plus the helper to keep merges easy.
- **`at` is null** (the runner reported no commit): unchanged, accepted as healthy, as today.

## Acceptance criteria mapped to the design and the tests

All tests go in `apps/server/test/code-v6-deploy.test.ts`, using its `cardInTestDeploy`, `status`, `envOf` and
`startFrames` helpers, and `setMax` from `test-env-limit-wait.test.ts`
(`UPDATE workstation_capabilities SET max_run_environments=$1`).

1. **No rebaseCard when `provisionPass` starts it** (fix 1). Card in Test deploy; `setMax(0)` (also clear
   `env_full_at`); call `testDeployPass(ctx)`, and the card waits (no `run.start`); `setMax(1)`; call
   `provisionPass(ctx)`; the `run.start` for the card has `rebaseCard` undefined. `test_deploy` has no `env_strict`, so
   this is also the "no env_strict" case. Mutation check: without `stageKeepsCommit`, the test must fail.
2. **One restart, then the lapse** (fixes 2 and 3). Environment healthy at SHA2 (reviewed SHA1): run, and there is one
   `run.stop` plus one note with `data.testDeployRestartOf = SHA1`. End that environment; run, and a new `run.start`
   arrives; report it healthy at SHA2; run again. Then the second environment is stopped (`stop_cause =
   'card_left_test'`); the card has `stage = 'review'`, `head_sha = SHA2`, `reviewed_sha` NULL, `review_approvals = 0`,
   `build_evidence.sha = SHA2`; there is exactly one `TestDeployReviewLapsed` event and exactly one lapse note
   (`data->>'testDeployLapseOf' = SHA1`); there is exactly one "restarted at the reviewed commit" note; no Desk item. Run
   the dispatcher a few more times: no further `run.start` for the card.
3. **After a new approval it reaches Test without a restart.** Continue test 2: `p.runAt('Rex', verdict('approve'), {},
   SHA2)`, then Test deploy runs, the environment is healthy at SHA2, and the card reaches `test`. Exactly one more
   `run.start`, no new restart note.
4. **A card already in the loop.** Card in Test deploy; seed 3 old notes without `data`, using the old body
   `Test deploy: the environment runs ${SHA2.slice(0,10)} but ${SHA1.slice(0,10)} was reviewed; it is restarted at the
   reviewed commit.`, inserted as system thread messages through `cardMessage`/the store or directly in
   `thread_messages`; environment healthy at SHA2. Run, and the card is in Review with one lapse note and no new restart
   note (at most one more restart).
5. **One note per reviewed commit**: asserted in tests 2 to 4.
6. **No regression for other stages**: the existing `integration-tests.test.ts` "rebases a classic card in Test onto the
   base only when it has no review verdict" (`rebaseCard` present) and the `:309` / `:671` cases.
7. **Existing tests**: `code-v6-deploy.test.ts` (the existing restart tests stay valid: the first mismatch still
   restarts), `test-env-limit-wait.test.ts`, `test-env-stop-reliability.test.ts`, `server-stage-starvation.test.ts`,
   `run-stop-timeout.test.ts`, `integration-tests.test.ts`, `code-v6.test.ts`, `verdict-binding-classic.test.ts`.

Manual check after the deploy: GWP-672 stops restarting, is back in Review at fa069cc with one lapse note, and its
environment is stopped.
