# Project deletion: consultations and every other row that points at the project

## Question

Deleting a project that has a consultation fails with a foreign-key error. `deleteProjectRows`
(`apps/server/src/projections/projects.ts:33`) never touches `consultations`, `consultation_answerers`,
`consultation_turns` or `consultation_refusals`. Which rows must go, which must be detached, in what order? Does any
other table with a foreign key to `projects`, `cards` or `desk_items` have the same gap? Does `deleteOrgRows`
(`apps/server/src/simulation/wipe.ts`) have it too? And how do we stop the next migration from bringing the bug back?

## Findings

### How deletion runs (unchanged)

`deleteProject` (`apps/server/src/commands/projects.ts:1231`) and `deleteInterest` (`commands/interests.ts:~404`)
append `ProjectDeleted` inside `withAppendTx`. The projector (`projections/projects.ts:717`) calls
`deleteProjectRows(tx, projectId)` in the same transaction. Any foreign-key error rolls back the event and every
delete before it. That is the atomicity the card asks for, and it is already in place (see the GWP-44 report). A
rebuild replays `ProjectDeleted` after the events that created the rows, so the function must stay idempotent and
must only use the projection tables.

A project can only be deleted after it is archived. Archiving cancels every open card of the project
(`commands/projects.ts:1104-1123`).

### Consultation schema (migrations 3070, 3072)

| Column | References | Nullable | No `ON DELETE` clause (NO ACTION) |
|---|---|---|---|
| `consultations.project_id` | projects | yes | yes |
| `consultations.card_id` | cards | yes | yes |
| `consultations.asker_card_id` | cards | yes | yes |
| `consultations.desk_item_id` | desk_items | yes | yes |
| `consultations.escalated_desk_item_id` | desk_items | yes | yes |
| `consultations.parent_id` | consultations | yes | yes |
| `consultation_answerers.consultation_id` | consultations | NOT NULL | yes |
| `consultation_turns.consultation_id` | consultations | NOT NULL | yes |
| `consultation_refusals.consultation_id` | consultations | NOT NULL | yes |

No other table has a foreign key to `consultations`. `shifts.consultation_id` is a plain uuid without a key.

Who owns a consultation (`commands/consultations.ts:217-347`):

- With a `cardId`, `project_id` is always the card's project (line 233). So `card_id` never points into another
  project, except by hand-written SQL.
- `project_id` comes from the input, else from the parent (line 310). So a **nested consultation can belong to
  another project than its parent**.
- `asker_card_id`, `desk_item_id` and `escalated_desk_item_id` are not tied to `project_id`. A consultation of project
  B can point at a card or Desk item of project A, for example a file order between two cards, or an Ada question
  item.
- `project_id` may be NULL (an organisation-level consultation).

So the ownership rule is **`project_id = <deleted project>`**. Every other consultation (another project's, or one with
no project) only loses its pointers into the deleted project: `card_id`, `asker_card_id`, `desk_item_id`,
`escalated_desk_item_id` and `parent_id` are all nullable, so they can all be detached. No NOT NULL problem arises for
consultations.

### Audit of every foreign key to projects, cards and desk_items

The sandbox cannot reach the test database (ECONNREFUSED on 127.0.0.1:5433). So this audit is taken from the
migrations: every `REFERENCES projects|cards|desk_items|consultations`, including `ALTER TABLE ... ADD COLUMN`, renames
(1313, 1316) and the dropped `agents_project_id_fkey` (1302). The schema test below repeats the audit against the live
catalog on every run.

