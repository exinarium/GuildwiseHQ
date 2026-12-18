# GWP-281: projection rebuild must keep workstation_safety_requests

## Question

`rebuildProjections` (`apps/server/src/projections/rebuild.ts`) refuses to run because the guard
`unsavedCascadeTargets` finds `workstation_safety_requests` (migration 3053, 2.0 item A6): the table has a foreign key
to `workstations`, a projection table, so `TRUNCATE ... CASCADE` would empty it, and it is not in `SAVED`. The hosted CI
of the downstream repository runs the same guard against the pinned core and fails 8 tests. What is the table (operational
or a projection), and does any other table or column from the 2.0 migrations 3050 to 3053 lose data on a rebuild?

## Findings

### workstation_safety_requests is operational

`apps/server/src/commands/safety.ts`:

- `relaySafetyRequest` inserts the row directly (`INSERT INTO workstation_safety_requests ...`) after queuing a
  `safety.request` runner command. No event is appended.
- `applySafetyRequestResult` updates `status`, `reason`, `decided_at` from the runner's `command.result`. No event.
- `workstationSafety` only reads it.

No projector writes the table, and no stored event carries its content (change, requester, command id, the runner's
answer). It cannot be rebuilt from events without inventing new events, which the card forbids. It is operational state
of the same kind as `workstation_holds`, `integration_requests` and `runner_commands`, which are all in `SAVED`.

Its only foreign key is `workstation_id -> workstations(id) ON DELETE CASCADE`. `requested_by` and `command_id` have no
foreign key. The restore filter therefore only needs `workstation_id IN (SELECT id FROM workstations)`. No other table
references it, so its position in `SAVED` is free (restore order only matters parents-before-children among saved tables).

### A second gap the guard cannot see: workstations.safety_state

Migration 3053 also adds `workstations.safety_state jsonb`. It is written only by `storeSafetyState` from the runner's
`safety.state` message (operational, no event). `workstations` is a projection table, so it is truncated and replayed;
operational columns of `workstations` survive only through the `_save_ws` temp table and the restore `UPDATE`.
`safety_state` is in neither, so today a rebuild sets it to NULL and Settings > Computers shows "nothing reported" until
the runner reports again. The guard only checks tables, not columns, so nothing flags this. Same fix pattern as
`status_tokens`, `jira_status`, etc.

### Audit of every 2.0 table and column (migrations 3050 to 3053)

| Migration | Table / column | Kind | In cascade? | Decision |
|---|---|---|---|---|
| 3050_desk_decision_device | `desk_items.decided_device` | written by the desk projector (`projections/desk.ts`) | projection table | none: replayed |
| 3050_desk_decision_device | `workstation_holds.deny_device` | operational column of a saved table | yes | none: `SAVED` copies `SELECT *`, new columns come along |
| 3050_desktop_pairing_links | `pairing_codes.kind`, `group_id` | operational columns of a saved table | yes | none: `SELECT *` |
| 3050_desktop_pairing_links | `installer_sessions.channel`, `fallback_code_id`, `org_id`, `downloaded_at` | operational columns of a saved table | yes | columns kept by `SELECT *`; restore filter hardened (see below) |
| 3050_local_repos | `project_repos.local_workstation_id` | written by projectors (`projections/projects.ts`, `repo.ts`) | projection table | none: replayed |
| 3050_local_repos | `repo_moves` | projection (`PROJECTION_TABLES`) | truncated | none: replayed |
| 3050_push_devices_and_held | `push_subscriptions.kind`, `passkey_id`, `paired_at`, `watch` | operational, no FK to a projection | no | none |
| 3050_push_devices_and_held | `push_held` | operational, no FK | no | none |
| 3051_device_pairing_and_user_passkeys | `user_passkeys`, `device_pairings`, `passkey_sign_in_challenges` | operational, no FK | no | none |
| 3051_device_pairing_and_user_passkeys | `auth_sessions.passkey_id` | operational column of a saved table | yes | none: `SELECT *` |
| 3052_ai_plan_choices | `workstations.ai_plan_choices` | written by the workstations projector (`WorkstationAiPlanChosen`) | projection table | none: replayed |
| 3052_bootstrap_jobs | `bootstrap_jobs`, `bootstrap_steps` | projection (`PROJECTION_TABLES`) | truncated | none: replayed |
| 3052_installer_guide_sent | `installer_sessions.guide_sent_at` | operational column of a saved table | yes | none: `SELECT *` |
| 3052_repo_inspections | `repo_inspections` | operational | yes | already in `SAVED` |
| 3053_copy_addresses | `copy_addresses`, `copy_access_grants`, `copy_sessions` | operational | yes | already in `SAVED` |
| 3053_workstation_safety | `workstation_safety_requests` | operational | yes | **add to `SAVED`** |
| 3053_workstation_safety | `workstations.safety_state` | operational column of a projection table | projection table | **add to `_save_ws` and the restore `UPDATE`** |

