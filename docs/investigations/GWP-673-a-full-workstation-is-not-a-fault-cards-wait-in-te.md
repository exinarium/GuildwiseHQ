# A full workstation is not a fault: cards wait in Test deploy for a free test environment

Design for the change. Repository GuildwiseHQ: `apps/runner`, `packages/shared`, `apps/server`, plus a small part of `apps/web`.

## 1. Question

A card in Test deploy was put on the owner's Desk with "the test environment did not come up (this workstation already
runs 4 environments (limit 4); stop one first)". Nothing was broken: four other cards held the four environments. How
should a full workstation make the card wait (visibly, in queue order, with stale environments stopped first and one
report to Ada after a long wait), while every real failure keeps its Desk item, DevOps request and attempt count?

## 2. Findings

### 2.1 The server already checks the limit, but counts differently from the runner

`startTestRunIn` (`apps/server/src/commands/test-environments.ts:173`) counts the live environments of the workstation
before it starts one:

```sql
SELECT count(*) FROM run_environments e
 WHERE e.workstation_id=$1 AND e.state NOT IN ('stopped','failed') AND e.stop_requested_at IS NULL
```

When the count reaches `caps.max` it returns `{ skip: 'the workstation runs its maximum number of environments' }`, and
`testDeployPass` treats that as a wait by matching the text (`/offline|maximum number|no worktree yet|no workstation yet/`,
line 560). In the simple case (limit 1, two cards) the second card therefore already waits. But:

- it waits **silently**: workability (`apps/server/src/queries/workability.ts:121`) skips server stages, so the board and
  card show nothing;
- the decision is made on **text**;
- there is no queue order between workstation waiters, no stale-slot step for other projects and no long-wait report.

The incident took a **different path**. The server's count leaves out every environment with `stop_requested_at` set,
but the runner counts `stopping` environments as live (`LIVE_ENV_STATES` in `apps/runner/src/runs/state.ts:127` includes
`stopping`). `RunManager.startEnv` (`apps/runner/src/runs/manager.ts:433`) waits only `stopGraceMs + 5s` (15 s) for running
stops. A `docker compose down` or a slow teardown takes longer, and then the runner refuses. The same gap appears when
`sweepPastPurposeIn` (the same project only) has just asked to stop an environment in the same transaction, when the
server gave up on a stop (`stop_timed_out_at`, which makes the row `failed`) while the runner still tears it down, or when
the runner's `maxRunEnvironments` setting changed after it last reported its capabilities.

### 2.2 What a runner refusal does today

1. The runner answers `run.start` with `{ ok: false, error: '<text>' }` (`apps/runner/src/runner.ts:7028`).
2. `applyRunStartResult` (`apps/server/src/commands/runs.ts:1491`) calls `applyRunStatus` with `state: 'failed'`.
3. `handleFailedEnvironments` (`test-environments.ts:605`) picks up the failed `purpose='test'` row.
   - No DevOps request on the row (a saved plan was replayed): `testEnvironmentHardStop` raises a **Desk item** (this is
     the GWP-644 item, "did not come up").
   - A DevOps request on the row (no plan): `TestEnvironmentParked`, which **counts an attempt** (`env_parks`), and the
     card waits for a **DevOps request** that `startTestRunIn` had already filed before it sent `run.start`.

The refusal also reaches the request thread as "The environment failed: ...". The text is the only signal.

### 2.3 Other facts the design relies on

- `applyRunStatus` already calls `ctx.services.dispatcher.trigger()` when an environment becomes `stopped`, `failed` or
  `healthy` (`runs.ts:1411`). "Try again when an environment stops" needs no new timer.
- `sweepTestEnvironments` stops environments whose card left test or whose shift ended, for every project, at the start of
  every `testEnvironmentPass`. `sweepPastPurposeIn` inside `startTestRunIn` covers only the card's own project.
- Ada learns of conditions through `ba_signals` (`apps/server/src/ceo/signals.ts` `reconcileSignals`): one row per
  `(org, fingerprint)`, raised once, kept while detected and resolved when the condition is gone. The row is in the
  database, so it survives a restart. `operator.ts:517` turns open `blocked`/`loop`/`unclaimed` signals into "stuck"
  wakes.
