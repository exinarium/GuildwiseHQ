# Backlog triage: one weekly sweep per organization at a time

Server only (`apps/server`). No schema change, no new scheduler, no web or runner change.

## Question

The weekly backlog sweep starts a triage run for every project with 15 or more untriaged open items, all in the same
operator pass. On the first start after an update (and every week after), an organization with several large projects
gets several sweep runs at once. Where is that decided, how is a sweep told apart from a release triage, what marks a run
as finished, and how do we allow only one running sweep per organization, so that a failed run never blocks the queue?

## Findings

### Where the decision is made

- `operatorStep` (`apps/server/src/ceo/operator.ts:100`) runs once per organization every `OPERATOR.intervalMinutes` (5).
  `takePass` makes sure that only one pass per organization runs in that window. The signals sweep
  (`services.signals.run()`) calls it.
- `operatorPass` (`operator.ts:120`) calls `detectOperatorConditions`. Its last block (`operator.ts:388-401`) turns every
  `TriageRunInput` from `detectTriageNeeds` into a `release_backlog` condition with key `backlog:<runKey>`.
- `detectTriageNeeds` (`apps/server/src/ceo/backlog-triage.ts:76`) returns three groups in this order:
  1. every open run of the organization (`backlog_triage_runs.completed_at IS NULL`, any trigger, oldest first). These
     continue on every pass.
  2. new release triages: a tagged or published release newer than the `3066_backlog_triage.sql` install time (GWP-479),
     30 minutes quiet, and not triaged yet.
  3. **new sweeps** (`backlog-triage.ts:131-150`): every active project with at least `TRIAGE.untriagedThreshold` (15)
     open items with `triage_verdict IS NULL`, and no triage run of any trigger started in the last `TRIAGE.sweepDays`
     (7) days. The query has no `ORDER BY` and no limit. **This is where the burst comes from.**
- `operatorGate` always answers `act` for `release_backlog` (`packages/shared/src/ceo/operator.ts:73`). So every
  condition reaches `carryOut`, which calls `runBacklogTriage` (`operator.ts:486`). The only limit is
  `OPERATOR.maxActsPerPass` = 5, so up to 5 sweeps can start in one pass, then the rest start on the next pass. Nothing
  stops them from running in parallel.

### Sweep or release triage

`backlog_triage_runs.trigger` (migration `3066_backlog_triage.sql`, CHECK `release|sweep|asked`) holds the kind.
`runBacklogTriage` writes it in its first statement (`INSERT … ON CONFLICT (run_key) DO NOTHING`). Sweep run keys are
`sweep:<projectId>:<yyyy-mm-dd>` and release run keys are `release:<shipId>`. No schema change is needed to tell them
apart.

### What marks a run as finished

- A run counts as finished only when `completed_at` is set. That happens at the end of `runBacklogTriage` when every
  open item has a verdict in this run and no verdict is `pending`.
- `backlog_triage_runs` has **no failed or cancelled state**. Nothing else ever sets `completed_at`. Apart from the tests,
  the table is used only in `backlog-triage.ts`. Nothing reads `counts` (it is only written).
- The operator log row (`ceo_operator_log`, `operator-log.ts`) follows the run. Its key stays live while the run is open.
  `closeCleared` closes it on the first pass after the run leaves the open list. The log is not a reliable "in progress"
  source: the row can be closed while the run row is still open (see the trap below), and the run table is the source of
  truth.

### Traps

