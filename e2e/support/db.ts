import pg from 'pg';
import { DATABASE_URL } from './env.ts';
import { withWaitBudget } from './wait-budget.ts';

export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 3 });

export async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}

export interface Transition {
  card_id: string;
  from_stage: string | null;
  to_stage: string;
  from_status: string | null;
  to_status: string;
  agent_id: string | null;
  reason: string;
  at: Date;
}

export const transitionsFor = (ref: string) =>
  q<Transition>(
    `SELECT t.* FROM card_transitions t JOIN cards c ON c.id = t.card_id WHERE c.ref = $1 ORDER BY t.id`,
    [ref],
  );

/** Poll a DB-derived value until `pred` holds. The running test's limit follows the time spent here. */
export async function waitFor<T>(
  what: string,
  get: () => Promise<T>,
  pred: (v: T) => boolean,
  timeoutMs = 60_000,
): Promise<T> {
  return withWaitBudget(timeoutMs, () => pollUntil(what, get, pred, timeoutMs));
}

/** The poll loop of `waitFor`: its own deadline and its own message. */
export async function pollUntil<T>(
  what: string,
  get: () => Promise<T>,
  pred: (v: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await get();
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(last)}`);
}

/** How long the project's cards may show no movement at all before a card wait gives up. */
export const CARD_STALL_MS = 180_000;
/** The one overall limit of a card wait, however much the cards still move. Below the 15 min test cap (wait-budget). */
export const CARD_WAIT_CAP_MS = 480_000;

export interface ProgressWaitOptions<T> {
  /** Give up when `progress()` has returned the same value for this long. */
  stallMs: number;
  /** Give up at this point even while there is progress. */
  capMs: number;
  /** What the failure message says about the last value (which card, which stage). */
  describe: (last: T | undefined) => string;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProgressWaitResult<T> {
  value: T;
  elapsedMs: number;
  /** The longest time with no change of `progress()`. */
  longestQuietMs: number;
}

/**
 * Polls until `pred` holds. Keeps waiting as long as `progress()` still changes; gives up when it has not changed for
 * `stallMs`, or at `capMs`. Both messages carry `describe(last)`.
 */
export async function pollWhileProgress<T>(
  what: string,
  get: () => Promise<T>,
  pred: (v: T) => boolean,
  progress: () => Promise<unknown>,
  opts: ProgressWaitOptions<T>,
): Promise<ProgressWaitResult<T>> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = now();
  let token = JSON.stringify(await progress());
  let movedAt = startedAt;
  let longestQuietMs = 0;
  for (;;) {
    const last = await get();
    const t = now();
    if (pred(last)) {
      return { value: last, elapsedMs: t - startedAt, longestQuietMs: Math.max(longestQuietMs, t - movedAt) };
    }
    const next = JSON.stringify(await progress());
    if (next !== token) {
      longestQuietMs = Math.max(longestQuietMs, t - movedAt);
      token = next;
      movedAt = t;
    }
    const secs = (ms: number) => Math.round(ms / 1000);
    if (t - movedAt >= opts.stallMs) {
      throw new Error(
        `gave up waiting for ${what}: nothing moved for ${secs(t - movedAt)} s (waited ${secs(t - startedAt)} s). ${opts.describe(last)}`,
      );
    }
    if (t - startedAt >= opts.capMs) {
      throw new Error(
        `gave up waiting for ${what}: not there after the ${secs(opts.capMs)} s limit, although the cards were still moving. ${opts.describe(last)}`,
      );
    }
    await sleep(opts.intervalMs ?? 200);
  }
}

export interface CardStageRow {
  ref: string;
  title: string;
  stage: string;
  status: string;
  holder: string | null;
  hops: string[];
  last_move_at: Date | null;
}

// The watched cards: where each one is, who holds it, how it got there.
const CARD_STAGES_SQL = `
SELECT c.ref, c.title, c.stage, c.status, a.name AS holder,
       COALESCE((SELECT array_agg(t.from_stage || '>' || t.to_stage ORDER BY t.id) FROM card_transitions t
                  WHERE t.card_id = c.id AND t.from_stage IS NOT NULL AND t.from_stage <> t.to_stage), '{}') AS hops,
       (SELECT max(t.at) FROM card_transitions t WHERE t.card_id = c.id) AS last_move_at
  FROM cards c LEFT JOIN agents a ON a.id = c.claimed_by_agent_id
 WHERE c.ref = ANY($1) ORDER BY c.ref`;

// Anything the fleet of the cards' project did (the watched cards may be queued behind other cards).
const PROJECT_PROGRESS_SQL = `
SELECT (SELECT max(t.id) FROM card_transitions t JOIN cards c ON c.id = t.card_id WHERE c.project_id = p.id)::text AS moves,
       (SELECT count(*) FROM shifts s JOIN cards c ON c.id = s.card_id WHERE c.project_id = p.id)::int AS shifts,
       (SELECT count(*) FROM shifts s JOIN cards c ON c.id = s.card_id
         WHERE c.project_id = p.id AND s.ended_at IS NOT NULL)::int AS ended
  FROM (SELECT DISTINCT project_id AS id FROM cards WHERE ref = ANY($1)) p`;

function describeCards(refs: string[], stageOrStages: string | string[], rows: CardStageRow[] = []): string {
  const stages = [stageOrStages].flat();
  const stage = stages.join(' or ');
  const byRef = new Map(rows.map((r) => [r.ref, r]));
  const missing = refs.filter((ref) => !stages.includes(byRef.get(ref)?.stage ?? ''));
  const text = (ref: string) => {
    const r = byRef.get(ref);
    if (!r) return `${ref} not found`;
    const held = r.holder ? `claimed, held by ${r.holder}` : 'not claimed';
    const move = r.last_move_at ? new Date(r.last_move_at).toISOString() : 'none';
    return `${r.ref} "${r.title}" in ${r.stage} (${r.status}, ${held}), last move ${move}, hops ${r.hops.join(', ') || 'none'}`;
  };
  const parts: string[] = [];
  if (missing.length) parts.push(`Not in ${stage}: ${missing.map(text).join('; ')}.`);
  const there = refs.filter((ref) => stages.includes(byRef.get(ref)?.stage ?? ''));
  if (there.length)
    parts.push(`In ${stage}: ${there.map((ref) => `${ref} "${byRef.get(ref)?.title}"`).join(', ')}.`);
  return parts.join(' ');
}

/** Stages a card can be in once it has reached Test: the reviewer stands in for a missing tester, so it does not stop there. */
export const TEST_OR_LATER = ['test', 'docs', 'finalize', 'done'];

/**
 * Waits until every card in `refs` is in `stage` (or in any of the stages, when given a list), for as long as the cards of their project keep moving (a new
 * transition, a new shift, an ended shift), under one overall limit. On giving up, names each card that is not there
 * with the stage it stopped in. Prints one summary line: how long it took and how the cards got there.
 */
export async function waitForCardsInStage(
  what: string,
  refs: string[],
  stage: string | string[],
  opts: { stallMs?: number; capMs?: number } = {},
): Promise<CardStageRow[]> {
  const stallMs = opts.stallMs ?? CARD_STALL_MS;
  const capMs = opts.capMs ?? CARD_WAIT_CAP_MS;
  const r = await withWaitBudget(capMs, () =>
    pollWhileProgress(
      what,
      () => q<CardStageRow>(CARD_STAGES_SQL, [refs]),
      (rows) => rows.length === refs.length && rows.every((x) => [stage].flat().includes(x.stage)),
      () => q(PROJECT_PROGRESS_SQL, [refs]),
      { stallMs, capMs, describe: (rows) => describeCards(refs, stage, rows) },
    ),
  );
  const hops = r.value.map((x) => `${x.ref} ${x.hops.join(', ')}`).join('; ');
  console.log(
    `[wait] ${what}: ${Math.round(r.elapsedMs / 1000)} s, longest quiet ${Math.round(r.longestQuietMs / 1000)} s; ${hops}`,
  );
  return r.value;
}