### Restore-filter hardening for installer_sessions (3050_desktop_pairing_links)

Migration 3050 gave `installer_sessions` two new foreign keys: `fallback_code_id -> pairing_codes` and
`org_id -> organizations`. The current `restoreWhere` only checks `user_id` and `pairing_code_id`. If a saved row's
organization or fallback code is not there after the replay, the `INSERT ... SELECT` violates the foreign key and the whole
rebuild aborts. Today this is unlikely (`SignupAbandoned` deletes the org together with its only user, whose sessions are
already filtered out; the fallback code belongs to the same user), so it is not the cause of the failing test. Every other
`SAVED` entry filters on each of its foreign keys, so this is a one-line consistency fix inside the 2.0 audit scope:

```ts
{
  table: 'installer_sessions',
  restoreWhere:
    'user_id IN (SELECT id FROM users) AND (pairing_code_id IS NULL OR pairing_code_id IN (SELECT id FROM pairing_codes))' +
    ' AND (fallback_code_id IS NULL OR fallback_code_id IN (SELECT id FROM pairing_codes))' +
    ' AND (org_id IS NULL OR org_id IN (SELECT id FROM organizations))',
},
```

`pairing_codes` is restored before `installer_sessions` (it comes first in `SAVED`), so the subquery sees the restored
codes.

## Options

1. **Register as operational (`SAVED` + `_save_ws`).** Matches how the commands write the data, matches every other
   runner-reported table and column, no schema or event change. Recommended.
2. **Make it a projection.** Would need new events for the request, the runner's answer and the reported state. The card
   forbids new events for this; also the safety rows are deliberately "display only" and the request row is tied to the
   `runner_commands` row (operational). Rejected.
3. **Exclude the table from the guard.** Forbidden by the card and would lose rows. Rejected.

## Recommendation and design

All changes in `apps/server/src/projections/rebuild.ts`, plus one test. No migration, no new event, no change in the
downstream repository.

### 1. `SAVED`: add workstation_safety_requests

Next to the other workstation entries (for example after `workstation_holds`):

```ts
// Safety setting changes asked from the web (migration 3053): relayed to the runner and ended by its answer; not events.
{ table: 'workstation_safety_requests', restoreWhere: 'workstation_id IN (SELECT id FROM workstations)' },
```

### 2. `_save_ws`: keep workstations.safety_state

Append `safety_state` to the `CREATE TEMP TABLE _save_ws ... SELECT ...` column list and `safety_state = s.safety_state`
to the `UPDATE workstations w SET ... FROM _save_ws s` statement. A short comment: the safety settings the runner last
reported (migration 3053), display only, not an event.

### 3. `installer_sessions` restore filter

As shown above.

### 4. Unchanged

`unsavedCascadeTargets`, the throw in `rebuildProjections`, the existing guard-probe test. The fix registers the table;
the check stays as strict as it is.

### 5. Test