- `detectUnclaimed` (`apps/server/src/ceo/detectors.ts:213`) reports any queued card with a non-ok workability verdict
  after 30 minutes. If the new wait is shown through workability, this detector must skip it, or Ada hears about it at
  30 minutes instead of at the threshold.
- The rejection storm (`apps/server/src/platform-team/detectors.ts:220`) counts `shifts` rows with `outcome='rejected'`.
  Test deploy is a server stage and starts no shift, so a wait creates no shift rejection. GWP-674 deals with the
  shift-limit side (`busy`).
- The web already renders `workability.reason` on the board (`BoardView.tsx:210`, `WorkabilityWarning`) and on the card
  page (`CardDetail.tsx:332`). A new reason text shows up without new components.

## 3. Options

| | A. Text match only (add "already runs" to the regex) | B. Runner code only | C. Code from the runner, plus a server count that matches the runner and a wait record (recommended) |
|---|---|---|---|
| Server decides on a code | no | yes | yes |
| Stops the incident path (refusal → failed → Desk) | partly, and fragile | yes | yes |
| Stops most runner refusals happening at all | no | no | yes: `stopping` rows count on the server too |
| Visible wait, queue order, Ada alert, stale slots | no | no | yes |
| Old runners | unchanged | unchanged | unchanged (no code means today's path); they also refuse less often |

A and B fix only the symptom. C is the requested behaviour.

## 4. Recommendation and design (option C)

### 4.1 Shared (`packages/shared`)

- `src/runs/types.ts`: `export const ENV_LIMIT_CODE = 'env_limit' as const;` This is the single definition of the
  environment-limit code. GWP-674 keeps the shift-limit code (`busy`) and may list both in one "limit refusal" set; this
  card does not change `STORM_EXEMPT_REJECTION_CODES`.
- Add `'env_limit'` to `RUN_STOP_CAUSES` with `END_REASON_FOR.env_limit = 'stopped'`. This is server bookkeeping only and
  is never sent to a runner.
- `src/protocol/runner.ts`, next to `RunStartPayloadSchema`: add the answer schema.
  ```ts
  /** The runner's answer to `run.start` (and `run.restart`). `code` is additive: an older runner sends text only. */
  export const RunStartAnswerSchema = z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    code: z.string().max(40).optional(),            // ENV_LIMIT_CODE today; unknown codes are ignored
    live: z.number().int().min(0).optional(),
    limit: z.number().int().min(0).optional(),
    liveEnvIds: z.array(z.uuid()).max(50).optional(),
  });
  export type RunStartAnswer = z.infer<typeof RunStartAnswerSchema>;
  ```
  `code` is a plain string, not an enum, so that a newer runner's code never makes an older server's parsing fail.
- `src/runs/integration.ts` `IntegrationTestsSchema`: add
  `envWaitAlertMin: z.number().int().min(10).max(1440).default(DEFAULT_ENV_WAIT_ALERT_MIN)` with
  `DEFAULT_ENV_WAIT_ALERT_MIN = 120`. This is the configurable threshold. It is a project setting stored in jsonb, so it
  needs no migration.
- `src/reporter/index.ts`: add `'env_wait'` to `SignalKind`, with `SIGNAL_LABEL.env_wait = 'Waiting for a test environment'`.
- `src/api/board.ts` `WorkabilitySchema`: add an optional `envWait` field:
  `{ since: IsoTime, workstation: string, live: number, limit: number, holders: string[] }`.
- `src/events/devops.ts` `DevOpsCancelSource`: add `'system'` (used in 4.4). Add a `PLACE` entry for it in
  `devops-cancel.ts`.

### 4.2 Runner (`apps/runner/src/runs/manager.ts`)

One private helper replaces both texts (line 446 in `startEnv` and line 1126 in the `restart` revive):

```ts
private limitRefusal(): RunStartAnswer {
  const live = [...this.envs.values()].filter(isLiveEnv);
  const limit = this.deps.maxEnvironments();
  return {
    ok: false,
    error: `this workstation already runs ${live.length} environment${live.length === 1 ? '' : 's'} (limit ${limit}); stop one first`,
    code: ENV_LIMIT_CODE,
    live: live.length,
    limit,
    liveEnvIds: live.map((e) => e.envId).slice(0, 50),
  };
}
```

`startEnv` and `restart` return `Promise<RunStartAnswer>`. Every other failure (no clone, unknown branch, worktree error,
prepare failure) keeps today's `{ ok: false, error }` with no code. Update the comment at `runner.ts:7029`.

### 4.3 Server: the count, the wait record and queue order (`apps/server/src/commands/test-environments.ts`)

**Migration** `apps/server/migrations/3075_test_env_waits.sql` (use the next free number):

```sql
-- A card that waits for a free test environment on its workstation (the limit is reached). One row per card while it
-- waits; `since` is the start of this wait (queue order, the long-wait report). `env_id`: a start sent to the runner and
-- not answered yet. Deleted when the runner accepts a start or the card no longer waits.
CREATE TABLE IF NOT EXISTS test_env_waits (
  card_id        uuid PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  workstation_id uuid NOT NULL,
  since          timestamptz NOT NULL,
  live           int NOT NULL,
  env_limit      int NOT NULL,
  env_id         uuid,
  updated_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS test_env_waits_ws ON test_env_waits (workstation_id, since);
-- The runner refused a start because it was full: the server holds starts until an environment there ends.
ALTER TABLE workstation_capabilities ADD COLUMN IF NOT EXISTS env_full_at timestamptz;
```

Check the test helpers that truncate tables, and add `test_env_waits` there if they list tables.

**`startTestRunIn`**: change the return type to `... | Skip`, where
`type Skip = { skip: string; code?: typeof ENV_LIMIT_CODE; live?: number; limit?: number }`. Replace the count at
lines 204-209 with `envSlotsIn(ctx, tx, ws.id, caps, card)`:

1. **Free stale slots first** (requirement 6): call `pastPurpose(ctx, tx, { workstationId: ws.id })` for **all projects**
   on this workstation. Stop the rows whose cause is `card_left_test`, `shift_ended`, `verdict` (after the keep time) or
   `ttl` with `requestStopIn(..., d.cause)`, after `stillPastPurpose` (`runs.ts:1915`, export it), the same way `sweepPastPurposeIn` does. Never stop
   a row whose card is claimed and has no verdict; `pastPurpose` already leaves those out. Keep the existing
   project-scoped `sweepPastPurposeIn` call.
2. **Count as the runner counts**: `live = count(*) WHERE workstation_id=$1 AND state NOT IN ('stopped','failed')`,
   without the `stop_requested_at IS NULL` filter. An environment that is being stopped keeps its slot until its
   `stopped` report arrives. That report triggers the dispatcher (`runs.ts:1411`), and the next pass starts the waiting
   card. A stop the server gave up on becomes `failed` through the existing timeout (`runs.ts:1606`), so a stuck stop
   never holds a slot forever.
3. **Runner said full**: `runnerFull = caps.envFullAt && caps.envFullAt > now - 10 min && NOT EXISTS (an environment on
   this workstation with stopped_at > env_full_at AND stop_cause IS DISTINCT FROM 'env_limit')`. Return `envFullAt` from
   `capsOf`. The 10-minute cap is a safety net for a slot the server cannot see freeing. It means at most one retry per
   10 minutes for each workstation, which is not a busy loop.
4. **Queue order** (requirement 4): `ahead = count(*) FROM test_env_waits w JOIN cards c ON c.id=w.card_id WHERE
   w.workstation_id=$1 AND w.card_id <> $card AND w.env_id IS NULL AND c.status='queued' AND c.claim_id IS NULL AND
   w.since < COALESCE(<this card's since>, now)`.
5. If `runnerFull || live + ahead >= caps.max`: upsert the wait row (`since` kept when the row exists, `env_id=NULL`,
   `live`, `env_limit = caps.max`). When the row is new, append one card thread message: "`<ref>` waits for a free test
   environment: `<ws>` runs `<live>` of `<limit>` (`<holders>`). It starts by itself when one stops." Then return
   `{ skip: 'the workstation runs its maximum number of environments', code: ENV_LIMIT_CODE, live, limit }`.

When a start goes ahead: `UPDATE test_env_waits SET env_id=<envId>` for the card (the row stays until the runner
accepts, so `since` survives a runner refusal). When `startTestRunIn` skips for any other reason after the limit check,
delete the card's wait row: the card now waits for something else and must not hold its place in the queue.

`holders`: `SELECT e.purpose, c.ref, p.key FROM run_environments e LEFT JOIN cards c ... JOIN projects p ... WHERE
e.workstation_id=$1 AND state NOT IN ('stopped','failed') ORDER BY e.created_at`. Each holder is shown as the card ref, or
"a manual run of `<project key>`".

**`testDeployPass`**: right after `startTestRunIn`, add `if ('skip' in started && started.code === ENV_LIMIT_CODE) return
null;`. Remove `maximum number` from the regex. The other skip texts keep today's behaviour; turning them into codes is
not part of this card. No Desk item, no DevOps request and no attempt count happen on this path.

**`provisionPass`** (classic flow) calls the same `startTestRunIn`, so it gets the same wait row, queue order and report.
It needs no change of its own.

**`testEnvironmentPass`**: first, `pruneEnvWaits(ctx)` deletes wait rows whose card is no longer `queued` and unclaimed
at a stage with `environment: 'project'`, and rows whose `env_id` points at a row in a final state (the start failed for a
real reason). Then the existing steps run in the same order.

### 4.4 Server: a refusal from the runner (`applyRunStartResult`, `runs.ts:1491`)

```ts
const answer = RunStartAnswerSchema.safeParse(result).data;
if (ok && answer?.ok !== false) { await envWaitAcceptedIn(ctx, String(payload.envId)); return; } // deletes the wait row
if (answer?.code === ENV_LIMIT_CODE && (await applyEnvLimitRefusal(ctx, workstationId, String(payload.envId), answer)))
  return;
// else: today's path unchanged (older runner, manual environment, any other refusal)
```

`applyEnvLimitRefusal` lives in `test-environments.ts`. Within one append transaction it:

1. Locks the environment. It returns `false` (today's path) unless `purpose='test'`, the row has a `card_id` and the row
   is not final. A manual start keeps today's message to the user.
2. Ends the row as a non-failure: `state='stopped', stopped_at=now, stop_reason='stopped', stop_cause='env_limit',
   failure_handled=true, last_error=<text>`, and appends `RunEnvironmentEnded { reason: 'stopped', detail }`.
   `handleFailedEnvironments` reads only `state='failed'`, so it never sees this row: no Desk item, no
   `TestEnvironmentParked`, no `env_parks` increment.
3. If the row has an open DevOps request (no saved plan), closes it with `cancelDevopsRequestIn(..., { kind: 'system',
   name: 'the server' }, 'system', { reason: 'no_longer_needed', note: 'the workstation had no free test environment;
   the card waits and starts again by itself' })`. This ends a shift that had already started. Add an option
   `cardNote: false` so the card thread does not get a second line; the wait message already explains it.
4. `UPDATE workstation_capabilities SET env_full_at=now` and, when `answer.limit` is set, `max_run_environments =
   answer.limit` (the runner's setting is the truth).
5. Upserts the card's wait row (`since` kept, `env_id=NULL`, `live`/`env_limit` from the answer). If the row is new,
   appends the card message from 4.3.
6. **Stale slots the runner still counts**: for each id in `answer.liveEnvIds` whose server row exists and is final
   (`stopped`/`failed`), it sends `run.stop { envId, reason: 'stopped' }`. The runner's `stop` handles an environment
   that is already ending. Ids the server does not know are logged and not stopped. An id whose row is live is never
   touched.
7. After commit: `deliver`, `browser.runChanged`. It does not trigger the dispatcher; the `stopped` reports of the
   environments that end do that.

`stopCauseText` (`packages/shared/src/runs/types.ts:172`) gets a text for `env_limit`: "the workstation already ran its limit of environments; the
card waits for a free one". With that, the run list and the request thread show it correctly.

### 4.5 Visible state (`apps/server/src/queries/workability.ts`)

At the top of `cardWorkability`, load the wait rows (with `env_id IS NULL`) and the holders for the open cards in one
query. In the loop, **before** the `stage.kind !== 'agent'` `continue` at line 121, add:

```ts
const w = waits.get(c.id);
if (w) { out.set(c.id, { ok: false, level: 'waiting',
  reason: `Waits for a free test environment: ${w.wsName} runs ${w.live} of ${w.limit} (${nameList(w.holders)}). It starts by itself when one stops.`,
  envWait: { since: iso(w.since), workstation: w.wsName, live: w.live, limit: w.limit, holders: w.holders } }); continue; }
```

This covers the Test deploy (server) stage and the classic tester stage. Board and card page render it as they render
other waits today. No new web component is needed. A web test checks that `WorkabilityWarning` shows the text for a
card with `envWait`.

`detectUnclaimed` (`ceo/detectors.ts:228`): change it to `if (!v || v.ok || v.waitsFor?.length || v.envWait) continue;`
so that the 30-minute "unclaimed" report never fires for this wait.

### 4.6 Long-wait report to Ada (`apps/server/src/ceo/detectors.ts`)

Add `detectEnvWaits(db, now)` to `detectAll`:

```sql
SELECT w.card_id, w.since, w.live, w.env_limit, ws.name AS ws_name, c.ref, c.title, c.org_id, c.project_id, p.key,
       COALESCE((p.integration_tests->>'envWaitAlertMin')::int, 120) AS alert_min
  FROM test_env_waits w JOIN cards c ON c.id = w.card_id JOIN projects p ON p.id = c.project_id
  JOIN workstations ws ON ws.id = w.workstation_id
 WHERE c.status = 'queued' AND p.status = 'active'
   AND w.since <= $1 - make_interval(mins => COALESCE((p.integration_tests->>'envWaitAlertMin')::int, 120))
```

Each row becomes one `Detected`:
- `kind: 'env_wait'`, `urgency: 'normal'`, `count: 1`;
- `fingerprint: env_wait:card:<cardId>:<since epoch ms>`: one signal per wait. A new wait has a new `since` and so gives a
  new report. The signal resolves by itself when the row is gone;
- `subject`: `title` = "`<ref>` has waited more than `<threshold>` for a free test environment on `<ws>`", with `cardId`,
  `cardRef` and `projectKey`. Keep `subject` constant during the wait, because a changed subject produces a
  `BaSignalUpdated`;
- `evidence: { since, waitedMinutes, workstation, live, limit, holders }`: how long it has waited and who holds the
  environments. Evidence changes do not update the signal.

`ba_signals` is the record of "already reported". It is in the database, so after a restart the same fingerprint finds
its row and does not raise again. In `operator.ts:517`, add `'env_wait'` to the kinds that become a `stuck` Found
(`key: stuck:env_wait:<fingerprint>`, not urgent). Add the kind to `apps/web/src/components/ceo/ReportingTab.tsx` and
`BaNote.tsx` next to `blocked`/`unclaimed`. The CEO `urgentSignals` setting is a plain string list
(`packages/shared/src/ceo/settings.ts:89`), so it accepts the new kind with no change; it is not urgent by default.

### 4.7 What does not change

- Every other start failure: the runner sends no code, so it follows today's path (failed row, then
  `handleFailedEnvironments`: Desk item or park with DevOps request, attempt counted).
- `testing.ts` `environmentNotReadyEvents` / `runProblemEvents`: these are tester shift rejections. A waiting card has no
  environment, so its tester is never offered the card (`env_ready`), and these paths are not reached. Do not edit them.
  Add a regression test that an `env_limit` row is not picked by `handleFailedEnvironments`.
- `devops.ts`: no change. The precheck returns before `createDevOpsRequestIn`. In the runner-refusal race the existing
  request is closed (4.4 step 3).
- Manual starts (`startRunIn`, `runs.ts:647`) keep their 409 `run_cap`. A manual environment the runner refuses keeps
  today's message.
- Rejection storm: no shift is created, so nothing is counted. `scanRejectionStorms` is not edited here; GWP-674 changes
  it.

## 5. Risks

- **A stopping environment now holds its slot on the server.** A card that waits behind a sweep now starts one stop
  report later than before (seconds). This is deliberate: the runner counts it too. A stuck stop is ended by the existing
  stop timeout.
- **Wait rows that are not cleaned up would block a workstation's queue.** They are pruned every pass (4.3). The `ahead`
  count joins `cards` and counts only rows with `env_id IS NULL`. A skip for another reason deletes the row.
- **The runner refusal race still files a DevOps request for an instant** when no plan exists. It is closed at once with
  source `system`. The test asserts that no open request is left and that no Desk item exists.
- **Event schema change**: adding `'system'` to `DevOpsCancelSource` and `'env_wait'` to `SignalKind` is additive. Check
  every `Record<...>` over these enums (the web labels) so that the type check passes.
- **Size**: about 400-600 changed lines across runner, shared, server (5 files + migration), Ada and web. Recorded as
  large.

## 6. Acceptance criteria → design → tests

| AC | Design | Test (file) |
|---|---|---|
| Limit 1, two cards: second waits, shows the status, starts by itself, nothing on the Desk / no DevOps / no attempt | 4.3 count + wait row, 4.5 reason, dispatcher trigger on `stopped` | `apps/server/test/test-env-limit-wait.test.ts` (new): two lean cards in Test deploy, `max_run_environments=1`; pass → card 2 has a wait row and workability text; no `desk_items`, no `devops_requests` for card 2, `env_parks` 0; report card 1's env `stopped` → pass → card 2 gets `run.start` |
| Runner reports its own code; server recognises it with changed/empty text | 4.1 schema, 4.2 helper, 4.4 `applyEnvLimitRefusal` | runner: `apps/runner/test/runs.test.ts` (limit reached → `code: 'env_limit'`, `live`, `limit`, `liveEnvIds`; below the limit starts; a missing clone keeps its error without a code); server: `applyRunStartResult` with `{ ok:false, error:'', code:'env_limit' }` and with a different text → handled as a wait |
| A real fault still raises Desk + DevOps + attempt | 4.4 falls through without a code | same server file: refusal without a code (and a `failed` status for a container fault) → `TestEnvironmentParked` / hard stop as today; also an old-runner case (text only, limit wording) → today's path |
| A stale environment is stopped first, and the waiter takes the slot | 4.3 step 1, 4.4 step 6 | live env of a cancelled card on the same workstation (another project) → `run.stop` sent, card waits; `stopped` → card starts. Runner `liveEnvIds` with a final row → `run.stop` sent; a live row → not |
| Long wait reported to Ada once | 4.6 | `apps/server/test/ceo-env-wait-signal.test.ts` (new) or the existing ceo signal tests: `envWaitAlertMin=10`, move the clock, run `sweep` three times → exactly one `BaSignalRaised` of kind `env_wait`; build a new `SignalSweep` (restart) → still one; end the wait then start a new one → a second signal; `detectUnclaimed` returns nothing for the card |
| Queue order, never more than the free slots | 4.3 step 4 | three waiting cards, limit 1; free the slot three times → they start in `since` order, one per freed slot, never two live |
| No shift rejection, no storm | 4.7 | after many waiting passes: no `shifts` row with `outcome='rejected'` for these cards; `scanRejectionStorms` result 0 |

Extend `apps/server/test/code-v6-deploy.test.ts` only if the new file cannot reuse its fixtures. Run the runner tests in
`apps/runner/test/run-queue.test.ts` and `run-teardown.test.ts` again; they must still pass. Web:
`apps/web/src/test/workability.test.tsx` gets a case for `envWait`. No existing E2E spec changes; the manual check on a
workstation with the limit at 1 is left to the tester.

## 7. Files

- `packages/shared/src/runs/types.ts`, `src/runs/integration.ts`, `src/protocol/runner.ts`, `src/reporter/index.ts`,
  `src/api/board.ts`, `src/events/devops.ts` (`stopCauseText` in `src/runs/types.ts`)
- `apps/runner/src/runs/manager.ts`, `apps/runner/src/runner.ts` (comment only)
- `apps/server/migrations/3075_test_env_waits.sql`
- `apps/server/src/commands/test-environments.ts` (main change), `runs.ts` (`capsOf`, `applyRunStartResult`, export
  `stillPastPurpose`), `devops-cancel.ts` (`system` source, `cardNote` option)
- `apps/server/src/queries/workability.ts`, `apps/server/src/ceo/detectors.ts`, `apps/server/src/ceo/operator.ts`
- `apps/web/src/components/ceo/ReportingTab.tsx`, `apps/web/src/components/BaNote.tsx` (kind lists); optionally the
  Integration tests settings form for `envWaitAlertMin`
