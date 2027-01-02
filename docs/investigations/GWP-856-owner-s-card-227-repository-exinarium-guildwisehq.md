# Projection rebuild fails after a vault sync conflict

Design for the fix of `projections:rebuild` stopping with
`duplicate key value violates unique constraint "workstation_vaults_pkey"` (seen in `e2e/tests/project-plan.spec.ts:460`
on development f25cbd79e).

## 1. Question

`rebuildProjections` (`apps/server/src/projections/rebuild.ts`) copies every saved table (`SAVED` plus the extension's
`preservedTables`) to a temp table, truncates the projection tables with `CASCADE` (which also empties the saved tables),
replays every event, and puts the saved rows back with a plain
`INSERT INTO t SELECT * FROM _save_t WHERE restoreWhere`. When a projector writes a row into a saved table during the
replay, the plain insert hits the primary key. Which projectors do that, and what one restore rule fixes all of them
while keeping the saved row, the single transaction, the sequence resync (GWP-475) and the cascade guard?

## 2. Findings

### 2.1 The failing case

`vaultProjectors.VaultSyncConflict` (`apps/server/src/projections/vaults.ts:70-80`) inserts
`workstation_vaults (workstation_id, vault_id, paused=true, conflict_files, desk_item_id)` with its own
`ON CONFLICT ... DO UPDATE`. During a rebuild the table is empty at that point (the cascade emptied it), so the projector
inserts a fresh row. The restore then inserts the saved row with the same `(workstation_id, vault_id)` and fails. The
transaction rolls back, so nothing is lost, but the rebuild never completes on a server that ever had a conflict.

`VaultConflictResolved` updates the same replayed row (`paused=false`, `conflict_files='{}'`, `last_error=NULL`), so a
resolved conflict also leaves a replayed row behind: both open and resolved conflicts break the rebuild.

The replayed row only has the conflict columns; the saved row has the newest facts of the computer (`local_path`,
`last_pull_at`, `last_push_at`, `last_error`, `note_count`, `paused`, `conflict_files`, `desk_item_id`). The saved row
must win in every column.

### 2.2 Desk item state is event-sourced

`applyVaultConflict` (`apps/server/src/commands/vaults.ts:710`) raises the Desk item through `raiseDeskItem`
(`desk-port.ts`, a `DeskItemCreated` event) before it appends `VaultSyncConflict`. `resolveVaultConflict` appends
`VaultConflictResolved` and closes the item with `DeskItemResolved`. The `desk_items` projection is rebuilt from these
events, independently of `workstation_vaults`. Once the restore stops failing, an open conflict keeps exactly one open
item and a resolved one keeps it closed. No Desk code changes.

### 2.3 Removed vaults and workstations

- **Vaults** are deleted only by projectors: `VaultMerged` (vaults.ts:47-48) and `ProjectDeleted` → `deleteProjectRows`
  (projects.ts:269-274). Both delete the `workstation_vaults` rows of the vault first (the foreign key has no
  `ON DELETE`). During the replay the conflict row is inserted and then deleted again by the same later event, so it
  never survives the replay. The saved row is dropped by `restoreWhere` (`vault_id IN (SELECT id FROM vaults)`).
- **Workstations** are never deleted. Unlinking (`WorkstationUnlinked`) sets `status='unlinked'`, and the live path does
  not delete their `workstation_vaults` rows either (no `DELETE FROM workstation_vaults` exists outside the two
  projectors above). After the rebuild the row is the same as before and the workstation stays unlinked. The Vaults page
  does not show it, because `listVaults` only reads `status='active'` workstations. Keeping that row is correct by the
  current rules: it is what the live database holds, and "rows before == rows after" requires it.
- A row that the replay wrote, that has no saved copy, and whose parent is gone cannot exist for `workstation_vaults`:
  the foreign keys forbid it. For the general rule (other tables, `restoreWhere` conditions without a foreign key) the
  restore still prunes such rows (section 4.2, step 3), as requirement 4 asks.

### 2.4 Shape of the saved tables