| Table.column | Target | Handled today |
|---|---|---|
| cards.project_id, parent_card_id, worktree_card_id | projects / cards | yes (delete; other projects' cards detached) |
| card_dependencies, card_handoffs, card_transitions, card_activity, card_attachments, test_runs, intake_cards, agent_card_stats, agent_review_log, digest_items, research_publications, outbound_drafts (card_id) | cards | yes |
| card_blockers.card_id, desk_item_id | cards, desk_items | yes |
| shifts.card_id, threads.project_id/card_id, desk_items.project_id/card_id | | yes |
| ledger_entries.project_id, card_id, source_desk_item_id | | yes, **but wrong rule**, see below |
| devops_requests.card_id, workstation_holds.card_id, intakes.mapped_project_id, interests.legacy_* | | yes (detached) |
| journey_step_runs.card_id, journeys/journey_records/journey_instances.project_id | | yes |
| project_repos, project_members, vaults, schedules, feed_seen, transcripts, repo_requests, repo_moves, deploy_targets, phases, ba_tasks, run_plans, run_environments, project_workflows, workflow_versions, interests.project_id, taste_seeds | projects | yes |
| repo_clones, project_environments, project_provider_accounts, release_ships, release_docs_prep_runs, pr_review_requests, pr_review_step_waits, copy_addresses (project and card), card_test_gaps, suite_jobs, card_test_runs | | yes, through `ON DELETE CASCADE` |
| **consultations** (6 keys) and its 3 child tables | | **no** |
| **project_graphs.project_id** (2231, NOT NULL) | projects | **no** |
| **subworkflow_runs.parent_card_id, child_card_id, child_project_id** (1720, all NOT NULL) | cards, projects | **no** |

Two more misses besides the consultation tables:

1. **`project_graphs`** has one row for each repository of a project that has a graph. Graphs are on by default
   (`AOM_PROJECT_GRAPHS: bool(true)`, `config.ts:227`), and only the test environment turns them off. So in
   production, **every project with an indexed or requested graph cannot be deleted today**. That is likely as common
   as the consultation case. The fix is to delete the rows (`project_id = $1`).
2. **`subworkflow_runs`** links a parent card to a child card, and the child may live in another project
   (`child_project_id`). All three keys are NOT NULL, so a row cannot be detached. **Architect's decision (NOT NULL
   handling, requirement 2):** delete the link row when either card or `child_project_id` belongs to the deleted
   project. This is the same rule `card_dependencies` already follows: a link between two cards is meaningless once
   one card is gone. It is safe because archiving the project first cancelled every open card of it. A child that
   lived in the deleted project has therefore ended, and its parent was already released by the sub-workflow resolver
   (`commands/subworkflows.ts:495`). The surviving card itself is never deleted, only the link row.

One rule violation:

3. **`ledger_entries`** are deleted when `source_desk_item_id IN (desk)`, whatever project the entry belongs to. An
   organisation-wide standing order (`project_id IS NULL`) recorded from an answer on this project's Desk item is
   therefore deleted with the project. That breaks the rule that rows of other projects are detached, not deleted.
   It is also a latent foreign-key failure: the `superseded_by` detach above it uses the narrower ownership
   (`project_id = $1 OR card_id IN cards`). An entry that supersedes such a standing order keeps pointing at a deleted
   row. Fix: detach `source_desk_item_id` on entries that are not owned, then delete only owned entries.

Not changed here: `agents.project_id` lost its key in 1302 and is handled by the allow-list update.
`threads` of kind `intake` are left alone on purpose (existing behaviour). Consult `shifts` whose `consultation_id`
points at a deleted consultation have no foreign key. They are left alone, as question shifts whose Desk items are
deleted are today. A missing consultation makes later reports on them return "not found".

### deleteOrgRows (requirement 5)

`deleteOrgRows` has no table list. It reads the columns and single-column foreign keys from the catalog. Any table
with `org_id` loses the organisation's rows, and so does any table pointing at a table that loses rows, recursively.
It retries a table that fails on a foreign key until everything is empty. `consultations` has `org_id`. The three
child tables point at `consultations`, and the `parent_id` self-reference is a single DELETE statement (NO ACTION is
checked at the end of the statement). So the wipe **already covers the consultation tables**. A consultation cannot
point into another organisation, because `openConsultation` checks the organisation of the project, card and agents.
No code change is needed. One regression test is added (below) so this stays true. No existing test seeds a
consultation before a wipe: `simulation-host.test.ts` > "wiping removes..." only checks workstations and events.

## Options

| | A. Explicit deletes and detaches in `deleteProjectRows` (chosen) | B. `ON DELETE CASCADE` / `SET NULL` migration | C. Make `deleteProjectRows` catalog-driven like `deleteOrgRows` |
|---|---|---|---|
| Fits the constraints | yes ("prefer explicit deletes", no FK change) | contradicts the card's constraint | no FK change, but large rewrite |
| Other-project rule | explicit per column | SET NULL would do it, but CASCADE on `cards` would delete other projects' consultations | needs a per-table ownership notion the catalog cannot give (workstation holds stay, interests detach, agents arrays) |
| Risk | low, same style as GWP-44 | DDL on live tables, hidden deletes | high: ownership semantics differ per table |
| Guard against the next table | schema test (catalog) | none | built in |

## Recommendation

Option A, together with a catalog-driven schema test that fails when a referencing table is not handled. No
migration and no foreign-key change.

