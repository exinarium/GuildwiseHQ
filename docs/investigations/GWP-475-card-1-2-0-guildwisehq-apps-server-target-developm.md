# Restore id sequences of saved tables after a projection rebuild

Module: `apps/server` only. Target branch: `development`. No schema migration.

## 1. Question

`rebuildProjections` (`apps/server/src/projections/rebuild.ts`) copies the operational ("saved") tables to temp tables,
runs `TRUNCATE <projection tables> RESTART IDENTITY CASCADE`, replays the events and then puts the saved rows back with
`INSERT INTO <t> SELECT * FROM _save_<t> WHERE <restoreWhere>`. The CASCADE empties the saved tables too, and
`RESTART IDENTITY` restarts every sequence owned by a column of **every** truncated table, cascaded ones included. The
rows come back with their old ids, but the sequences now stand at their start value. The next insert without an explicit
id gets id 1, 2, ... and fails with a duplicate key. For `api_webhook_attempts` the HTTP request has already gone out by
then, so the receiver gets the retry twice.

How do we make every saved table's sequence safe after the restore, without a fixed list of tables, and test it so that a
future saved table is covered automatically?

## 2. Findings

### 2.1 Which saved tables own a sequence today

Sequence-owning columns in the migrations (bigserial, serial, or `GENERATED ... AS IDENTITY`), checked against `SAVED`
(rebuild.ts:9-161):

| Table | Column | Kind | Saved? |
|---|---|---|---|
| `org_api_log` (3058) | `id` | bigserial | **yes** |
| `api_webhook_attempts` (3061) | `id` | bigserial | **yes** |
| `relay_requests` (2751), `devops_audit` (2180), `login_failures`, `render_worker_log` (3020), `platform_deploy_audit`, `platform_diag_access` (2160), `blog_api_log` (1450) | `id` | bigserial | no (not reached by the CASCADE, so their sequences are not reset) |
| `schedule_attempts` (1314), `agent_review_log` (0900), `card_activity` (1102), `card_transitions` (0007), `events.seq` (0001) | `id` / `seq` | identity | no (projection tables or not truncated) |
| `thread_participants.ord` (2560) | `ord` | bigserial | no (projection table: reset is correct, it is rebuilt from events) |

So today exactly two saved tables are affected. The Guildwise-Cloud extension's preserved tables (billing_*, support_*,
commercial_licenses, email_verifications) have no owned sequence in its migrations (only a signup-hardening table has a
bigserial, and it is not preserved). The fix still must not depend on that: it reads the catalogue.

### 2.2 Ids are used for ordering

`org_api_log` is listed `ORDER BY at DESC, id DESC` (commands/org-keys.ts:230) and updated by id (org-keys.ts:470).
`api_webhook_attempts` is listed `ORDER BY id` (public-api/events/webhooks.ts:311, 425). Setting the sequence only to
`MAX(id) + 1` would avoid collisions, but it could hand out ids **lower** than ids handed out before the rebuild (when the
newest rows were pruned or dropped by `restoreWhere`). That would break "newer row = higher id". The sequence should
therefore never end up behind where it stood before the rebuild.

### 2.3 Transaction behaviour

- `TRUNCATE ... RESTART IDENTITY` is transactional: PostgreSQL gives the reset sequences a new relfilenode, which a
  rollback throws away.
- `setval` is normally **not** rolled back. But here it runs after the TRUNCATE in the same transaction, on the
  sequence's new relfilenode, so a rollback also throws away the `setval`. If a saved table were somehow not reached by
  the CASCADE (an extension mistake), its sequence would not be reset. A `setval` that survived a rollback could then only
  move the sequence forward (see the formula in 3.2). That is never harmful.
- The whole rebuild holds `pg_advisory_xact_lock(7311)`. From the TRUNCATE on it also holds ACCESS EXCLUSIVE on every
  truncated table. Concurrent inserts into a saved table block until the commit, then draw from the resynced sequence.

### 2.4 Restore of identity ALWAYS columns (not in scope, a trap to know)