- Every core saved table (all 49 in `SAVED`) and every extension table (8, below) has a primary key (checked in the
  `CREATE TABLE` of each migration). So a primary-key rule covers all of them today.
- Several saved tables have `ON DELETE CASCADE` children that are also saved (`copy_addresses` → `copy_access_grants`,
  `copy_sessions`; `api_webhooks` → `api_webhook_deliveries` → `api_webhook_attempts`; `pr_review_requests` →
  `pr_review_step_waits`), and `installer_sessions.fallback_code_id` is `ON DELETE SET NULL`. **A delete-then-insert
  restore would cascade or null rows**. An upsert never deletes, so it is the safe choice.
- Many saved tables also have secondary unique indexes, often partial or on expressions (`org_api_keys_name`,
  `workstation_holds_open`, `run_env_manual_live`, `journey_hook_calls_idem`, ...). `ON CONFLICT` can only target one
  arbiter. See risk R2.

### 2.5 Hosted extension

`ServerExtension` (`apps/server/src/extension.ts`) offers `preservedTables` only. It has no projector hook, and the store
is built with `buildProjectors()` alone (`app.ts:510`, `scripts/projections-rebuild.ts:12`). Guildwise-Cloud
(`server/src/index.ts:176-190`) registers `billing_subscriptions`, `billing_invoices`, `billing_profiles`,
`commercial_licenses`, `email_verifications`, `support_tickets`, `support_messages`, `support_attachments`. These tables
are written only by its commands and services (`billing/*.ts`, `license/service.ts`, `support-commands.ts`,
`mail/support-inbound.ts`), never during a replay. No Guildwise-Cloud change is needed; the general rule in `rebuild.ts`
covers these tables because they arrive through `store.extraSaved`.

## 3. Audit: projector writes to saved tables

Method: grep of every `INSERT INTO|UPDATE|DELETE FROM|TRUNCATE <table>` and every quoted table name in
`apps/server/src/projections/**` (rebuild.ts excluded), plus the `${t}` loops in `deleteProjectRows`. Projector imports
from outside the folder (`commands/review-risk.ts`, `dispatcher/dependencies.ts`) are pure SQL builders and write nothing.

| Saved table | Projector / event that writes it during the replay | Can it collide with the restore? | Fix |
|---|---|---|---|
| `workstation_vaults` | `VaultSyncConflict` INSERT … ON CONFLICT; `VaultConflictResolved` UPDATE; `VaultMerged` DELETE; `ProjectDeleted` (deleteProjectRows) DELETE | **Yes** (the bug): the INSERT leaves a replayed row with a saved key | General restore rule (upsert on primary key, saved row wins) |
| `workstation_holds` | `ProjectDeleted` UPDATE `card_id/project_id = NULL` | No: it only updates rows, and the table is empty during the replay | Covered by the general rule anyway |
| `run_environments` | `ProjectDeleted` DELETE | No (it only deletes) | Covered by the general rule |
| `workstation_repos` | `ProjectDeleted` DELETE | No | Covered by the general rule |
| `workstation_broken_repos` | `ProjectDeleted` DELETE | No | Covered by the general rule |
| `repo_pr_requests` | `ProjectDeleted` DELETE | No | Covered by the general rule |
| `transcripts` | `ProjectDeleted` DELETE (the `${t}` loop) | No | Covered by the general rule |
| `journey_hook_calls` | `ProjectDeleted` DELETE | No | Covered by the general rule |
| `copy_addresses`, `test_env_waits`, `copy_access_grants`, `copy_sessions`, `auth_sessions`, `org_api_keys`, `org_api_log`, `api_idempotency`, `api_webhooks`, `api_webhook_deliveries`, `api_webhook_attempts`, `pairing_codes`, `installer_sessions`, `password_resets`, `forge_repo_lists`, `repo_release_facts`, `pr_review_polls`, `pr_review_requests`, `pr_review_step_waits`, `pr_review_branch_heads`, `pr_open_changes`, `pr_size_statuses`, `pr_size_status_repos`, `relay_presence`, `storage_connection_health`, `storage_requests`, `form_offline_requests`, `user_totp`, `user_recovery_codes`, `login_challenges`, `runner_commands`, `workstation_keys`, `workstation_safety_requests`, `workstation_integrations`, `integration_requests`, `runner_token_rotations`, `repo_sync_status`, `workstation_capabilities`, `workstation_repo_catalog`, `project_plan_drafts`, `repo_inspections` | none: no projector writes | n/a | Covered by the general rule and the guard test |
| Extension: `billing_subscriptions`, `billing_invoices`, `billing_profiles`, `commercial_licenses`, `email_verifications`, `support_tickets`, `support_messages`, `support_attachments` | none: an extension cannot register projectors; written by Guildwise-Cloud commands only | n/a | Covered by the general rule (via `store.extraSaved`); no Guildwise-Cloud card needed |