## Design

### 1. `apps/server/src/projections/projects.ts`, `deleteProjectRows`

**a) Consultations.** Add this block right after the `workstation_holds` detach (line 56). It must come before the
`DELETE FROM desk_items` (line 131) and the `DELETE FROM cards` (line 162). It reuses the existing `cards` and `desk`
subqueries.

```ts
// Consultations (migrations 3070, 3072): the project's own go with their answerers, turns and refusals; one of
// another project (or of none) only loses its pointers into this project, nested ones included.
const consults = 'SELECT id FROM consultations WHERE project_id=$1';
await exec(tx, `UPDATE consultations SET parent_id = NULL WHERE parent_id IN (${consults})`, P);
for (const [col, doomed] of [
  ['card_id', cards],
  ['asker_card_id', cards],
  ['desk_item_id', desk],
  ['escalated_desk_item_id', desk],
] as const) {
  await exec(
    tx,
    `UPDATE consultations SET ${col} = NULL
      WHERE ${col} IN (${doomed}) AND project_id IS DISTINCT FROM $1::uuid`,
    P,
  );
}
for (const t of ['consultation_answerers', 'consultation_turns', 'consultation_refusals'])
  await exec(tx, `DELETE FROM ${t} WHERE consultation_id IN (${consults})`, P);
await exec(tx, 'DELETE FROM consultations WHERE project_id=$1', P);
```

Notes:

- The `parent_id` detach runs on every row whose parent is doomed, including the project's own nested rows. The
  owned rows are deleted a moment later anyway, so the final DELETE does not depend on parent-before-child order. A
  surviving child of another project keeps its `depth` and loses only the link.
- Owned consultations whose `card_id`, `asker_card_id` or Desk item points into this project need no detach, because
  they are deleted.
- An owned consultation can point at a Desk item outside the project (for example an organisation-level Ada item in
  `escalated_desk_item_id`). That item stays. Only the consultation row goes, which is the correct direction for the
  key.
- Keep the column names in a fixed list, as above. They are not user input.
- Update the doc comment of `deleteProjectRows`. Add consultations to "owned", and add "a consultation of another
  project" to the detached list. Migration 3070 says consultations are never deleted. Deleting the project is the one
  exception, and the comment should say so.

**b) Ledger (rule fix).** Replace the single ledger delete (line 126-130) with:

```ts
await exec(
  tx,
  `UPDATE ledger_entries SET source_desk_item_id = NULL
    WHERE source_desk_item_id IN (${desk})
      AND NOT (project_id IS NOT DISTINCT FROM $1::uuid OR card_id IN (${cards}))`,
  P,
);
await exec(tx, `DELETE FROM ledger_entries WHERE project_id=$1 OR card_id IN (${cards})`, P);
```

This must stay before `DELETE FROM desk_items`. The ownership test is the same as in the `superseded_by` detach at line
72, so the two are consistent.

**c) Sub-workflow links.** In "Rows hanging off the cards", next to `card_dependencies`:

```ts
// A sub-workflow run links two cards (possibly of two projects) and has no nullable key: the link goes when either
// side does (archiving the project already ended its children and released their parents).
await exec(
  tx,
  `DELETE FROM subworkflow_runs
    WHERE parent_card_id IN (${cards}) OR child_card_id IN (${cards}) OR child_project_id=$1`,
  P,
);
```

**d) Project graphs.** Add `'project_graphs'` to the "Project-level rows" loop (line 193-202),
`DELETE ... WHERE project_id=$1`. It has no keys other than `project_id`.

Nothing else changes: no command, route, shared type, web code or migration. `deleteInterest` gets the fix
through the shared projector.

### 2. Tests (new file `apps/server/test/project-delete-consultations.test.ts`)

Use the harness of `project-archive.test.ts`, `project-delete-chats.test.ts` and `consultations-core.test.ts`:
`createWorld`, `q`, `closeAdminPool`, `inRolledBackTransaction`, `rebuildProjections`, and the command functions
`openConsultation`, `endConsultation`, `recordConsultationRefusal`, `markConsultationDispatched` with `withAppendTx`.
For a nested consultation, use a fake consult shift (`fakeShift(agentId, consultationId)`, as in
`consultations-core.test.ts:52`) and pass it as `askerShiftId`. Make a second project with `POST /api/projects`,
as `project-archive.test.ts` does for `keepProjectId`. Archive, then delete through the real routes:
`POST /api/projects/:id/archive`, then `POST /api/projects/:id/delete { confirmKey }`.