`INSERT ... SELECT *` into a table with a `GENERATED ALWAYS AS IDENTITY` column fails without
`OVERRIDING SYSTEM VALUE`. No saved table has one today. The resync handles identity sequences (`setval` works on them,
and the catalogue query below finds them). A future saved table with an ALWAYS identity would already fail at the
restore insert, loudly and inside the transaction. Changing the restore insert is outside this card ("do not change what
is saved"). It is noted as a follow-up only.

## 3. Options and recommendation

### 3.1 Options

| Option | Collision-safe | Ids stay monotonic | Generic | Notes |
|---|---|---|---|---|
| A. Drop `RESTART IDENTITY`, restart only projection-table sequences explicitly | yes | yes | needs a catalogue split between projection and saved sequences | Changes TRUNCATE behaviour; the card forbids it unless shown equivalent. More moving parts. |
| B. After restore: `setval(seq, MAX(col)+1, false)` | yes | **no** (can go below the old position) | yes | Simplest, but reuses ids of pruned or filtered rows (2.2). |
| C. **Read each owned sequence's next value before the TRUNCATE. After restore set next = GREATEST(old next, MAX(col)+1, min)** | yes | yes | yes | Net effect: the rebuild leaves saved tables' sequences as if never touched, and never below the data. |

**Recommendation: C.** It keeps the TRUNCATE as it is, keeps event-built tables unchanged, and satisfies "never move
backwards, never collide". It is a few lines more than B.

### 3.2 Value rule

For each owned ascending sequence (`seqincrement > 0`):

```
next_before = is_called ? last_value + increment : last_value      -- read before the TRUNCATE
target      = GREATEST(next_before, COALESCE(MAX(col), 0) + 1, seqmin)
setval(seq, target, false)                                          -- next nextval() returns target
```

- Empty table, sequence never used: `next_before = start (1)` → next value 1.
- Empty table whose sequence had advanced: stays where it was (allowed: "not below 1").
- Rows present: next value > MAX(id) and ≥ the pre-rebuild position.
- `target > seqmax`: `setval` raises, and the rebuild rolls back. That is correct: the sequence would be exhausted anyway.
- Descending sequences (`seqincrement < 0`): none exist. Skip them (leave them untouched) with a code comment. Do not throw:
  a saved table must not make the rebuild fail.

## 4. Design

### 4.1 `apps/server/src/projections/rebuild.ts`

Add two exported functions next to `unsavedCascadeTargets`, and call them in `rebuildProjections`.

```ts
/** A sequence owned by a column of a saved table (serial, bigserial or identity), with where it stood before the rebuild. */
export interface OwnedSequence {
  table: string;
  column: string;
  sequence: string; // regclass text, already quoted where needed
  increment: string; // bigint as text
  min: string;
  nextBefore: string; // the value the next nextval() would have returned before the TRUNCATE
}

/** The sequences owned by columns of `tables` (pg_depend: 'a' = serial / OWNED BY, 'i' = identity), from the catalogue. */
export async function ownedSequences(db: Queryable, tables: string[]): Promise<OwnedSequence[]> {
  // "table" and "column" are reserved words in SQL: alias them quoted (or use other names)
  const found = await rows<{ table: string; column: string; sequence: string; increment: string; min: string }>(
    db,
    `SELECT c.relname AS "table", a.attname AS "column", s.oid::regclass::text AS sequence,
            sq.seqincrement::text AS increment, sq.seqmin::text AS min
       FROM pg_class c
       JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid AND d.refobjsubid > 0
                       AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       JOIN pg_sequence sq ON sq.seqrelid = s.oid
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[])
      ORDER BY 1, 2`,
    [tables],
  );
  const out: OwnedSequence[] = [];
  for (const f of found) {
    // the sequence relation itself: exact state (pg_sequence_last_value() hides last_value when is_called is false)
    const st = (await rows<{ last: string; called: boolean }>(db, `SELECT last_value::text AS last, is_called AS called FROM ${f.sequence}`))[0]!;
    const nextBefore = st.called ? (BigInt(st.last) + BigInt(f.increment)).toString() : st.last;
    out.push({ table: f.table, column: f.column, sequence: f.sequence, increment: f.increment, min: f.min, nextBefore });
  }
  return out;
}

/** After the restore: every owned sequence's next value is past the restored rows and never behind where it was. */
export async function resyncSequences(db: Queryable, owned: OwnedSequence[]): Promise<void> {
  for (const o of owned) {
    if (BigInt(o.increment) <= 0n) continue; // descending sequences: none exist; left untouched
    await exec(
      db,
      `SELECT setval($1::regclass, GREATEST($2::bigint, COALESCE((SELECT max("${o.column}") FROM "${o.table}"), 0)::bigint + 1, $3::bigint), false)`,
      [o.sequence, o.nextBefore, o.min],
    );
  }
}
```

Notes for the builder:
- Use `rows`/`exec` from `../db/sql.ts`. Return bigint values as text and do the arithmetic in `BigInt` or in SQL. Never
  use JS `number`.
- Identifier quoting follows the file's existing style (`"${t}"`). Table names come from `SAVED` / `extraSaved` (code,
  not user input). Column and sequence names come from the catalogue. `s.oid::regclass::text` is already a valid,
  quoted-if-needed name.