1. **Throwing runs.** If `runBacklogTriage` throws (a DB error, a bug in an item's facts), the exception goes through
   `carryOut` and `operatorPass` and is only caught in `operatorStep` ("operator pass failed"). If the run row was already
   inserted, it stays open, so `detectTriageNeeds` lists it again on every pass. A run that fails every time would then
   hold a "one open sweep" slot forever. It also ends the whole pass early: `closeCleared` does not run, and release
   triages listed after it in `found` do not start. If it throws before the insert, there is no row, so the project is
   due again on the next pass. If that project is always picked first, the queue is blocked.
2. **Cancelled runs.** A project can be archived (`projects.status` is `active|archived`) while its sweep is open. The
   open-run query does not filter on project status, so the run continues, or never ends.
3. **Open runs from before the deploy.** On the first start after this change, a database may already hold several open
   sweeps from the old code. They simply continue. With the new rule no new sweep starts until all of them are finished,
   which is the right behaviour.
4. **GWP-479 lives only on the release path** (the `schema_migrations.applied_at` filter). The sweep path never had a
   first-start rule. Its only protection on the first start is the throttle this card adds. GWP-479 stays untouched.

## Options

| | How a slot is held | Failure / cancel | Schema | Verdict |
|---|---|---|---|---|
| A. Count open sweep rows, end failed or cancelled runs explicitly | an open `trigger='sweep'` row of the organization | catch the error in `carryOut` for sweeps and set `completed_at` with `counts.ended='failed'`; an archived project's sweep is set to `ended='cancelled'` | none | **recommended** |
| B. Count open sweep rows that started in the last N hours | the same, with a time limit | a stale run releases the slot after N hours | none | a long but healthy run (hourly action limit, many drops) loses its slot and a second sweep starts; a broken run is still retried every pass and still ends the pass early |
| C. Read the slot from `ceo_operator_log` (open `release_backlog` row whose key starts with `backlog:sweep:`) | an open log row | a throw writes no row | none | the log row and the run can disagree (a skipped row, a throw before `insertRow`); two sources of truth |
| D. New `ended`/`status` column on `backlog_triage_runs` | open row with `status='running'` | explicit | additive migration | cleaner to read, but the card prefers no schema change, and `counts` (jsonb, never read) can carry the end reason |

Option A uses the run table as the only source of truth and needs no new state. It closes trap 1 for sweeps: the
organization's queue moves on, and the rest of the pass keeps running.

## Design (option A)

### 1. Pick at most one new sweep per organization (`backlog-triage.ts`, `detectTriageNeeds`)

- After the open-run loop: `const sweeping = open.some((r) => r.trigger === 'sweep');`. Only `sweep` runs count. A
  `release` or `asked` run never holds the slot.
- Give the sweep query a stable order and keep the threshold and the due rule as they are:

```sql
SELECT p.id, p.key, count(*)::int AS n,
       (SELECT max(t.started_at) FROM backlog_triage_runs t WHERE t.project_id = p.id) AS last_at
  FROM projects p JOIN backlog_items b ON b.project_id = p.id AND b.status='open' AND b.triage_verdict IS NULL
 WHERE p.org_id=$1 AND p.status='active'
   AND NOT EXISTS (SELECT 1 FROM backlog_triage_runs t WHERE t.project_id = p.id AND t.started_at > $2)
 GROUP BY p.id, p.key HAVING count(*) >= $3
 ORDER BY last_at ASC NULLS FIRST, n DESC, p.key ASC
```

- Loop: `if (sweeping) skip the whole group`. Otherwise push the **first** row whose project is not in `taken`, then
  `break`. A project already taken by an open or new release run is skipped, and the next one is used.
- **Start order (document it in the JSDoc and in the test name):** the project that has waited longest first, meaning
  never triaged, then the oldest last triage run of any trigger. Then the project with the most untriaged open items.
  Then the project key (A to Z). "Any trigger" matches the due rule, which already counts any run in the last 7 days. A
  release triage also triages the backlog.
- Why waiting projects are not dropped and none runs twice: a waiting project has no run row, so it stays due. As soon
  as its run starts, `NOT EXISTS … started_at > weekAgo` keeps it out for 7 days. This also holds for a failed or
  cancelled run, because the row keeps its `started_at`.
- Update the function's JSDoc ("…and at most one sweep per organization at a time").

### 2. End a failed sweep (`operator.ts` `carryOut`, helper in `backlog-triage.ts`)

New exported helper in `backlog-triage.ts`:

```ts
/** Ends a sweep that cannot finish (failed or cancelled): the organization's next sweep may start on a later pass. */
export async function endTriageRun(db: Queryable, run: TriageRunInput, level: string,
  ended: 'failed' | 'cancelled', now: Date): Promise<void> {
  await exec(db,
    `INSERT INTO backlog_triage_runs (run_key, org_id, project_id, trigger, level, started_at, completed_at, counts)
     VALUES ($1,$2,$3,$4,$5,$6,$6,jsonb_build_object('ended',$7::text))
     ON CONFLICT (run_key) DO UPDATE SET completed_at=EXCLUDED.completed_at,
       counts = backlog_triage_runs.counts || EXCLUDED.counts`,
    [run.runKey, run.orgId, run.projectId, run.trigger, level, now, ended]);
}
```

The upsert also covers a throw that happened before the run row was inserted. The project then has a started run and is
not picked again this week, so it cannot block the queue.

In `carryOut`, wrap only the triage branch:

```ts
if (f.triage) {
  let t: TriageRunResult;
  try {
    t = await runBacklogTriage(ctx, ceo, f.triage, now);
  } catch (err) {
    if (f.triage.trigger !== 'sweep') throw err; // release and asked triage: unchanged
    ctx.log.error({ err, orgId: ceo.orgId, runKey: f.triage.runKey }, 'backlog sweep failed');
    await endTriageRun(ctx.pool, f.triage, level, 'failed', now);
    return { ...base, verdict: 'act', outcome: 'failed',
      did: 'Started a backlog sweep; it stopped on an error', why: (err as Error).message?.slice(0, 300) };
  }
  return { ...base, verdict: 'act', outcome: t.complete ? 'acted' : 'in_progress', did: t.did };
}
```

- Release triage keeps its path exactly as it is (requirement 7, and the card's constraints), including its rethrow.
- On this pass the key is still in `found`, so the log row stays open with outcome `failed` (`operatorLine` prints
  "Tried: …"). On the next pass the run is no longer listed, `closeCleared` closes the row, and the next project is
  picked.
- `outcome: 'failed'` counts as neither `acted` nor `woke` in `operatorPass`. That is fine.

### 3. End a cancelled sweep (`backlog-triage.ts`, start of `runBacklogTriage`)

"Cancelled" means the project is no longer active (archived) while its sweep is open. At the top of `runBacklogTriage`,
before the INSERT:

```ts
if (run.trigger === 'sweep' && !(await one(db, `SELECT 1 FROM projects WHERE id=$1 AND status='active'`, [run.projectId]))) {
  await endTriageRun(db, run, level, 'cancelled', now);
  return { complete: true, did: 'Stopped the backlog sweep: the project is no longer active.', counts: {} };
}
```

The slot is free from the next pass on. Only sweeps are affected. Release runs on an archived project keep their old
behaviour; that is out of scope, see the follow-up below.

### 4. Nothing else changes

- `operatorPass`, `ORDER`, `operatorGate`, `closeCleared`, the operator-log schema: unchanged.
- `packages/shared/src/backlog/triage.ts` (threshold 15, `sweepDays`, `triageVerdict`, `triageGate`): unchanged.
- The release path in `detectTriageNeeds` (GWP-479 cutoff, 30 minutes quiet, `last_at`): unchanged.
- No migration. `counts.ended` is new data in an existing jsonb column that nothing reads.

### Data model

`backlog_triage_runs` as it is.
- Slot held: a row with `org_id = X`, `trigger = 'sweep'` and `completed_at IS NULL`.
- Run finished: `completed_at` is set. `counts.ended` is `'failed'` or `'cancelled'` when the run did not complete
  normally, and absent when it completed normally.

### Risks

- **Slower first week for big organizations.** With N large projects, the sweeps follow one after the other. A run
  usually completes in 1 or 2 passes of 5 minutes (`TRIAGE.maxActsPerPass` 10, plus the hourly action limit). 10
  projects therefore take well under a day, and the 7-day window is not at risk.
- **A long healthy run holds the slot.** A sweep held back by the hourly action limit keeps the organization's slot until
  it completes. This is intended ("the next one only when it is finished").
- **Transient failure.** A sweep that fails on a DB hiccup is ended, and that project waits until next week's sweep.
  This is accepted: the requirements say a failed run counts as finished, and a retry loop could block the queue.
- **Throws from release triage** still end the organization's pass early. This is pre-existing and left unchanged by the
  card's constraint. Suggested as a backlog follow-up.

## Acceptance criteria → design → test

New sibling test file `apps/server/test/ceo-operator-sweep-queue.test.ts`. It uses the same helpers as
`ceo-operator-backlog.test.ts` (`createWorld`, `appoint`, `keepOnline`, `q`, `pass`), level `check_ins`. Extra projects
are created with `POST /api/projects` (as in `backlog-triage-cutoff.test.ts`), and items are inserted as in the `item()`
helper of `ceo-operator-backlog.test.ts`, with distinct titles so that no item is a duplicate. Helper:
`sweeps = () => q("SELECT project_id, started_at, completed_at, counts FROM backlog_triage_runs WHERE org_id=$1 AND trigger='sweep' ORDER BY started_at")`.

| AC | Design | Test |
|---|---|---|
| 1. five large projects → exactly one sweep | §1: `sweeping` check plus first row only | five projects with 15+ items each, with untriaged counts chosen so the order is known (for example 19, 18, 17, 17, 16, so that the key tie-break is also used). One `pass(6)` → `sweeps()` has length 1, and it is the expected first project. |
| 2. no other sweep while one is in progress | §1 | Keep the first run open: after the pass that starts it, `UPDATE backlog_triage_runs SET completed_at=NULL WHERE run_key=…` (the run then completes again on the next pass, but that pass's detection still sees it as open). Assert that `detectTriageNeeds(pool, org, now)` has one `sweep` need (the open run), then `pass()`, then `sweeps()` still has length 1. |
| 3. next project after it finishes, all five once, in order | §1 order, `NOT EXISTS` due rule | Loop `pass()` until 5 sweeps exist (bounded, at most 20 passes). Assert that the project order equals the documented rule, that each project id appears exactly once, and that at no point were two sweeps open together (check `sweeps()` after every pass: open count ≤ 1). Run 3 more passes and assert still 5. |
| 4. failed or cancelled run frees the slot | §2, §3 | **Failed:** `vi.mock('@aom/shared', async (orig) => { const real = await orig(); return { ...real, triageVerdict: (item, now) => { if (failOn.has(item.title)) throw new Error('boom'); return real.triageVerdict(item, now); } }; })`. Use a module-level `failOn` set, filled with one item title of the chosen project, so it throws only there. This is a leaf module, so there is no import cycle; do not mock `backlog-triage.ts` itself, which has a cycle with `operator.ts`. Pass → the run is ended with `counts.ended='failed'` and the log row is `failed`. Next pass → the next project's sweep starts. Later passes → the failed project is not swept again. **Cancelled:** archive the project of an open sweep (`UPDATE projects SET status='archived'`) → pass → `counts.ended='cancelled'`; next pass → the next project starts. |
| 5. release triage is not throttled and takes no slot | §1 counts only `sweep`; release block unchanged | With a sweep open (reopen trick from AC 2) in project P1, tag a release on a different project P2 that has open items (the `tagRelease` pattern, `pass(31)`) → a `release:` run for P2 is started on that same pass, and no new sweep starts. |
| 6. organizations are independent | query scoped by `org_id` | A second organization: `w.t.userSession(uniqueEmail('other'))` (`uniqueEmail` from `helpers/app.ts`; the user id is the org id, as in `project-delete-chats.test.ts`), with a project and 15 items inserted directly. With the first organization's sweep open, `detectTriageNeeds(pool, other, now)` returns one new sweep for it, and the first organization's needs hold no new sweep. Detection level is enough here: the operator pass only adds per-organization `takePass`. |
| 7. first start: no old-release triage, at most one sweep per organization | §1; GWP-479 untouched | Old releases (dated before `schema_migrations.applied_at` of `TRIAGE_INSTALL_MIGRATION`) on two large projects → first pass → no `release` run, exactly one `sweep` run. `backlog-triage-cutoff.test.ts` must still pass unchanged. |
| 8. threshold and verdicts unchanged | shared rules untouched | A project with 14 untriaged items is never swept, even when the slot is free. The verdicts in the swept project are the same as before (for example, assert one known `next_batch` and one `park` item, as the existing test does). The existing `ceo-operator-backlog.test.ts` passes unchanged. |
| 9. tests plus the server suite | — | `pnpm --filter ./apps/server typecheck` plus the unit suite. Run this file, `ceo-operator-backlog.test.ts` and `backlog-triage-cutoff.test.ts` at least. |

The backlog item "Backlog triage: limit first-deploy sweep runs" is delivered by this card. No code refers to it, and it
is linked and released through the card.

## Callers checked

- `detectTriageNeeds`: `detectOperatorConditions` (`operator.ts:389`) and `backlog-triage-cutoff.test.ts`. The cutoff
  test filters on `trigger === 'release'` only, and its sweeps stay possible: its projects have fewer than 15 items.
- `runBacklogTriage`: `carryOut` and `ceo-operator-backlog.test.ts` (`trigger: 'asked'`, not affected by §3, which
  applies only to sweeps).
- `backlog_triage_runs`: used only in `backlog-triage.ts` and the tests.

## Follow-up (not in this card)

A release triage that throws still ends the organization's operator pass early and is retried every pass. A run on an
archived project never ends. Suggested for the backlog. It changes the release path, which this card must not touch.
