import { PUBLIC_WEBHOOK_RETENTION_DAYS } from '@aom/shared';
import type { Ctx } from '../../context.ts';
import { one } from '../../db/sql.ts';
import { HttpError } from '../../errors.ts';

/**
 * How long one server process reuses the replay floor before it asks the database again. Each process holds its own
 * value; a floor that is up to this old only ever lets a cursor through (the floor only moves up), never refuses one.
 * Documented in docs/api/events.md.
 */
export const REPLAY_FLOOR_TTL_MS = 60_000;

/**
 * The assumption behind the lower bound: a transaction that is open longer than this may insert an event below the
 * bound after the bound was recorded. Documented in docs/api/events.md.
 */
export const REPLAY_FLOOR_TX_MAX_MS = 600_000;

/**
 * The floor is the oldest `seq` inside the replay window (0 when the window is empty), and `head` is the newest `seq`
 * (0 when the table is empty). The inner query starts at `$1`: rows below it are known to be out of the window, so
 * with `$1` = the last known floor it reads only the rows that left the window since. It is a primary key index scan.
 */
export const REPLAY_FLOOR_SQL = `SELECT
  (SELECT seq FROM events WHERE seq >= $1 AND created_at >= $2 ORDER BY seq LIMIT 1) AS s,
  (SELECT max(seq) FROM events) AS head`;

interface FloorState {
  /**
   * Every row with a smaller `seq` is out of the window now and stays out (the window only moves forward). 0 = no bound.
   */
  lowerBound: number;
  /** Clock time of the last recomputation: a clock that moves back resets the state. */
  lastMs: number;
  /** `head` seen at recent recomputations, oldest first. Used to build a safe bound (see `settledHead`). */
  heads: Array<{ atMs: number; head: number }>;
  value: number;
  computedAtMs: number | null;
  pending: Promise<number> | null;
}

/** Per context, so every server (and every test world) has its own state. Nothing is shared between processes. */
const states = new WeakMap<Ctx, FloorState>();

const stateOf = (ctx: Ctx): FloorState => {
  let s = states.get(ctx);
  if (!s) {
    s = { lowerBound: 0, lastMs: 0, heads: [], value: 0, computedAtMs: null, pending: null };
    states.set(ctx, s);
  }
  return s;
};

/** Oldest `seq` inside the replay window. Cached for `REPLAY_FLOOR_TTL_MS`; concurrent callers share one query. */
export async function replayFloorSeq(ctx: Ctx): Promise<number> {
  const s = stateOf(ctx);
  const now = ctx.clock.now().getTime();
  if (s.computedAtMs !== null && now >= s.computedAtMs && now - s.computedAtMs < REPLAY_FLOOR_TTL_MS)
    return s.value;
  s.pending ??= compute(ctx, s, now).finally(() => {
    s.pending = null;
  });
  return s.pending;
}

/**
 * Refuses a cursor that is older than the window, with the same rule and payload as before: `after` below the oldest
 * `seq` still in the window, when there is one. A cursor at or just below the floor is let through.
 */
export async function assertInReplayWindow(ctx: Ctx, after: number): Promise<void> {
  const oldest = await replayFloorSeq(ctx);
  if (after > 0 && oldest > 0 && after < oldest - 1)
    throw new HttpError(410, 'replay_window_passed', 'that event is older than the replay window', {
      oldestSeq: oldest,
    });
}

async function compute(ctx: Ctx, s: FloorState, now: number): Promise<number> {
  if (now < s.lastMs) reset(s);
  s.lastMs = now;
  const cutoff = new Date(now - PUBLIC_WEBHOOK_RETENTION_DAYS * 86_400_000);
  let r = await query(ctx, s.lowerBound, cutoff);
  if (s.lowerBound > 0 && r.head < s.lowerBound) {
    // The table was emptied or its identity restarted (a restore, a test truncate): the bound means nothing now.
    reset(s);
    r = await query(ctx, 0, cutoff);
  }
  const settled = settledHead(s.heads, now - REPLAY_FLOOR_TX_MAX_MS);
  s.heads.push({ atMs: now, head: r.head });
  prune(s.heads, now - REPLAY_FLOOR_TX_MAX_MS);
  if (r.floor > 0 && settled !== undefined) {
    // `seq` is allocated when a row is inserted, `created_at` is the start of its transaction. A row that is still
    // uncommitted now can still get a seq below `r.floor`, so the bound never goes above the head seen before every
    // open transaction started, plus one. Rows at or below that head were all allocated more than
    // REPLAY_FLOOR_TX_MAX_MS ago, so they are committed now.
    s.lowerBound = Math.min(r.floor, settled + 1);
  }
  s.value = r.floor;
  s.computedAtMs = now;
  return r.floor;
}

async function query(ctx: Ctx, from: number, cutoff: Date): Promise<{ floor: number; head: number }> {
  const r = await one(ctx.pool, REPLAY_FLOOR_SQL, [from, cutoff]);
  return { floor: Number(r?.s ?? 0), head: Number(r?.head ?? 0) };
}

function reset(s: FloorState): void {
  s.lowerBound = 0;
  s.heads = [];
}

/** The last recorded head at or before `cutMs`, or undefined when there is none yet. */
function settledHead(heads: FloorState['heads'], cutMs: number): number | undefined {
  let head: number | undefined;
  for (const h of heads) {
    if (h.atMs > cutMs) break;
    head = h.head;
  }
  return head;
}

/** Keeps the newest sample at or before `cutMs` (the one `settledHead` needs) and everything after it. */
function prune(heads: FloorState['heads'], cutMs: number): void {
  while (heads.length > 1 && (heads[1] as FloorState['heads'][number]).atMs <= cutMs) heads.shift();
}