The UPDATE/DELETE writes run during the replay, on rows the replay itself wrote (the saved tables are empty then), so
they cannot collide. Only an INSERT can, and today `VaultSyncConflict` is the only one.

## 4. Options and recommendation

### 4.1 Options

| | Option | Verdict |
|---|---|---|
| A | Special case: in the restore, delete `workstation_vaults` rows before inserting | Rejected: a per-table special case; the next projector that writes a saved table breaks the rebuild again (requirement 5) |
| B | Change `VaultSyncConflict` to skip during a rebuild | Rejected: changes projector semantics, and the projector cannot know it is replaying |
| C | General delete-then-insert on the primary key (`DELETE FROM t WHERE pk IN (SELECT pk FROM _save_t …)`, then the plain insert) | Rejected: `ON DELETE CASCADE` / `SET NULL` children (section 2.4) would lose or change rows the replay wrote; any future projection table with a foreign key to a saved table would cascade too |
| D | **General upsert on the primary key**: `INSERT … SELECT * FROM _save_t WHERE restoreWhere ON CONFLICT ON CONSTRAINT <pk> DO UPDATE SET <every non-key column> = EXCLUDED.<column>`, key and columns read from the catalogue, then prune replay-only rows that fail `restoreWhere` | **Recommended** |
| E | `ON CONFLICT DO NOTHING` | Rejected: the replayed row would win, and it hides collisions on other unique indexes (the card forbids ignoring the error) |

### 4.2 Recommendation (option D)

For each saved table, in `saved` order (parents before children, as today):

1. **Before the TRUNCATE**, next to the `unsavedCascadeTargets` check, read the restore key of every saved table from the
   catalogue: the primary-key constraint name and the non-key, non-generated columns in `attnum` order. A saved table
   without a primary key fails the rebuild **before anything is truncated**, with a message that names the table (same
   style as the unsaved-table refusal).
2. **Restore** (replaces the plain insert at rebuild.ts:303-305):
   `INSERT INTO t SELECT * FROM _save_t WHERE <restoreWhere> ON CONFLICT ON CONSTRAINT "<pk>" DO UPDATE SET "c1" = EXCLUDED."c1", …`
   If the table has no non-key columns, use `DO NOTHING` (the row is then fully equal by definition).
   The saved row wins in every column, and no row is ever deleted by this step.
3. **Prune** replay-only orphans: `DELETE FROM t WHERE (<restoreWhere>) IS NOT TRUE`. Saved rows that were just restored
   pass by construction, so this removes only rows the replay wrote whose parent is gone (requirement 4). `IS NOT TRUE`
   matches the insert's `WHERE` (a NULL result is not restored, so it is not kept either). Replay-only rows that pass
   `restoreWhere` stay (constraint: never drop them silently).
4. `resyncSequences` runs after all tables, unchanged (it reads `max(col)` after the upsert, so it still covers both
   saved and replayed ids).

Make the collision count visible (the card asks for no silent drop): count the replayed rows that had a saved key
(before the upsert, `SELECT count(*) FROM t WHERE (pk cols) IN (SELECT pk cols FROM _save_t WHERE <restoreWhere>)`) and
the pruned rows (`rowCount` of step 3). Return them as an optional extra field of the result, e.g.
`{ events, restore: Array<{ table, overwritten, pruned }> }` (non-zero entries only). `scripts/projections-rebuild.ts` prints one
line per entry after `replayed N events`. The e2e only matches `/replayed \d+ events/`, and every existing caller
destructures `{ events }` or checks `.toBeDefined()`, so adding the field is backward compatible.

