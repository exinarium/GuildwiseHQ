# GWP-182: Desk: re-arm items released while their merged card was parked in QA

Backlog item: d17c19bc-60aa-4036-94f3-56d52f2d9cfd (found on GWP-115).

## Question

Before GWP-115, a blocking question raised on a merged card in `qa_steps` or `manual_qa` was released at once ("For
your information"), while the card stayed blocked on it. GWP-115 changed `cardSettledSql` so a merged card in QA that is
parked on an open Desk item is still live, which fixes new items. Items released under the old rule stay released. How
do we re-arm them once, with the same rule, without touching anything else?

## Findings

### The rule as it stands (after GWP-115)

`apps/server/src/queries/desk-attention.ts`:

- `cardParkedOnDeskSql(c)` (line 19): `c.status = 'blocked'` and a `card_blockers` row for `c` whose desk item is open.
- `cardSettledSql(c)` (line 26): done/cancelled, or merged (`finalize_result->>'mergeCommit'`) and in `qa_steps` /
  `manual_qa` **and not** `cardParkedOnDeskSql(c)`.
- `DESK_WAITING_SQL` (line 77): `d.status='open' AND d.released_at IS NULL AND DESK_HOLDS_SQL AND DESK_SUBJECT_LIVE_SQL`.
  `DESK_SUBJECT_LIVE_SQL` uses `cardSettledSql` over the held cards (`card_id` plus `affected_card_ids`).

So an old item on a parked merged card is already "live" by `DESK_SUBJECT_LIVE_SQL`. It shows as FYI only because
`released_at` is set. Clearing `released_at` / `released` is enough to make it Waiting on you. No other column decides
the classification.

### The precedent for re-arming

`rearmMergedQuestion` (`apps/server/src/projections/desk-attention.ts:168`) is the only re-arm path:

```ts
UPDATE desk_items SET released_at=NULL, released=NULL, updated_at=$2,
       attention_trail = attention_trail || $3::jsonb WHERE id=$1
-- trail entry: { at, kind: 'waiting_again', note: `${ref} still needs you: a new question was merged into this one`, eventSeq }
```

It adds no event and creates no desk item. The push for a re-armed survivor comes from `push/notifier.ts:256`
(`onMergedQuestion`). It runs only for a `QuestionMerged` event and matches the trail entry by
`t->>'eventSeq' = <that event's seq>`. A migration appends no event, and its entry has `eventSeq: null`, so it can never
trigger a push. This meets the "no notifications" constraint with no extra code.

The trail reader (`queries/desk.ts:600`, `attentionOf`) and the shared schema (`DeskAttentionStepSchema`,
`packages/shared/src/api/desk.ts:52`) read only `at`, `kind` and `note`. Extra keys such as `cardId` and `source` are
ignored, and `releaseStaleHolds` already writes them.

### The migration precedent

`data-migrations/desk-attention-release.ts` (`desk-attention-release-2026-12`, last in `DATA_MIGRATIONS`) is the closest
model. It is global (not per organisation), checks `data_migrations` first, takes its own advisory lock (7360), checks
again under the lock, does the work in `withTx`, inserts into `data_migrations ... ON CONFLICT (name) DO NOTHING` with a
JSON summary, and logs a count. `runDataMigrations` also holds a global lock around the whole list. The per-migration
lock exists so the function stays safe when called on its own (tests do this). Advisory lock ids 7300–7360 are in use;
**7361 is free**.

### Rebuild consistency

`desk_items` is a projection. On a rebuild, the events replay through the current projectors. At `QuestionRaised` for a
card that is already merged and in QA, `releaseStaleHolds` now finds the item live, so it is not released. A rebuild
therefore gives the same Waiting on you state this migration produces. Only the two trail entries (the old `released`
and the new `waiting_again`) are missing, and the trail is informational. Writing the projection directly is acceptable,
as `desk-attention-release-2026-12` already does.

### Run order with `desk-attention-release-2026-12`

No conflict. The release migration picks only `released_at IS NULL` items whose subject is not live. With the GWP-115
rule, a parked merged card is live, so it never releases these items. The new migration picks only `released_at IS NOT
NULL` items. If both run in the same boot (a fresh database), the release runs first and leaves parked items alone, and
the re-arm then fixes the old ones. After the re-arm, later card events call `releaseStaleHolds`, which still finds the
item live and leaves it alone. Once the question is answered, the normal `unblock` path closes the item.

## Options

| | Option | Verdict |
|---|---|---|
| A | Select with `NOT cardSettledSql(c)` (as `rearmMergedQuestion` does) | No. It also matches any open card (not merged, another stage). The card says to leave those alone. |
| B | Select merged + QA stage + `cardParkedOnDeskSql(c)` through this item's own `card_blockers` row, plus a "would be waiting" guard | **Chosen.** Reuses the shared fragments and matches the card's conditions exactly. The guard makes sure every re-armed item lands in Waiting on you. |
| C | Add a reusable `rearmParkedHolds()` in `projections/desk-attention.ts` | Not needed for a one-off. The card treats that file as read-only reuse. Keep the logic in the migration file. |

## Recommendation and design

### Files

1. **New** `apps/server/src/data-migrations/desk-attention-rearm.ts`, migration name `desk-attention-rearm-2026-12`.
2. **Edit** `apps/server/src/data-migrations/index.ts`: import `migrateDeskAttentionRearm`. Add an export block
   (`DESK_ATTENTION_REARM_MIGRATION`, `type DeskAttentionRearmReport`, `migrateDeskAttentionRearm`) after the
   desk-attention-release one. Append `{ name: 'desk-attention-rearm-2026-12', run: (env) => migrateDeskAttentionRearm(env) }`
   **after** `desk-attention-release-2026-12`.
3. **New test** `apps/server/test/desk-attention-rearm-migration.test.ts`.

No schema migration, no web change, no change to `rearmMergedQuestion`, `cardSettledSql` or `DESK_WAITING_SQL`.

### Selection (one query, inside the transaction)

```ts
import {
  cardParkedOnDeskSql,
  DESK_HOLDS_SQL,
  DESK_SUBJECT_LIVE_SQL,
} from '../queries/desk-attention.ts';

const items = await rows<{ id: string; card_id: string; card_ref: string }>(
  tx,
  `SELECT d.id, pc.id AS card_id, pc.ref AS card_ref
     FROM desk_items d
     JOIN LATERAL (
       SELECT c.id, c.ref
         FROM card_blockers b JOIN cards c ON c.id = b.card_id
        WHERE b.desk_item_id = d.id
          AND c.finalize_result->>'mergeCommit' IS NOT NULL
          AND c.stage IN ('qa_steps','manual_qa')
          AND ${cardParkedOnDeskSql('c')}
        ORDER BY c.ref LIMIT 1) pc ON TRUE
    WHERE d.status = 'open' AND d.released_at IS NOT NULL
      AND ${DESK_HOLDS_SQL} AND ${DESK_SUBJECT_LIVE_SQL}
    ORDER BY d.created_at, d.id
    FOR UPDATE OF d`,
);
```

Notes:

- The join goes through **this item's own** `card_blockers` row (`b.desk_item_id = d.id`). `cardParkedOnDeskSql(c)` on
  its own only says "parked on *some* open item", which is not enough.
- `cardParkedOnDeskSql('c')` supplies the "blocked" part of the rule (`c.status = 'blocked'`), so the rule is not copied.
  The merged + QA-stage part is written out because `cardSettledSql` keeps it inline and offers no separate fragment.
  Using `NOT cardSettledSql` is wrong here (option A).
- `DESK_HOLDS_SQL AND DESK_SUBJECT_LIVE_SQL` is `DESK_WAITING_SQL` without the `released_at IS NULL` term. It only
  narrows the selection: an item is re-armed only when clearing the release really puts it under Waiting on you. For
  real data (a blocking question whose `card_id` / `affected_card_ids` include the card) it is always true. If the
  builder finds a variable clash in the fragments (they use aliases `d`, `hc`, `pb`, `pd`, `ac`; this query adds `b`,
  `c`, `pc`), rename the local aliases, never the fragments.
- `LATERAL ... LIMIT 1` gives one row per item even when a merged question parks several cards. The note names the
  first ref, as `rearmMergedQuestion` does (`ORDER BY hc.ref LIMIT 1`).
- If `FOR UPDATE OF d` with a LATERAL subquery gives the builder trouble, drop it. The guarded UPDATE below is enough.

### Update (per item, same transaction)

```ts
const at = clock.now();
const atIso = at.toISOString();
const note = `${it.card_ref} still needs you: it is merged but still waits on this question`;
const done = await rows(
  tx,
  `UPDATE desk_items SET released_at=NULL, released=NULL, updated_at=$2,
          attention_trail = attention_trail || $3::jsonb
    WHERE id=$1 AND status='open' AND released_at IS NOT NULL
    RETURNING id`,
  [it.id, at, JSON.stringify([
    { at: atIso, kind: 'waiting_again', note, cardId: it.card_id, eventSeq: null, source: 'backfill' },
  ])],
);
if (done.length) report.rearmed.push({ id: it.id, ref: it.card_ref });
```

Only `released_at`, `released`, `updated_at` and `attention_trail` change. `blocking`, `status`, `card_blockers` and
the cards stay as they are.

### Trail note wording (decision on the planner's open point 1)

Keep `kind: 'waiting_again'` and the `"<REF> still needs you: <why>"` shape of `rearmMergedQuestion`, but do **not**
reuse its reason clause. "a new question was merged into this one" would be false here, and the owner reads it in the
trail. The note is:

> `GWP-45 still needs you: it is merged but still waits on this question`

The desk and the trail treat both paths alike, because they key on `kind` only. `eventSeq: null` and
`source: 'backfill'` match the backfill entries `releaseStaleHolds` writes (open point 2).

### Wrapper (copy of the release precedent)

```ts
export const DESK_ATTENTION_REARM_MIGRATION = 'desk-attention-rearm-2026-12';
const LOCK_ID = 7361;
export interface DeskAttentionRearmReport { rearmed: Array<{ id: string; ref: string }> }

export async function migrateDeskAttentionRearm(env: DataMigrationEnv): Promise<DeskAttentionRearmReport | null> {
  const { pool, clock, log } = env;
  const done = () => one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [DESK_ATTENTION_REARM_MIGRATION]);
  if (await done()) return null;
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    if (await done()) return null;
    const report = await withTx(pool, async (tx) => {
      const r = await rearm(tx, clock.now());          // selection + updates above
      await exec(tx, `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1,$2,$3)
                      ON CONFLICT (name) DO NOTHING`, [DESK_ATTENTION_REARM_MIGRATION, clock.now(), JSON.stringify(r)]);
      return r;
    });
    log(`${DESK_ATTENTION_REARM_MIGRATION}: ${report.rearmed.length} item(s) waiting on you again`);
    return report;
  } finally { /* unlock + release, as desk-attention-release.ts */ }
}
```