Extend `apps/server/test/rebuild-operational.test.ts` (it already has the world, the guard test and the probe test) with
one case, e.g. `'2.0 operational rows and the reported safety settings survive a rebuild'`:

- Seed, using `w.workstationId`, `w.projectId`, `w.owner.id` and the org from `org_members`:
  - `workstation_safety_requests`: two rows by direct `INSERT` (one `status='sent'`, one `status='refused'` with a
    `reason` and `decided_at`), with fresh `command_id`s. Direct SQL keeps the case independent of a connected runner;
    the command path is covered by `safety-requests.test.ts`.
  - `workstations.safety_state`: through `storeSafetyState(w.t.app.ctx, w.workstationId, STATE)` (the real writer, no
    runner needed; use a state that passes `SafetyStateSchema`, e.g. the `STATE` object of `safety-requests.test.ts`), or
    a direct `UPDATE`.
  - `repo_inspections`: one row (org, owner, workstation, `source_kind='git'`, `state='done'`).
  - `copy_addresses` (kind `starter`, unique `label`), one `copy_access_grants` and one `copy_sessions` row for it.
- Snapshot per table: `count(*)` and the key columns (`id`/`command_id`/`status`/`reason` for safety requests; `id` for
  inspections and addresses; `code_hash`, `token_hash` for grants and sessions), filtered to the seeded ids, and the
  `safety_state` JSON.
- `await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store)`.
- Assert the same snapshots (same count, same key columns, no duplicates) and `safety_state` deep-equal to what was
  stored.

The first case (`unsavedCascadeTargets(...)` is `[]`) is the reproduction of the downstream failure and turns green with
step 1. The probe case proves the guard still throws (acceptance: guard not weakened).

Optionally (cheap), a check in the same case that an `installer_sessions` row with `channel='desktop'`, an `org_id` and a
`fallback_code_id` survives, covering the hardened filter.

Isolation: the suite already runs on its own database (`aom_test_<run id>` or `aom_test_core`, see
`apps/server/vitest.config.ts`), never the shared `aom_test` that holds the hosting extension's tables; that is the
GWP-210 lesson. Use `q()` from `test/helpers/db.ts` and the `World` from `test/helpers/world.ts` as the existing cases do.

### 6. Docs

`docs/ARCHITECTURE.md` section 3.3 ("Operational tables survive a rebuild") lists saved tables: add
`workstation_safety_requests` (and the other entries that are missing there is optional), and mention that runner-reported
columns of `workstations` (now including `safety_state`) are carried over through `_save_ws`.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| rebuild-operational test passes and names no unsaved table | step 1; first existing case |
| workstation_safety_requests in `SAVED`, consistent with the commands | step 1; operational per `safety.ts` |
| every 2.0 table checked, handoff lists decisions | audit table above |
| a test seeds every 2.0 operational table and asserts rows after a rebuild | step 5 |
| guard still throws for an unsaved table | step 4; existing probe case kept |
| safety-requests and other rebuild tests still pass | no behaviour change outside the restore step; builder runs `safety-requests`, `rebuild`, `rebuild-operational`, `desk-rebuild`, `agent-ux-rebuild`, `design-held-rebuild`, `ceo-topics-replay`, `repo-inspections`, `copy-address`, `project-plan` |
| downstream hosted job passes on the next pin | verified after merge, nothing changed there |

## Risks

- Low. `SELECT *` into a temp table and `INSERT ... SELECT *` back are column-order safe (same table, same transaction).
- A restore filter that misses a foreign key aborts the whole rebuild (it is one transaction, so nothing is lost, but the
  rebuild fails); covered for the new entry and hardened for `installer_sessions`.
- Not reproduced in this design: the test database (127.0.0.1:5433) is not reachable from the design sandbox. The
  diagnosis is from code: the foreign key in migration 3053, no projector or event writes the table, and the guard query
  follows foreign keys from `PROJECTION_TABLES`.