## 5. Design

### 5.1 Files

| File | Change |
|---|---|
| `apps/server/src/projections/rebuild.ts` | New exported `restoreKeys(db, tables)` (catalogue read); `restoreSavedTable(tx, s, key)` (steps 2-3) or inline loop; the missing-key refusal before the TRUNCATE; the result field; update the doc comment of `SAVED` / `rebuildProjections` to state the rule ("the saved row wins over a row the replay wrote; replay-only rows whose parent is gone are pruned") |
| `apps/server/scripts/projections-rebuild.ts` | Print the overwritten / pruned lines (optional but recommended) |
| `docs/ARCHITECTURE.md` §3.3 ("Operational tables survive a rebuild", line ~179) | One sentence on the restore rule and the third guard (every saved table has a primary key; a projector write to a saved table is overwritten by the saved row) |
| `apps/server/test/helpers/fill-rows.ts` (new) | Move the generic `fill` / `valueFor` row filler out of `rebuild-sequences.test.ts` unchanged, so the guard can reuse it; `rebuild-sequences.test.ts` imports it |
| `apps/server/test/rebuild-vault-conflict.test.ts` (new) | Scenario tests (section 6, T1-T4) |
| `apps/server/test/rebuild-saved-collisions.test.ts` (new) | Guard tests (section 6, T5-T7) |

No migration, no event change, no change to `vaults.ts`, `commands/vaults.ts`, `extension.ts` or Guildwise-Cloud.

### 5.2 Code sketch (for the builder; adapt to the file's style)