- `exec` with a `SELECT setval(...)` is fine. A single SQL statement or a `DO` block are both acceptable; the shape above
  is simplest to read.

In `rebuildProjections`:

```ts
const saved = [...SAVED, ...store.extraSaved];
// ... unsaved check, CREATE TEMP TABLE copies (unchanged) ...
// Saved tables' sequences: the CASCADE below restarts them too (RESTART IDENTITY), but their rows come back with their ids.
const sequences = await ownedSequences(tx, saved.map((s) => s.table));   // NEW, right before the TRUNCATE
await exec(tx, `TRUNCATE ... RESTART IDENTITY CASCADE`);                 // unchanged
// ... replay (unchanged) ...
for (const s of saved) await exec(tx, `INSERT INTO ... SELECT * FROM _save_...`); // unchanged
await resyncSequences(tx, sequences);                                    // NEW, right after the restore loop
// ... users / workstations / shifts / leases updates (unchanged) ...
```

Read the state right before the TRUNCATE (after the temp copies) so it is as fresh as possible. Update the function's doc
comment with one sentence: saved tables keep their ids and their sequences' positions.

### 4.2 Not changed

- `apps/server/scripts/projections-rebuild.ts`: no change. It gets the fix through `rebuildProjections`.
- `SAVED`, the `restoreWhere` filters, the TRUNCATE statement, the replay and event-built tables are unchanged.
- No migration.

### 4.3 CHANGELOG

Add one line under `## [Unreleased]` → `### Fixed` in the root `CHANGELOG.md`, for example: "After a projection rebuild,
new API request log rows and webhook attempts no longer fail with a duplicate key (and a retried webhook is no longer
sent twice): the rebuild keeps the id sequences of the tables it preserves."

## 5. Test design: new `apps/server/test/rebuild-sequences.test.ts`

Use `createWorld` (helpers/world.ts) and `q`, `closeAdminPool`, `inRolledBackTransaction` (helpers/db.ts), the same
setup as `rebuild-operational.test.ts`.

### 5.1 Discovery (independent of the fix)

```ts
const savedTables = () => [...SAVED, ...w.t.app.ctx.store.extraSaved].map((s) => s.table);
// independent check of the catalogue: every column of a saved table with pg_get_serial_sequence() (serial and identity)
SELECT table_name AS "table", column_name AS "column", pg_get_serial_sequence(format('%I', table_name), column_name) AS sequence
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = ANY($1)
   AND pg_get_serial_sequence(format('%I', table_name), column_name) IS NOT NULL
```

- Assert the list equals what `ownedSequences(pool, savedTables())` returns (table, column and sequence), so the fix and
  the test agree. `pg_get_serial_sequence` returns a schema-qualified name (`public.x_id_seq`) and `regclass::text`
  does not: compare `pg_get_serial_sequence(...)::regclass::text`.
- Sanity only: the list is non-empty and contains `org_api_log` and `api_webhook_attempts`. These are the only places the
  names may appear (test plan item 1). Nothing else in the test is keyed by a table name.

### 5.2 Generic row filler (the part that makes new tables covered without changing the test)

A small helper, in the test file or `test/helpers/row-fill.ts`. `fill(db, table, n)` inserts `n` rows **without** the
sequence column, using the catalogue:

- For each column that is `NOT NULL`, has no default and is not sequence-owned, choose a value:
  - **Single-column foreign key**: `SELECT <refcol> FROM <reftable> LIMIT 1`. If the referenced table is empty and is a
    saved table, `fill` it first (recursively, one row). If it is a projection table, the world provides rows (users,
    organizations, workstations, projects); otherwise throw `cannot fill <table>.<col>: <reftable> is empty`.
  - **CHECK with a literal list** on that column (`pg_constraint` contype 'c', `conkey = {attnum}`, definition
    `... = ANY (ARRAY['a'::text, ...])` or `IN (...)`): take the first literal.
  - **Array type**: a one-element array of the element type's value (satisfies `cardinality(...) > 0` checks).
  - **Scalar by type**: uuid → `gen_random_uuid()`; text/varchar → a unique string (`fill-<table>-<col>-<i>-<random>`,
    so UNIQUE text columns such as `org_api_keys.key_hash` do not clash); smallint/int/bigint/numeric → 1;
    boolean → false; timestamptz/timestamp/date → now(); json/jsonb → `'{}'`; inet → `'127.0.0.1'`; bytea → `'\x00'`;
    enum → its first label. An unknown type throws with the table and column name.
- Nullable columns without a default are left NULL. Columns with a default use it.
- `fill` returns nothing. The test then reads `MAX(col)` and the rows itself.

