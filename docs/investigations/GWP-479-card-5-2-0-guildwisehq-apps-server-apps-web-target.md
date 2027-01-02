# Backlog triage follow-ups: first-deploy volume and the Drop badge on reopened items

Two fixes to the backlog triage added in GWP-422 (design: `docs/investigations/GWP-422-ada-as-the-operator-3-3-backlog-triage-after-a-rel.md`).
Point 3 of the release backlog item (an E2E for the triage report) is not part of this change.

## 1. The questions

1. `detectTriageNeeds` (`apps/server/src/ceo/backlog-triage.ts:61`) starts a release triage for every project whose latest
   release is newer than its last release run. A project with no release run has `last_at = NULL`, so on the first
   operator pass after the feature lands, every active project with any old release and open items starts a run at once.
   Which durable, per-database cut-off should stop releases made before the feature was installed from ever counting?
2. A dropped item that is reopened still shows its triage badge (for example "Drop" / "Ada suggests: drop"). Where should
   the verdict be cleared so the API returns none and the Backlog page shows no badge?

## 2. Findings

### 2.1 Release detection today

The release branch of `detectTriageNeeds` (lines 85-113):

```sql
SELECT r.project_id, p.key,
       max(COALESCE(r.tagged_at, r.published_at)) AS at, ... ship_id, label, open_items,
       (SELECT max(t.release_at) FROM backlog_triage_runs t WHERE t.project_id = r.project_id AND t.trigger='release') AS last_at
  FROM release_ships r JOIN projects p ON p.id = r.project_id
 WHERE p.org_id=$1 AND p.status='active' AND r.status IN ('tagged','published')
   AND COALESCE(r.tagged_at, r.published_at) IS NOT NULL
 GROUP BY r.project_id, p.key
```

followed in JS by: skip if the project already has an open run, has no open items, the release is inside the 30-minute
quiet window, or `at <= last_at`. With `last_at` NULL nothing stops an old release.

- The only caller is `detectOperatorConditions` (`apps/server/src/ceo/operator.ts:389`), which turns every need into a
  `release_backlog` condition that `runBacklogTriage` carries out (`operator.ts:487`). No other code creates a
  `trigger: 'release'` run.
- `release_ships.tagged_at` / `published_at` are written by the release projection from the event's `createdAt`
  (`apps/server/src/projections/release.ts:136-150`): server time of the tag/publish, stable across a projection rebuild.
- The feature arrived with migration `apps/server/migrations/3066_backlog_triage.sql` (creates `backlog_triage_runs`,
  `backlog_triage_verdicts` and the `triage_*` columns). The migration runner (`apps/server/src/db/migrate.ts`) records
  every applied file in `schema_migrations (version, checksum, applied_at DEFAULT now())`, inside the same transaction as
  the file. `start.ts:34` runs `migrate()` on every boot, so every server database has that row.
- `schema_migrations` survives everything that empties tables: the projection rebuild truncates only `PROJECTION_TABLES`
  (it is not one), the simulation wipe skips it (`simulation/wipe.ts:19`), and the test helper `resetDb()` truncates
  every table **except** `schema_migrations` (`apps/server/test/helpers/db.ts:10-18`).