```ts
/** How the restore puts a saved row back over a row the replay wrote: the primary key and the other columns. */
export interface RestoreKey {
  table: string;
  constraint: string; // the primary-key constraint
  columns: string[]; // non-key, non-generated, in attnum order
}

/** The restore keys of `tables`, from the catalogue. A table without a primary key is missing from the map. */
export async function restoreKeys(db: Queryable, tables: string[]): Promise<Map<string, RestoreKey>> {
  const found = await rows<RestoreKey>(
    db,
    `SELECT c.relname AS "table", k.conname AS "constraint",
            ARRAY(SELECT a.attname::text FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
                     AND NOT (a.attnum = ANY (k.conkey))
                   ORDER BY a.attnum) AS columns
       FROM pg_class c JOIN pg_constraint k ON k.conrelid = c.oid AND k.contype = 'p'
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])`,
    [tables],
  );
  return new Map(found.map((r) => [r.table, r]));
}

// in rebuildProjections, after the unsaved check and before the TRUNCATE:
const keys = await restoreKeys(tx, saved.map((s) => s.table));
const keyless = saved.filter((s) => !keys.has(s.table)).map((s) => s.table);
if (keyless.length > 0)
  throw new Error(`projection rebuild cannot restore saved tables without a primary key: ${keyless.join(', ')}`);

// the restore, replacing the plain insert:
for (const s of saved) {
  const k = keys.get(s.table)!;
  const onConflict = k.columns.length
    ? `DO UPDATE SET ${k.columns.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
    : 'DO NOTHING';
  await exec(tx, `INSERT INTO ${s.table} SELECT * FROM _save_${s.table} WHERE ${s.restoreWhere}
                  ON CONFLICT ON CONSTRAINT "${k.constraint}" ${onConflict}`);
  await exec(tx, `DELETE FROM ${s.table} WHERE (${s.restoreWhere}) IS NOT TRUE`);
}
```

Notes:
- `SELECT *` and the catalogue column list both follow `attnum` order, the same assumption the current restore makes.
- In `restoreWhere`, unqualified columns resolve to the table in the innermost `FROM`: `_save_t` in the insert, `t` in
  the prune. Both have the same columns, so the existing `restoreWhere` strings work unchanged.
- Read `restoreKeys` and `ownedSequences` before the TRUNCATE. The catalogue does not change in between, but keeping
  all checks before the first destructive statement is the existing rule.

### 5.3 Data model / API

No schema change. `rebuildProjections` returns `{ events: number; restore?: … }` (additive). `restoreKeys` is exported
for the tests (same pattern as `ownedSequences`).

## 6. Tests (unit, `apps/server/test`, real Postgres test database like the other rebuild tests)

Snapshot helper: `SELECT to_jsonb(t) AS r FROM workstation_vaults t ORDER BY workstation_id, vault_id` (every column),
taken before and after `rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store)`.

World setup: `createWorld` + `w.connectRunner()`; register the organization vault (`POST /api/vaults {kind:'org', remoteUrl}`),
report status with `r.send('vault.status', {vaultId, lastPullAt, lastPushAt, localPath, noteCount})`, raise a conflict
with `r.send('vault.conflict', {vaultId, files})` + `r.waitFor('ack', …)`, resolve with
`POST /api/vaults/:id/resolve-conflict {workstationId}` (see `vaults.test.ts:208-262`).

- **T1, open conflict**: status + conflict, no resolve. Before == after; `paused = true`, `conflict_files` unchanged; exactly one
  `desk_items` row `subkind='vault_conflict' AND status='open'`, the same id as `desk_item_id`.
- **T2, resolved conflict**: status, conflict, resolve. Before == after (`paused=false`, `conflict_files='{}'`); the Desk
  item is still `answered`; zero open `vault_conflict` items, and the count of `vault_conflict` items is the same as before.
- **T3, removed since**: (a) a project vault with a conflict, then the project deleted (the existing project delete
  route/command; `project-archive.test.ts` shows how), so the rebuild completes, before == after (the row is absent in both)
  and the vault does not reappear in `vaults` or `workstation_vaults`; (b) a workstation with a conflict, then unlinked:
  the rebuild completes, before == after, and the workstation still has `status='unlinked'` and is not in
  `GET /api/vaults` workstations.
- **T4, mixed**: two vaults (organization and a project vault) on the workstation, conflict on one only, status facts
  (`last_pull_at`, `last_push_at`, `local_path`, `note_count`, `last_error`) reported after the conflict, so they differ from
  what the replay produces. Before == after for every row; the replay alone would have NULLs there.
- **T5, guard: every saved table** (covers tables added later, nothing keyed by table name): for every table in
  `[...SAVED, ...store.extraSaved]`, make sure at least one row passes its `restoreWhere` (rows from the world, else
  `fill` from `helpers/fill-rows.ts`; if a table cannot be filled, fail naming the table so a new table forces a seed).
  Snapshot every saved table (`to_jsonb`, ordered by its primary-key columns from `restoreKeys`). Run the rebuild with a
  store proxy that behaves like a projector writing saved keys during the replay:
  ```ts
  const real = w.t.app.ctx.store;
  const last = BigInt((await q(`SELECT max(seq)::text AS m FROM events`))[0]!.m);
  const colliding = {
    extraSaved: real.extraSaved,
    readAll: (after: bigint, n: number) => real.readAll(after, n),
    project: async (tx: Tx, e: StoredEvent) => {
      await real.project(tx, e);
      if (e.seq === last) await writeSavedKeys(tx); // INSERT INTO t SELECT * FROM _save_t WHERE restoreWhere, SAVED order
    },
  } as unknown as PgEventStore;
  ```
  `writeSavedKeys` inserts a copy of each restorable saved row (same key). It then changes one non-key column of the copy
  where a safe one exists: not in a foreign key, a unique index or a CHECK, e.g. text → `'replayed'`, boolean → `NOT`,
  timestamptz → `'1970-01-01'`. Assert that the rebuild resolves and that every saved table's snapshot after equals the one
  before (the saved row wins). On the base commit this test fails with the `_pkey` error; the builder runs it there once
  and reports that in the handoff (acceptance: "fails when the restore does not handle the collision").
- **T6, guard: primary keys**: `restoreKeys` returns a key for every table in `[...SAVED, ...store.extraSaved]`, and a
  rebuild with an extra saved table without a primary key (a scratch table the test creates, with a foreign key to `users`
  so the cascade reaches it, passed through a proxy `extraSaved`) is refused before anything changes: the events count and
  a sample projection row are unchanged, and the scratch table's rows are still there.
- **T7, prune**: a scratch saved table without a foreign key (`id uuid PRIMARY KEY, user_id uuid`), registered through a proxy
  `extraSaved` with `restoreWhere 'user_id IN (SELECT id FROM users)'`. One row points at a real user, one at a random
  uuid. The cascade does not empty this table, so both rows are still there at restore time, which also shows the restore
  copes with a table the cascade did not empty. After the rebuild the real-user row is kept and the orphan is gone. Drop the
  scratch tables in `afterAll`. Each worker has its own database (`worker-database.ts`).
- **Existing tests that must stay green** (run per file): `rebuild-operational.test.ts` (GWP-281:
  `workstation_safety_requests`, the cascade guard), `rebuild-sequences.test.ts` (GWP-475: the resync after the restore;
  re-run after the `fill` move), `agent-ux-rebuild.test.ts`, `public-forms-rebuild.test.ts`, `platform-team-rebuild.test.ts`,
  `intake-rebuild.test.ts`, `project-plan.test.ts`, `project-vault-ensure.test.ts`, `vaults.test.ts`, `project-archive.test.ts`.
- **E2E** (tester): `e2e/tests/project-plan.spec.ts:460` unchanged; it fails today because an earlier spec in the shared
  e2e database raised a vault conflict, and passes once the restore upserts. No spec change is needed.

## 7. Acceptance criteria → design

| Acceptance criterion | Where |
|---|---|
| Rebuild completes with a `VaultSyncConflict` in the log | §4.2 step 2 (upsert); T1-T4 |
| Open conflict: rows equal, still open, one open Desk item | §2.2, §4.2; T1 |
| Resolved conflict: rows equal, still resolved, no item opened | §2.2, §4.2; T2 |
| Removed vault / workstation: completes, rows equal, not back | §2.3, §4.2 step 3; T3, T7 |
| Card lists every saved table and extension table with the fix | §3 (also posted on the card thread) |
| Guard fails without the fix, passes with it, covers later tables | T5 (catalogue-driven over `SAVED` + `extraSaved`), T6 |
| Existing rebuild tests pass, sequences resynced | §4.2 step 4; existing test list in §6 |
| `project-plan.spec.ts:460` passes | §6 E2E |

Requirement 7 (one transaction, GWP-281 / GWP-475 / cascade guard): every new statement runs inside the existing
`withTx`; the new refusal runs before the TRUNCATE; `ownedSequences`, `resyncSequences` and `unsavedCascadeTargets` are
not changed.

## 8. Risks

- **R1, replay-only rows that pass `restoreWhere` are kept.** By the rule they are not in the snapshot but are valid rows.
  For `workstation_vaults` this cannot happen in practice (§2.3). If the owner later wants "snapshot is the whole truth"
  for operational tables, that would be a separate decision.
- **R2, secondary unique indexes.** `ON CONFLICT` handles the primary key only. A future projector that writes a saved row
  with a new primary key but the same value in another unique index (for example `workstation_holds_open`) would still fail
  the rebuild with a unique-constraint error. It fails loudly, rolls back, and loses nothing, which is the behaviour the
  card wants instead of ignoring errors. No projector does this today (§3). Document it in the `SAVED` comment.
- **R3, the prune.** For foreign-key-backed `restoreWhere` conditions it deletes nothing (orphans cannot exist). For
  conditions without a foreign key it deletes only rows the replay wrote whose parent is gone. Saved rows are never pruned,
  because they passed the same condition a moment earlier and later restores only add rows.
- **R4, column order.** `SELECT *` into `INSERT` relies on identical column order between `_save_t` and `t`. This is
  unchanged from today; `CREATE TEMP TABLE … AS SELECT *` keeps it.
- **R5, the T5 filler.** The generic `fill` may not handle every saved table (multi-column checks or foreign keys). The test
  must then fail naming the table rather than skip it; the builder adds a small per-table seed in the test.