For today's tables this fills `org_api_keys → org_api_log` and
`org_api_keys → api_webhooks → api_webhook_deliveries → api_webhook_attempts`. Their constraints are all covered by the
rules above (I checked migrations 3058 and 3061: `cardinality > 0` arrays, `card_access IN ('own','all')`,
`status IN (...)`, the UNIQUE `key_hash`). Each `restoreWhere` filter then keeps the rows, because the parents are real
rows of saved tables and the world's users and organizations.

If a future saved table cannot be filled by these rules, the test fails with the table and column name. That is the
intended signal; it never passes silently. Guard against a silent pass: after the rebuild, assert each table's row count
and `MAX(col)` equal the values before the rebuild (a row dropped by `restoreWhere` fails the test).

### 5.3 Cases

Read a sequence's next value without consuming it: `SELECT last_value, is_called FROM <seq>`, then
next = is_called ? last_value + increment : last_value.

1. **Empty saved tables** (first `it`, fresh world, so the sequence tables are empty): rebuild, then for each discovered
   table `fill(1)` succeeds and the new id is ≥ 1. If an earlier step of the shared world left rows, empty the tables
   generically first: in reverse discovery order, `DELETE` the children before the parents.
2. **Filled tables**: `fill(5)` each (ids advance to 5+). Snapshot each table
   (`SELECT to_jsonb(t) ... ORDER BY <col>`). Rebuild. Assert:
   - the snapshot is identical (ids and contents kept);
   - next value > MAX(col) for every discovered sequence;
   - `fill(1)` in each succeeds (no `23505`) and the new id > the previous MAX.
3. **Twice in a row**: rebuild, rebuild, then `fill(1)` in each succeeds with a new id > the previous MAX. Also assert
   the sequence did not move backwards: the next value after the rebuilds is ≥ the value before them.
4. **Ids never go backwards** (covers 2.2): for one discovered table, read its sequence's next value N. Delete its
   highest row (or all its rows). Rebuild. Assert the next value is still ≥ N. Pick the table generically (the first
   discovered one), not by name.
5. **Rollback leaves the sequences alone** (recommended, constraint 5): inside `inRolledBackTransaction`, use the fake-pool
   trick from `rebuild-operational.test.ts:250-257` (BEGIN/COMMIT become no-ops), so `rebuildProjections` runs inside
   the outer transaction. After the ROLLBACK, `last_value, is_called` of every discovered sequence equal the values from
   before. Do every step on `db` inside the callback, as the helper's comment requires.

Existing tests `rebuild.test.ts`, `testing-rebuild.test.ts` and `rebuild-operational.test.ts` must pass unchanged. They
cover saved tables without sequences (most of `SAVED`) and the "saved rows keep ids and contents" property.

## 6. Acceptance criteria → design

| Acceptance criterion | Covered by |
|---|---|
| Insert into every saved table with a sequence succeeds after a rebuild | `resyncSequences` (4.1); test cases 2 and 3 |
| Next value > MAX(id) of the restored rows | value rule (3.2); case 2 asserts it per sequence |
| Derived from the saved list + catalogue, no fixed names | `ownedSequences(saved.map(...))` with pg_depend; the test uses `SAVED + extraSaved` and `pg_get_serial_sequence`; names appear only in the sanity check |
| New test iterates the saved tables itself | discovery (5.1) + generic filler (5.2) |
| Tables without a sequence, and empty tables, do not fail | the catalogue query simply returns no row for them; case 1; the existing rebuild tests |
| Existing rebuild tests pass; saved rows keep ids and contents | restore unchanged; case 2 snapshot |
| Core CI 'Server tests' green | see 7 |

## 7. Risks and notes

- **Baseline red tests (GWP-474).** `development` already has 4 failing server tests. Before changing anything, run the
  server suite once on the base commit (`fbadafd62`) and write the 4 failing test names in the handoff. Do not count them
  against this fix, and do not fix them here.
- **The test database.** Tests use `aom_test_core` (or `aom_test_<run id>`) with core migrations only. The shared
  `aom_test` holds the hosting extension's tables, and the rebuild guard refuses a rebuild there (vitest.config.ts
  comment). Run the new test on the suite's own database, as the other rebuild tests do.
- **bigint in node-pg** comes back as a string. Keep values as text or BigInt end to end.
- **The filler is test code that reads the catalogue.** Keep it small and readable, with one comment per rule. If it grows
  past about 100 lines, move it to `test/helpers/row-fill.ts`.
- **GENERATED ALWAYS identity in a future saved table** fails at the existing restore insert, not in the resync (2.4).
  Follow-up suggestion only.
- **Guildwise-Cloud** consumes `@aom/server`. Its preserved tables have no sequences today, but they are covered the same
  way through `store.extraSaved`. No change there.