**Test 1, deletion (AC 1, 2).** In project P1 seed:

- an open consultation on a P1 card, with `askerCardId` and `deskItemId` set to P1's card and Desk item;
- an ended consultation (`endConsultation`);
- a nested P1 consultation (parent = the open one, `askerShiftId` = consult shift);
- an escalated one, with `escalated_desk_item_id` set to a P1 Desk item. Append `ConsultationEscalated` through the
  store, or use a SQL UPDATE if no command fits;
- at least one row in each of answerers, turns (the question turn exists after open) and refusals
  (`recordConsultationRefusal`);
- a `subworkflow_runs` row and a `project_graphs` row for P1 (SQL INSERT is fine: both are plain projection rows);
- an organisation-wide ledger entry (`project_id` NULL) whose `source_desk_item_id` is a P1 Desk item.

Delete P1 and expect 200. Then assert that no row is left whose id is one of P1's consultation ids in `consultations`,
`consultation_answerers`, `consultation_turns` or `consultation_refusals`, and that no row of P1 is left in
`subworkflow_runs` or `project_graphs`. Also run the generic sweep: for every foreign key from the catalog (the same
query as test 3) that references `projects`, `cards`, `desk_items` or `consultations`, count the rows whose column is
in P1's id, card ids, Desk item ids or consultation ids. Each count must be 0. Collect these id sets before the
delete. On the base commit, test 1 fails with a 500 (FK violation). Run it once before the change to see that.

**Test 2, other project (AC 3).** In P2 (same organisation) seed a consultation with:

- `asker_card_id` = a P1 card;
- `desk_item_id` = a P1 Desk item;
- `escalated_desk_item_id` = a P1 Desk item;
- `parent_id` = a P1 consultation (`askerShiftId` of a P1 consult shift with `projectId: P2`);
- `card_id` = a P1 card. This one only through SQL (`UPDATE consultations SET card_id=...`), because the command
  ties `card_id` to the project. The schema allows it, and the rule must hold.

Give it one answerer, one turn and one refusal. After P1 is deleted the row still exists, with those five columns NULL
and every other column unchanged (compare a snapshot). Its answerers, turns and refusals are unchanged. The
organisation-wide ledger entry from test 1 still exists, with `source_desk_item_id` NULL. P2 and its cards are
untouched.

**Test 3, schema guard (AC 4).** Read the foreign keys from the catalog and check that `deleteProjectRows` handles
each one. Record the SQL the function runs; no hand-kept table list.

```ts
const FKS = `
  SELECT cl.relname AS "table", rcl.relname AS "refTable", k.confdeltype AS "onDelete",
         array_agg(a.attname::text ORDER BY a.attnum) AS columns
    FROM pg_constraint k
    JOIN pg_class cl ON cl.oid = k.conrelid AND cl.relnamespace = 'public'::regnamespace
    JOIN pg_class rcl ON rcl.oid = k.confrelid AND rcl.relnamespace = 'public'::regnamespace
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
   WHERE k.contype = 'f' AND rcl.relname = ANY($1::text[])
   GROUP BY k.oid, cl.relname, rcl.relname, k.confdeltype`;

await inRolledBackTransaction(async (db) => {
  const sql: string[] = [];
  const recorder = { query: (text: string, params?: unknown[]) => (sql.push(text), db.query(text, params)) };
  await deleteProjectRows(recorder as unknown as Tx, randomUUID()); // a project that does not exist: deletes nothing
  const { deleted, detached } = parseStatements(sql); // Set<table>, Set<`${table}.${column}`>
  const targets = ['projects', 'cards', 'desk_items', ...deleted];
  const fks = (await db.query(FKS, [targets])).rows;
  expect(uncovered(fks, deleted, detached)).toEqual([]);
});
```

- `parseStatements`: collapse whitespace. Every `DELETE FROM <t>` adds `t` to `deleted`. Every
  `UPDATE <t> SET <assignments> WHERE` adds `t.<c>` to `detached` for each `<c> = NULL` in the assignments. Some
  statements set more than one column, for example `workstation_holds` and `cards ... phase_id`.
- `uncovered`: a foreign key counts as handled when `onDelete` is `c`, `n` or `d` (the database cascades or nulls it),
  or when its table is in `deleted`, or when every one of its columns is in `detached`. Return
  `"<table>(<columns>) -> <refTable>"` strings, so a failure names the table that is missing.
