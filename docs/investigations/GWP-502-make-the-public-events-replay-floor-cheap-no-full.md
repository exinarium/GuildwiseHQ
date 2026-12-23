# GWP-502: Make the public events replay floor cheap (no full scan of the events table)

## Question

`GET /api/v1/events`, `GET /api/v1/events/stream` and resuming a webhook all compute the replay floor: the oldest
`seq` still inside the 7-day replay window. Today each call runs

```sql
SELECT min(seq) FROM events WHERE created_at >= $1   -- $1 = now - 7 days
```

`events` has no index on `created_at`, so every call is a sequential scan of the whole event log. The log only grows,
so the cost grows with it on every call. How do we find the same floor without scanning the table, with no change to
the public contract (cursor format, error codes, 7-day window)?

## Findings

| # | Finding | Where |
| --- | --- | --- |
| F1 | `replayFloor(ctx, after)` runs the query above and throws `HttpError(410, 'replay_window_passed', ..., { oldestSeq })` when `after > 0 && oldest > 0 && after < oldest - 1`. `oldest` is 0 when no event is inside the window (then nothing is refused). | `apps/server/src/routes/public-api-events.ts:45-54` |
| F2 | Callers: `GET /api/v1/events` (line 77, `after` from the query) and the stream (line 87, `after` or `Last-Event-ID`). | same file |
| F3 | **The webhook resume path has its own copy of the floor query**: `updateWebhook`, when a `failing`/`gone` subscription is switched back to `active`, runs `SELECT COALESCE(min(seq),0) FROM events WHERE created_at >= now-7d` (literal `7 * 86_400_000`, same value as `PUBLIC_WEBHOOK_RETENTION_DAYS`) and sets `last_seq = max(last_seq, floor - 1)`. A `paused` one jumps to `max(seq)` instead. | `apps/server/src/public-api/events/webhooks.ts:182-196` |
| F4 | `events` indexes: PK `seq` (identity), UNIQUE `id`, UNIQUE `(stream_id, stream_version)`, `(org_id, seq)`, partial `(project_id, seq)`, `(type, seq)`, partial `(user_id, seq)`. Nothing on `created_at`. | `migrations/0001_events.sql`, `1310_organizations.sql:84` |
| F5 | `events` is append-only (trigger). The only delete is the simulation-org wipe (`commands/simulation.ts:181`, allowed by `1540_simulation.sql`). No job prunes old events, so the table only grows (planner's open point 4: confirmed). | |
| F6 | `seq` is allocated at insert time; `created_at` defaults to `now()`, i.e. the **transaction start**. So `created_at` order and `seq` order agree except for rows from transactions that were open while other rows were inserted. `ORDER BY created_at LIMIT 1` is therefore **not** always `min(seq)` (brief's trap). | |
| F7 | **Every migration file runs inside `BEGIN ... COMMIT`** (`apps/server/src/db/migrate.ts:134-141`), and `withPendingMigrations` (dry-run CLIs) applies all pending files inside one transaction. `CREATE INDEX CONCURRENTLY` cannot run in a transaction block, so the project has no pattern for concurrent index builds (no migration uses it). A plain `CREATE INDEX` holds a SHARE lock that blocks every insert into `events` for the whole build, and migrations run at server start (`apps/server/src/start.ts:34`). | |
| F8 | The feed itself (`visiblePublicEvents`, `public-api/events/feed.ts`) does not enforce the window: it reads `seq > after`. The floor is only a gate. Because events are never deleted (F5), letting a cursor slightly past the window through returns complete, correct events. | |
| F9 | No server test reaches `replayFloor` or the 410 (grep finds no `replay_window_passed` / `oldestSeq` in `apps/server/test`). Route tests for this area live in `apps/server/test/public-api-webhooks.test.ts` (world + key helpers, a stream test at line 360). | |
| F10 | All time-dependent server code uses `ctx.clock.now()`; tests can `advance()` it. | `apps/server/src/clock.ts` |

## Options

### A. B-tree index on `created_at` (or `(created_at, seq)` / `(created_at) INCLUDE (seq)`)

- The floor query becomes an index (only) range scan over **all 7 days** of entries, then `min(seq)`. It is not one
  lookup: cost is proportional to the weekly event volume, on every call. An exact `O(log n)` answer through this
  index is not possible because of F6.
- Costs every event append one more index insert (the constraint asks for the narrowest possible write cost).
- The migration is the real problem (F7): it must be `CONCURRENTLY`, which needs a new "no transaction" migration
  mode in `migrate()` **and** in `withPendingMigrations`, statement-by-statement execution (pg runs a multi-statement
  simple query as one implicit transaction, which also refuses `CONCURRENTLY`), and cleanup of an `INVALID` index
  left by a failed build (`DROP INDEX CONCURRENTLY IF EXISTS` before `CREATE INDEX CONCURRENTLY IF NOT EXISTS`). That is a
  change to the migration runner, which every deploy runs at startup, for one index.

### B. BRIN index on `created_at`

Tiny and nearly free on writes, but the query is still a bitmap heap scan of 7 days of rows, and the migration has
the same locking problem as A (a BRIN build is one full pass under a SHARE lock).

### C. Per-process cache of the floor value only (short TTL)

Cheap per request, but every refresh is still a full sequential scan, once per TTL per server, and that cost still
grows with the table.

### D. Incremental floor (lower bound on `seq`) + short per-process cache (recommended)

The floor only moves up: as time passes the cutoff moves forward, and new rows get higher `seq`s. So once a process
knows the floor `F` for cutoff `c`, for any later cutoff `c' >= c` every row with `seq < F` had `created_at < c <= c'`
and can never be in the window again. The next refresh therefore only has to look from `F` upwards:

```sql
SELECT (SELECT seq FROM events WHERE seq >= $1 AND created_at >= $2 ORDER BY seq LIMIT 1) AS s,
       (SELECT max(seq) FROM events) AS head
```

With `$1 = F` this is an `Index Scan using events_pkey` (Index Cond `seq >= $1`, Filter `created_at >= $2`, Limit 1)
that reads only the rows that left the window since the last refresh: about one TTL worth of events. `max(seq)` is a
backward index-only scan of the PK. No sequential scan, no new index, no migration, no extra cost on appends.

Exactness: equal to the old `min(seq)` for the same data. The only theoretical difference is a row whose transaction
allocated a `seq` below `F` and stayed **uncommitted for about 7 days** (F6), which does not happen in this app; the old
query had the same blind spot for uncommitted rows anyway.

A short cache (60 s) on top makes repeated calls free, so the acceptance test "at most one floor query per window" holds.

Cold start: the first refresh in a process has no lower bound (`$1 = 0`) and still reads the old rows once (whatever
plan the planner picks). After that, every refresh is cheap. That is once per process lifetime instead of once per
call. A seed for the first call (binary search over the PK with a slack margin) could remove even that, but it gives up
provable exactness. It is left out of scope (possible follow-up only if production shows slow first calls after a
deploy).

### Comparison

| | A btree | B BRIN | C cache only | **D incremental + cache** |
| --- | --- | --- | --- | --- |
| Per-call cost | 7-day range scan | 7-day heap scan | free (cached) | free (cached) |
| Refresh cost | 7-day range scan | 7-day heap scan | **full table scan** | rows since last refresh |
| Grows with table | no | no | **yes** | no (except once at cold start) |
| Write cost on append | +1 btree insert | small | none | none |
| Migration | needs new no-tx migration mode | same | none | none |
| Same floor as today | yes | yes | yes (within TTL) | yes (within TTL) |
| Multi-instance safe | yes | yes | yes (own value per process) | yes (own value per process) |

## Recommendation

Option D. No index and no migration (so acceptance criterion 3 is satisfied trivially: there is no new index). The
staleness the cache adds is bounded (60 s) and only ever errs towards letting a client through (F8), never towards
missing or wrong events.

## Design

### 1. New module `apps/server/src/public-api/events/replay-floor.ts`

One place for the floor. Sketch (builder adapts to the repo's style):

```ts
import { PUBLIC_WEBHOOK_RETENTION_DAYS } from '@aom/shared';
import type { Ctx } from '../../context.ts';
import { one } from '../../db/sql.ts';
import { HttpError } from '../../errors.ts';

/** How long one process reuses a computed floor (documented in docs/api/events.md). */
export const REPLAY_FLOOR_TTL_MS = 60_000;

/** Exported so tests can EXPLAIN it and count it. */
export const REPLAY_FLOOR_SQL = `SELECT
  (SELECT seq FROM events WHERE seq >= $1 AND created_at >= $2 ORDER BY seq LIMIT 1) AS s,
  (SELECT max(seq) FROM events) AS head`;

interface FloorState {
  /** Every row below this seq is older than `boundCutoffMs`; 0 = unknown (cold). */
  lowerBound: number;
  boundCutoffMs: number;
  value: number;
  computedAtMs: number | null;
  pending: Promise<number> | null;
}
const states = new WeakMap<Ctx, FloorState>();   // per process and per ctx (each test world gets its own)

/** Oldest seq inside the replay window (0 when the window is empty). May be up to REPLAY_FLOOR_TTL_MS old. */
export async function replayFloorSeq(ctx: Ctx): Promise<number> {
  let s = states.get(ctx);
  if (!s) states.set(ctx, (s = { lowerBound: 0, boundCutoffMs: 0, value: 0, computedAtMs: null, pending: null }));
  const now = ctx.clock.now().getTime();
  if (s.computedAtMs !== null && now >= s.computedAtMs && now - s.computedAtMs < REPLAY_FLOOR_TTL_MS) return s.value;
  if (s.pending) return s.pending;                 // concurrent callers share one query
  const st = s;
  st.pending = compute(ctx, st, now).finally(() => { st.pending = null; });
  return st.pending;
}

async function compute(ctx: Ctx, s: FloorState, now: number): Promise<number> {
  const cutoff = now - PUBLIC_WEBHOOK_RETENTION_DAYS * 86_400_000;
  if (cutoff < s.boundCutoffMs) s.lowerBound = 0;   // clock moved back (tests): the bound is no longer safe
  let r = await one(ctx.pool, REPLAY_FLOOR_SQL, [s.lowerBound, new Date(cutoff)]);
  if (s.lowerBound > 0 && Number(r?.head ?? 0) < s.lowerBound) {
    s.lowerBound = 0;                                // table emptied/restarted (test TRUNCATE ... RESTART IDENTITY, restore)
    r = await one(ctx.pool, REPLAY_FLOOR_SQL, [0, new Date(cutoff)]);
  }
  const floor = Number(r?.s ?? 0);
  if (floor > 0) { s.lowerBound = floor; s.boundCutoffMs = cutoff; }
  s.value = floor;
  s.computedAtMs = now;
  return floor;
}

/** 410 replay_window_passed when `after` is older than the window: same rule and payload as before. */
export async function assertInReplayWindow(ctx: Ctx, after: number): Promise<void> {
  const oldest = await replayFloorSeq(ctx);
  if (after > 0 && oldest > 0 && after < oldest - 1)
    throw new HttpError(410, 'replay_window_passed', 'that event is older than the replay window', {
      oldestSeq: oldest,
    });
}
```

Rules the builder must keep:

- An empty window (`s` null) returns 0 and **does not** move `lowerBound` (keeps "nothing refused" exactly as today).
- A failed query rejects to the caller (500 as today) and caches nothing (`computedAtMs` unchanged, `pending` cleared).
- TTL and cutoff both come from `ctx.clock.now()` (F10), never `Date.now()`.
- The per-`ctx` `WeakMap` is the "per process" cache: each server instance has its own value; nothing is shared, so
  multi-instance deployments are unaffected.

### 2. `apps/server/src/routes/public-api-events.ts`

Delete the local `replayFloor` and call `assertInReplayWindow(ctx, after)` at both call sites (lines 77 and 87). Drop
the `PUBLIC_WEBHOOK_RETENTION_DAYS` and `one` imports if they become unused (`one` is still used by the stream's
`alive()`).

### 3. `apps/server/src/public-api/events/webhooks.ts` (webhook resume)

Replace the inline floor query in `updateWebhook` (lines 185-190) with `const floor = await replayFloorSeq(ctx);`.
The rest stays: `lastSeq = max(last_seq, floor - 1)` for `failing`/`gone`, `max(seq)` for `paused`. Old code returned
0 for an empty window via `COALESCE`, the new function also returns 0: same value.

### 4. Docs: `docs/api/events.md`

Line 43: keep "410 `replay_window_passed` beyond 7 days" and add one sentence, e.g.:
"Each server checks the 7-day boundary against a value it refreshes at most once a minute, so a cursor up to about a
minute past the window can still be replayed (the events are all there); a cursor inside the window is never refused.
A resumed webhook subscription catches up from the same boundary."
No change to the OpenAPI text in `packages/shared` (contract unchanged). `docs/USER-GUIDE.md:2246` may stay as is.

### Data model / API

No schema change, no migration, no new event, no API change.

## Tests (new file `apps/server/test/public-api-replay-floor.test.ts`)

Use the world and key helpers as in `public-api-webhooks.test.ts` (key with `events:subscribe`, `board:read`). Insert
events directly with an explicit `created_at` (append-only allows inserts; unique `(stream_id, stream_version)`, e.g.
`stream_id = 'fill-' || g`).

1. **Plan (AC1).** Inside `inRolledBackTransaction` (helpers/db.ts) so nothing leaks: insert ~50 000 rows with
   `created_at` 10 days ago via `generate_series`, then ~200 recent rows, `ANALYZE events`. Compute the floor `F`
   with the old query. Run `EXPLAIN (FORMAT JSON) <REPLAY_FLOOR_SQL>` with `[F, cutoff]` and assert the plan tree has
   an `Index Scan` / `Index Only Scan` on `events` (`events_pkey`) and **no** node with `Node Type = 'Seq Scan'` and
   `Relation Name = 'events'`. Also assert the same statement returns `s = F`.
2. **Cache count (AC1, second form).** Spy on `w.t.app.ctx.pool.query` and count calls whose text is
   `REPLAY_FLOOR_SQL`. Within the TTL: three `GET /api/v1/events`, one stream connect, one webhook resume (PATCH a
   `failing` subscription to `active`) cause **one** floor query. `ctx.clock.advance(REPLAY_FLOOR_TTL_MS)`, one more
   GET → exactly one more. Concurrent first calls (`Promise.all` of two GETs on a cold ctx) → one query.
3. **Same floor as before (AC2).** With old rows and recent rows inserted, for several clock positions (advance by
   hours/days past the TTL, including moving the clock back with `setOffset`), `replayFloorSeq(ctx)` equals
   `SELECT COALESCE(min(seq),0) FROM events WHERE created_at >= now-7d` computed with the same clock. Include an
   empty window (→ 0).
4. **Cursor above, at, below the floor (AC2).** `GET /api/v1/events?after=F` → 200; `after=F-1` → 200 (boundary:
   `after < F - 1` is false); `after=F-2` → 410, code `replay_window_passed`, details `oldestSeq = F` (assert the shape
   the error handler renders); `after` omitted / `0` → 200.
5. **Stream connect (AC2).** `Last-Event-ID: F-2` → 410; `Last-Event-ID: F-1` → 200 `text/event-stream` (close the
   socket right away, as the existing stream test does).
6. **Webhook resume (AC2).** A subscription with `status='disabled', disabled_reason='failing', last_seq=1` set
   via SQL; PATCH `status: 'active'` → `last_seq = F - 1`. A `paused` one → `last_seq = max(seq)` (unchanged rule).
7. **Staleness is bounded and one-sided.** After a cached read, insert nothing, advance the clock by less than the TTL
   so the real floor would move up: a cursor between the cached and real floor gets 200 with the right events; after
   the TTL it gets 410.

Run only the touched server test files; the existing `public-api-webhooks.test.ts` must still pass unchanged.

## Acceptance criteria mapping

| AC | Covered by |
| --- | --- |
| EXPLAIN on a filled table shows an index lookup and no seq scan, or the cache test shows one floor query per window | Design D (PK index scan from the lower bound) + tests 1 and 2. Both forms are tested. |
| Floor value and 'cursor below floor' error unchanged | `assertInReplayWindow` keeps the exact rule and payload; tests 3-6 |
| New index comes with a safe migration | No index is added, so there is no migration. The reasons are in options A/B and F7 |
| `docs/api/events.md` matches | Design section 4 |

## Risks

- **Cold start** reads the old rows once per process (first floor call after start). Accepted. It is bounded to one
  call per deploy instead of every call. Follow-up only if it shows up in production.
- **Stale floor** for up to 60 s: one-sided (lets a client through, never refuses a valid cursor) and the events are
  complete (F8). Documented.
- **Simulation wipe** deletes rows: the bound stays valid (deleted rows cannot be in the window), the next refresh
  finds the new floor at or above it.
- **TRUNCATE / restore** (tests, operator restore) is handled by the `head < lowerBound` reset; a clock moved back by
  the `cutoff < boundCutoffMs` reset.
- **Planner on the cold query** may choose a seq scan: expected and harmless once. The warm query's plan is what the
  test pins.
- Do not touch the areas of GWP-500/501 (follow-up.ts, push, backlog, desk).