- `platform_settings` (the installation's key/value table) is emptied by `resetDb()` between test files, and so is any new
  marker table. A marker there would be missing in every server test, which makes the existing triage test
  (`apps/server/test/ceo-operator-backlog.test.ts`) depend on a fallback rule.

### 2.2 The sweep branch (not in scope, but the same symptom)

The sweep branch (lines 115-134) starts a `sweep` run for any active project with at least 15 open items without a
verdict and no run in the last 7 days. On a first deploy every project with a large backlog also starts a sweep at once.
The card limits the change to which releases trigger a run and forbids changing how triage works, so this design leaves
the sweep alone and files it as a backlog suggestion (see 7).

### 2.3 Reopen today

- `reopenBacklogItem` (`apps/server/src/commands/backlog.ts:420`) checks `assertManager`, requires `status='dropped'`, and
  appends `BacklogItemReopened` inside `withAppendTx`; the projection then runs in the same transaction, and the
  function returns `itemDto` of the re-read row.
- Its only caller is the CEO undo of a drop: `ceo/commands.ts:382` (`case 'backlog-reopen'`), the inverse recorded by
  `ceo/actions5.ts:143` when Ada (or a triage verdict acted through `backlog-update`) drops an item. There is no HTTP
  route that calls it directly; the web reaches it through `POST /ceo/actions/:id/undo` (`useUndoCeoAction`,
  `apps/web/src/api/queries/ceo.ts:120`, used by `components/ceo/UndoButton.tsx`).
- The projector `BacklogItemReopened` (`apps/server/src/projections/backlog.ts:93`) resets `status`, `dropped_by_card_*`,
  `drop_reason`, `dropped_by` but not `triage_verdict, triage_state, triage_reason, triage_why, triage_run_key,
  triage_label, triaged_at`.
- `itemDto` (`commands/backlog.ts:68`) returns `triage` whenever `triage_verdict` is set; the page
  (`apps/web/src/pages/Backlog.tsx:489`) shows the `backlog-triage` badge for every open item with a verdict other than
  `release_now`. So the reopened (now open) item shows "Drop" or "Ada suggests: drop".
- The run itself never reads the item columns to decide what to triage: it reads `backlog_triage_verdicts` per run key
  (`backlog-triage.ts:376, 443`), and the history (`previous`, the `repeat_open` rule) also comes from that table. The
  sweep count reads `backlog_items.triage_verdict IS NULL` (`backlog-triage.ts:119`).
- Live refresh: every event on a `backlog-*` stream invalidates `['backlog']` and `['card']` in the web client
  (`apps/web/src/ws/invalidate.ts:67`). The undo mutation itself invalidates `ceo`, `desk`, `board`, `card`, `agents`,
  not `backlog`.

## 3. Options for the cut-off (point 1)

| Option | Durable per DB | Survives rebuild / wipe / test reset | New migration | Notes |
| --- | --- | --- | --- | --- |
| A. `schema_migrations.applied_at` of `3066_backlog_triage.sql` | yes, written once with the feature | yes (never truncated) | no | Exactly "when the feature was installed on this database". Runtime reads a bookkeeping table (one indexed row). |
| B. New migration seeds `platform_settings['backlog_triage.since']` (from 3066's `applied_at`, else `now()`) | yes | rebuild/wipe yes; **test reset no** | yes | Explicit, but every server test runs without the row, so a fallback rule decides the existing tests. Two sources of truth. |
| C. New table / column holding the install time | yes | **test reset no** | yes | Same problem as B, more schema. |
| D. Process start time / first operator pass | no | n/a | no | Forbidden by the card (a restart moves it). |

A lazy "insert `now()` on first detection" fallback for B/C reintroduces process-time behaviour (the first pass after a
reset or restore picks the cut-off) and makes the existing triage test order-dependent. Option A has no missing-row case
on a migrated database and needs no data migration, so it cannot lose or change existing runs and verdicts.

**Recommendation: option A.** On databases that already applied 3066 (development), the cut-off is the moment the
feature landed there; runs already started keep going (they are in the "open runs" branch, which is unchanged), and
releases made since then still count, which matches "only releases made after the feature was installed".

## 4. Design

### 4.1 Point 1: release cut-off (server)

`apps/server/src/ceo/backlog-triage.ts`:

```ts
/**
 * The migration that installed backlog triage on this database. Only a release tagged or published after it was applied
 * can start a release triage: releases a project already had when the feature arrived never do, on the first operator
 * pass or later. Its `schema_migrations.applied_at` is written once per database and survives restarts, projection
 * rebuilds and wipes.
 */
export const TRIAGE_INSTALL_MIGRATION = '3066_backlog_triage.sql';
```

Release query: add the cut-off to the `WHERE` clause, as a parameter (`$2`), so a missing row compares with NULL and no
release starts a run (fail safe: no Ada turns rather than a flood):

```sql
 WHERE p.org_id=$1 AND p.status='active' AND r.status IN ('tagged','published')
   AND COALESCE(r.tagged_at, r.published_at) IS NOT NULL
   AND COALESCE(r.tagged_at, r.published_at) > (SELECT applied_at FROM schema_migrations WHERE version=$2)
```

`[orgId, TRIAGE_INSTALL_MIGRATION]`. Filtering before the `GROUP BY` keeps `max(at)`, `ship_id` and `label` identical
whenever a project has any post-install release (the latest release is then post-install), and drops projects whose
releases are all older. Nothing else in the function changes: the open-run branch, the quiet window, the `last_at`
comparison, the run key `release:<ship id>` and the sweep branch stay as they are.

Why the cut-off applies to every project, not only to those without a release run: the card says old releases must
never start a triage. For a project with a release run, `last_at` is the time of an already-triaged release, so the
extra condition only removes releases that are both newer than `last_at` and older than the install, which can only
exist on a database where the old code already ran a triage; every release made after the install behaves exactly as
before (AC 4).

Fail-safe note for the builder: a test database is always migrated by `migrate()` (`test/global-setup.ts`), so the row
exists. Do not add a fallback to process time.

No migration, no change to `operator.ts`, `runBacklogTriage`, `triageVerdict` or `triageGate`.

### 4.2 Point 2: clear the verdict on reopen (server projection)

`apps/server/src/projections/backlog.ts`, projector `BacklogItemReopened`:

```sql
UPDATE backlog_items SET status='open', dropped_by_card_id=NULL, dropped_by_card_ref=NULL, drop_reason=NULL,
  dropped_by=NULL, triage_verdict=NULL, triage_state=NULL, triage_reason=NULL, triage_why=NULL,
  triage_run_key=NULL, triage_label=NULL, triaged_at=NULL, updated_at=$2
 WHERE id=$1 AND status='dropped'
```

- It runs in the projector of the event `reopenBacklogItem` appends, so it is in the same append transaction as the
  reopen, the permission check is untouched, and the returned DTO (re-read after the append) has `triage: null`.
- Rebuild-safe: events replay in order (Triaged sets, Dropped, Reopened clears, a later Triaged sets again), so a
  projection rebuild gives the same row. No event or shared type changes (`triage` is already nullable in
  `BacklogItemDto`).
- `backlog_triage_verdicts` rows are kept: they are the history the run reports, `previous` and the `repeat_open` rule
  read, and `runBacklogTriage` keys its progress on them. The card asks for the item's stored verdict to be cleared; the
  history is not shown on the Backlog page. A later run (new run key) triages the reopened item again and writes a new
  verdict through `BacklogItemTriaged` (AC 7). Within a run that is still open, the item keeps its verdict row for that
  run key, so it is not judged twice in the same run.
- Side effect, intended: the reopened item counts as untriaged in the sweep count (`triage_verdict IS NULL`).
- Only the reopened item's row is updated (`WHERE id=$1`), other items keep their verdicts.

Do not clear the columns in `reopenBacklogItem` itself with a direct `UPDATE`: projection tables are written only by
projectors ("every write uses the event's time"), otherwise a rebuild would bring the badge back.

### 4.3 Point 2: web refresh after the undo

The page already loses the badge once the list is refetched (the item comes back with `triage: null`), and the
`BacklogItemReopened` event on the item's `backlog-*` stream already invalidates `['backlog']` over the socket. Make the
mutation itself refresh the backlog too, so it does not depend on the socket:

`apps/web/src/api/queries/ceo.ts`:

```ts
/** Undo an action of the CEO; refreshes the desk too (and the backlog: an undone drop reopens an item). */
export const useUndoCeoAction = () =>
  useCeoMutation(
    (id: string) => post<...>(`/ceo/actions/${id}/undo`, {}),
    ['desk', 'board', 'card', 'agents', 'backlog'],
  );
```

`Backlog.tsx` needs no change: it already renders the badge only when `i.triage` is set.

## 5. Files

| File | Change |
| --- | --- |
| `apps/server/src/ceo/backlog-triage.ts` | `TRIAGE_INSTALL_MIGRATION` constant and doc; cut-off condition in the release query of `detectTriageNeeds`. |
| `apps/server/src/projections/backlog.ts` | `BacklogItemReopened` also nulls the seven `triage_*` columns. |
| `apps/web/src/api/queries/ceo.ts` | `useUndoCeoAction` also invalidates `['backlog']`. |
| `apps/server/test/ceo-operator-backlog.test.ts` (or a new `backlog-triage-cutoff.test.ts`) | Tests 1-4 below. |
| `apps/server/test/backlog.test.ts` or the triage test | Test 5. |
| `apps/web/src/test/backlog.test.tsx` (+ a small hook test) | Test 6. |

Expected size: well under 200 changed lines including tests.

## 6. Tests and acceptance criteria

Server (real Postgres, `createWorld` as in `ceo-operator-backlog.test.ts`). Read the install time once:
`SELECT applied_at FROM schema_migrations WHERE version='3066_backlog_triage.sql'`. Insert an "old" release with
`tagged_at = applied_at - 1 day` (status `tagged`) and a "new" one with `tagged_at = clock.now()` (after `applied_at`,
because the test clock is real time plus a forward offset). Releases must be older than the 30-minute quiet window, so
advance the clock 31 minutes before the pass, as the existing test does.

1. **Old releases start nothing (AC 1).** Two projects (the world's project plus a second project in the same org, both
   with open items) with only old releases and no runs: call `detectTriageNeeds(pool, org, now)` directly and expect no
   `trigger: 'release'` need; run one operator pass (`signals.run()`) and expect no `backlog_triage_runs` row, no
   `ceo_operator_log` row of kind `release_backlog`, no `BacklogItemTriaged` verdicts and no Desk item for the projects.
   Keep the open items under the sweep threshold (15) so the sweep does not fire.
2. **Later passes and restart (AC 2).** Advance the clock (hours, then days) and run more passes: still nothing. A restart
   reads the same `schema_migrations` row; assert that by calling `detectTriageNeeds` again from a fresh call (no in-process
   state is involved). Optionally assert the query has no dependence on process state by running it with a new pool.
3. **New release after the install (AC 3).** Add a new release to one of those projects: exactly one need,
   `runKey = release:<new ship id>`, `releaseAt` = the new release time; one operator pass starts one run for that project
   only.
4. **Projects with runs (AC 4).** The existing test `gives every open item one verdict ...` must pass unchanged (its
   release is tagged at `clock.now()`, after the install). Add: a project with a completed release run and a later new
   release gets exactly one need; with no later release it gets none.
5. **Missing-row fail safe** (optional, unit level, inside `inRolledBackTransaction`): delete the 3066 row in a rolled-back
   transaction and expect no release need. Never delete it outside a rolled-back transaction: the next test run would
   re-apply 3066.
6. **Reopen clears the verdict (AC 5, AC 7).** Seed two open items with triage verdicts through events (or reuse the
   existing triage test's run: item `d` is dropped by Ada with a `drop` verdict); undo Ada's drop as the owner via
   `POST /api/ceo/actions/:id/undo` (the real path) and/or call `reopenBacklogItem` directly. Expect: the returned DTO and
   `GET` backlog list have `triage: null` for the reopened item; the other item keeps its verdict; the
   `backlog_triage_verdicts` history row of the reopened item is still there. Then run a new triage (a new release, or an
   asked run) and expect the reopened item to get a new verdict. A non-manager (Member) reopen is still `403`.
7. **Rebuild keeps it cleared.** After step 6, `rebuildProjections` and expect the reopened item still has no verdict
   (guards the projector path, and GWP-475's rebuild work).

Web (vitest + Testing Library):

8. **No badge without a verdict (AC 6).** In `apps/web/src/test/backlog.test.tsx`: an open item with `triage: null`
   renders no `backlog-triage`; a list that first returns the item with a `drop` verdict and, after
   `queryClient.invalidateQueries({ queryKey: ['backlog'] })`, returns it with `triage: null`, shows the badge and then
   no badge.
9. **Undo refreshes the backlog (AC 6).** A hook/component test of `useUndoCeoAction` (pattern:
   `apps/web/src/test/ceo-activity.test.tsx`, which already clicks an undo) with a spy on `invalidateQueries` that expects
   `{ queryKey: ['backlog'] }` after a successful undo.

AC 8: run `pnpm --filter` server and web unit suites (server tests need the test Postgres the suite already uses).

Mapping:

| Acceptance criterion | Design | Test |
| --- | --- | --- |
| First pass on old releases starts nothing | 4.1 cut-off in the release query | 1 |
| Later passes / restart start nothing | 4.1, cut-off from `schema_migrations` | 2 |
| A post-install release triggers as today | 4.1 (filter before the aggregate) | 3 |
| Projects with runs unchanged | 4.1 (`last_at` logic untouched) | 4, existing test |
| Reopened item has no verdict in the API | 4.2 projector | 6, 7 |
| Page shows no Drop badge after reload / mutation | 4.2 + 4.3 | 8, 9 |
| Other items unchanged; later run can re-judge | 4.2 (`WHERE id=$1`, history kept) | 6 |
| Tests cover both fixes | 6 | all |

## 7. Risks and notes

- **Sweep on first deploy.** The sweep branch can still start one sweep per project with 15 or more untriaged open items
  on the first pass. Out of scope here (the card fixes releases only); filed as a backlog suggestion.
- **Development database.** 3066 is already applied there; runs the old code started stay in the open-run branch and
  finish as before. Nothing is cancelled.
- **Coupling to a file name.** `TRIAGE_INSTALL_MIGRATION` names an applied migration; applied files cannot be renamed or
  edited (the checksum guard in `migrate.ts`). A one-line test can assert the file exists in `apps/server/migrations`.
- **Merge conflicts.** GWP-500/501/502 edit `commands/backlog.ts`; this design does not touch that file. GWP-475 edits
  `projections/rebuild.ts`; this design changes only a projector, which is replay-safe.
- **No new Ada turns.** The change only removes release needs; no migration runs, nothing is started by deployment.