- `targets` includes every table the function deletes from, not only the three the card names. So a table pointing at
  `consultations`, `threads`, `project_repos` and so on is caught too, which is the GWP-44 class of bug. In my audit,
  every such key is handled once the changes above are in. If the first run shows one more, fix it in
  `deleteProjectRows` under the same rule (owned rows deleted, other projects' rows detached). Do not add an
  exemption list. If it cannot be fixed that way, stop and ask.
- **Self-check (the test plan's "verify it fails").** A second case in its own `inRolledBackTransaction`: run
  `CREATE TABLE fk_probe_uncovered (id uuid PRIMARY KEY, card_id uuid REFERENCES cards(id))` on `db`, then the same
  steps. Expect `uncovered(...)` to equal `['fk_probe_uncovered(card_id) -> cards']`. Optionally add a probe with
  `ON DELETE CASCADE` and expect it to count as handled. Run every statement of these cases on `db`, never `q()`: the
  helper's comment warns that `q()` blocks on the lock.

**Test 4, nothing else changes (AC 5).** Delete a project with no consultations, no graph and no sub-workflow; expect
200 and the project gone. Then run the existing suites: `projects.test.ts`, `project-archive.test.ts`,
`project-delete-chats.test.ts`, `journeys-project-delete.test.ts`, `journey-waits-project-delete.test.ts`,
`consultations-core.test.ts`.

**Test 5, replay.** After tests 1 and 2, `rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store)` must not throw,
and P1's consultations stay absent. Columns set only by SQL in the setup are not replayed. Assert only what the events
produce.

**Test 6, wipe (requirement 5).** In a separate organisation (a second `createWorld({ listen: false })`, as
`org-agents.test.ts` does), or the same world at the end of the file: seed open, nested and ended consultations with
answerers, turns and refusals. Then
`await inRolledBackTransaction(async (db) => { await deleteOrgRows(db as unknown as Tx, orgId, []); ... })`
and assert on `db` that no consultation row of that organisation, and none of its child rows, is left. This passes on
the base commit. It guards the generic discovery.

Run, with a hang limit:
`timeout 900 pnpm --filter @aom/server exec vitest run test/project-delete-consultations.test.ts test/project-archive.test.ts test/project-delete-chats.test.ts test/projects.test.ts test/journeys-project-delete.test.ts test/journey-waits-project-delete.test.ts test/consultations-core.test.ts`

## Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| A project with open, closed, nested and escalated consultations, with answerers, turns and refusals, is deleted without an error | 1a (and 1b, 1c, 1d for the other blockers) | 1 |
| No row of the deleted project is left in the consultation tables or any FK-linked table | 1a-1d | 1 (explicit plus the catalog sweep) |
| Another project's consultation pointing at a deleted card, Desk item or consultation still exists, detached | 1a detaches with `project_id IS DISTINCT FROM $1` | 2 |
| A schema test reads the FKs from the database and fails on an unhandled new table | recorded statements against `pg_constraint` | 3 (with the probe self-check) |
| A project with no consultations deletes as before | statements that match nothing | 4 and the existing suites |
| Requirement 5, `deleteOrgRows` | already covered, no change | 6 |

## Risks

- **Deleting other projects' rows by mistake.** Every consultation statement is keyed on `project_id=$1` or on
  `IS DISTINCT FROM $1`. Test 2 snapshots the surviving row.
- **The ledger change alters behaviour.** An organisation-wide entry linked to a project Desk item used to be deleted;
  now it is kept and detached. That is the rule the card states, and it removes a latent FK failure. Test 2 covers it.
- **Sub-workflow link removal.** This is safe because archiving ended the project's cards first. If a parent in
  another project were somehow still `open` on a child of the deleted project, it would stay waiting. The archive step
  makes this unreachable, but it is worth a line in the PR description.
- **An event arriving after the delete for a deleted consultation** (a late turn report or a deadline sweep). The
  commands load the consultation row first and find nothing. The projector UPDATEs then match nothing. Only an INSERT
  into a child table could fail, and no command reaches one without the parent row.
- **Production** runs GuildwiseHQ as the `core` submodule of guildwise-cloud. It gets the fix when the submodule is
  bumped. The `project_graphs` miss means many production projects cannot be deleted today, so that bump is worth
  doing soon.
- **Merge order with GWP-647, GWP-648 and GWP-649.** They touch the consult RPC, card facts and the consultation
  commands. None of them touches `projections/projects.ts`, so no overlap.