One difference from the precedent: the `data_migrations` insert goes **inside** the same `withTx`. The re-arm and its
record then commit together, so a failure leaves neither (the card's "no partial update" constraint). Add a doc comment
in the style of the other migrations that keeps the backlog id out of the code (no card refs in code). Describe the
behaviour only.

### Risks

- **Wrong items re-armed**: limited by the exact join plus the waiting guard. Controls in the test cover every excluded
  case.
- **Push sent by mistake**: impossible, since no event is appended and `eventSeq` is null (see notifier finding). The test
  can assert no `waiting_again` push by checking that no event was appended (optional).
- **Shared test database (GWP-160)**: see the test plan. The test must not leave rows behind that other files see.

## Test design (`apps/server/test/desk-attention-rearm-migration.test.ts`)

Follow `desk-attention.test.ts`: `createWorld`, `seed` events, `q` for writes "past the projector", the `/api/desk`
route for classification. Use the env shape from `two-factor-reseal.test.ts`
(`{ pool: w.t.app.ctx.pool, store, clock: w.t.clock /* or the app clock */, log, secretKey, twoFactorKey }`).

Isolation and the shared database:

- `beforeEach`: `TRUNCATE desk_items, ledger_entries CASCADE` (this also clears `card_blockers`), as
  `desk-attention.test.ts` does, and `DELETE FROM data_migrations WHERE name = DESK_ATTENTION_REARM_MIGRATION`. The app
  boot has already run and recorded the migration, so the test must remove that row to run it.
- `afterAll`: re-insert or leave the row recorded (each case ends with a run that records it), truncate `desk_items`
  again, then close the world and the admin pool. No DDL, no schema change, nothing other test files depend on.

Seeding "released under the old rule" (the same technique as the backfill test):

1. `card = await w.card(); await finalize(card.id, stage); id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] })`.
   With GWP-115 this item is Waiting on you, the card is `blocked` and a `card_blockers` row exists.
2. Write the old release past the projector:
   `UPDATE desk_items SET released_at=$2, released=$3::jsonb, attention_trail = attention_trail || $4::jsonb WHERE id=$1`
   with `released = { at, reason: 'merged', cardId, cardRef, eventSeq: '1', source: 'event' }` and one `released` trail
   entry. Check that `(await item(id)).attention === 'fyi'` before migrating.

Cases:

| # | Seed | Expect |
|---|---|---|
| 1 | A: card in `qa_steps`, item released | `released_at`/`released` null, exactly one `waiting_again` entry with the note above, Desk `attention: 'waiting'`, counted in `counts.waiting` |
| 2 | B: card in `manual_qa`, item released | same as 1 |
| 3 | not merged: `raise` blocking on an unfinalized card, then release it past the projector | unchanged |
| 4 | other stage: as A, then `UPDATE cards SET stage='review'` | unchanged |
| 5 | not blocked: as A, then `UPDATE cards SET status='queued'` | unchanged |
| 6 | closed: as A, then `UPDATE desk_items SET status='answered'` | unchanged |
| 7 | not released: as A without the release write | unchanged (no trail entry added, still waiting) |
| 8 | no blocker row: a second item on card A, released, `DELETE FROM card_blockers WHERE desk_item_id=<it>` (card A stays parked by A's own item) | unchanged, which proves the join is on the item's own row |
| 9 | run `migrateDeskAttentionRearm` again, then `runDataMigrations(env)` | returns `null`, nothing changes, still one `waiting_again` per item |
| 10 | empty desk (only the truncation) | report `{ rearmed: [] }`, `data_migrations` row present, summary `{"rearmed":[]}` |
| 11 | `DATA_MIGRATIONS` lists `desk-attention-rearm-2026-12` right after `desk-attention-release-2026-12` | order assertion |

"Unchanged" means comparing `released_at`, `released`, `attention_trail` and `updated_at` before and after the run.

Run with the server unit runner for that one file, with a hang limit. No integration or E2E suites are needed.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| New migration registered in `index.ts`, recorded in `data_migrations` | `desk-attention-rearm.ts`, appended to `DATA_MIGRATIONS`, insert inside the tx (tests 10, 11) |
| Released item on blocked+merged card in `qa_steps` re-armed with a `waiting_again` entry | selection + update (test 1) |
| Same for `manual_qa` | stage list `('qa_steps','manual_qa')` (test 2) |
| Controls untouched | exact join on the item's own `card_blockers` row + `cardParkedOnDeskSql` + merged + stage + open + released (tests 3–8) |
| Second run does nothing | `data_migrations` check before and under the lock, guarded UPDATE `released_at IS NOT NULL` (test 9) |
| Empty database: succeeds, records itself | the insert runs whatever the count (test 10) |
| Re-armed item is Waiting on you | waiting guard in the selection; Desk route check (tests 1, 2) |
| Backlog id kept | in this report and on the card |

## Out of scope

- Any change to `rearmMergedQuestion`, the GWP-115 rule, push or the web.
- Per-organisation runs: the precedent is global, and `desk_items` is selected across all organisations in one pass.
