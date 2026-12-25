import {
  failingTestLabel,
  failureKey,
  knownFailureOf,
  knownFailuresOf,
  MERGE_CHECK_DETAIL_MAX,
  MERGE_CHECK_FAILING_SHOWN,
  MERGE_CHECK_FIX_CARDS_MAX,
  type MergeCheckBrief,
  type MergeCheckDetail,
  type MergeCheckLogDto,
  type MergeCheckState,
  type MergeCheckSuiteDto,
  type MergeCheckSuiteResult,
  MergeCheckSuiteResultSchema,
  type PostMergeFailingTest,
} from '@aom/shared';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';

/**
 * The merge check queue as the board and the card page show it. This is the only reader of the queue tables
 * (`merge_check_entries`, `merge_check_batches`, `merge_check_lanes`) for display; it never writes.
 */

const STATE_OF: Record<string, MergeCheckState> = {
  queued: 'queued',
  testing: 'running',
  green: 'landing',
  landing: 'landing',
  landed: 'passed',
  red: 'failed',
};

type SuiteFailing = { suite: string; failing: PostMergeFailingTest[] };
type EntryResult = { failing: SuiteFailing[]; baseFailing: SuiteFailing[]; flaky: SuiteFailing[] };
type CardLink = { id: string; ref: string };

const suiteKey = (suite: string) => suite.trim().toLowerCase();

/** The entry's `result`, read defensively: `{failing, baseFailing}` on red, `{baseFailing, flaky}` on landing. */
function resultOf(raw: unknown): EntryResult {
  const list = (v: unknown): SuiteFailing[] =>
    Array.isArray(v)
      ? v
          .filter((s) => s && typeof s.suite === 'string')
          .map((s) => ({
            suite: s.suite as string,
            failing: Array.isArray(s.failing)
              ? (s.failing as unknown[])
                  .filter((t): t is PostMergeFailingTest => !!t && typeof (t as Row).file === 'string')
                  .map((t) => ({ ...t, name: typeof t.name === 'string' ? t.name : '' }))
              : [],
          }))
      : [];
  const r = (raw && typeof raw === 'object' ? raw : {}) as Row;
  return { failing: list(r.failing), baseFailing: list(r.baseFailing), flaky: list(r.flaky) };
}

/** The batch's stored suite results; invalid elements are dropped. */
function suitesOf(raw: unknown): MergeCheckSuiteResult[] {
  if (!Array.isArray(raw)) return [];
  const out: MergeCheckSuiteResult[] = [];
  for (const s of raw) {
    const p = MergeCheckSuiteResultSchema.safeParse(s);
    if (p.success) out.push(p.data);
  }
  return out;
}

const ms = (d: unknown): number | null => (d ? new Date(d as string).getTime() : null);

/** Latest non-withdrawn entries with their place, batch and lane; `where` narrows the entries. */
const ENTRY_SQL = (latest: string) => `
  WITH latest AS (${latest}),
  waiting AS (
    SELECT e.id,
           row_number() OVER (PARTITION BY e.repo_id, e.branch ORDER BY e.position) AS place,
           count(*)     OVER (PARTITION BY e.repo_id, e.branch)                     AS queue_length
      FROM merge_check_entries e
     WHERE e.project_id = $1 AND e.status = 'queued')
  SELECT l.*, w.place, w.queue_length, r.name AS repo_name,
         b.kind AS batch_kind, cardinality(b.entry_ids) AS batch_size, b.card_ids AS batch_card_ids,
         b.started_at AS batch_started_at, b.requested_at AS batch_requested_at, b.finished_at AS batch_finished_at,
         b.suites AS batch_suites, b.tested AS batch_tested, b.base_sha AS batch_base_sha,
         ln.paused AS lane_paused, ln.reason AS lane_reason
    FROM latest l
    LEFT JOIN waiting w ON w.id = l.id
    LEFT JOIN project_repos r ON r.id = l.repo_id
    LEFT JOIN merge_check_batches b ON b.id = l.batch_id
    LEFT JOIN merge_check_lanes ln ON ln.project_id = l.project_id AND ln.repo_id = l.repo_id AND ln.branch = l.branch
   ORDER BY l.position DESC`;

/** The open fix card per (repository, suite key): the same lookup as the post-merge bug judge, without the lock. */
async function fixCardsOf(
  db: Queryable,
  projectId: string,
  pairs: Array<{ repoId: string; suite: string }>,
): Promise<Map<string, CardLink>> {
  const out = new Map<string, CardLink>();
  if (pairs.length === 0) return out;
  for (const r of await rows(
    db,
    `SELECT DISTINCT ON (b.repo_id, b.suite_key) b.repo_id, b.suite_key, c.id, c.ref
       FROM post_merge_suite_bugs b JOIN cards c ON c.id = b.card_id
       JOIN unnest($2::uuid[], $3::text[]) AS k(repo_id, suite_key)
         ON k.repo_id = b.repo_id AND k.suite_key = b.suite_key
      WHERE b.project_id = $1 AND c.status NOT IN ('done','cancelled') AND c.merged_into_working_at IS NULL
      ORDER BY b.repo_id, b.suite_key, c.created_at`,
    [projectId, pairs.map((p) => p.repoId), pairs.map((p) => suiteKey(p.suite))],
  ))
    out.set(`${r.repo_id}\u0000${r.suite_key}`, { id: r.id, ref: r.ref });
  return out;
}

const fixKey = (repoId: string, suite: string) => `${repoId}\u0000${suiteKey(suite)}`;

/** One entry row as the board shows it. */
export function briefOf(row: Row, fixCards: Map<string, CardLink>): MergeCheckBrief {
  const status = row.status as string;
  const state = STATE_OF[status] ?? 'queued';
  const open = status === 'queued' || status === 'testing';
  const result = resultOf(row.result);
  const started = ms(row.started_at);
  const end =
    status === 'landed' || status === 'red'
      ? ms(row.finished_at)
      : status === 'green' || status === 'landing'
        ? ms(row.batch_finished_at)
        : null;
  const fixes: CardLink[] = [];
  for (const s of result.baseFailing) {
    const f = fixCards.get(fixKey(row.repo_id, s.suite));
    if (f && !fixes.some((x) => x.id === f.id)) fixes.push(f);
  }
  return {
    checkId: row.id,
    state,
    repoName: row.repo_name ?? '',
    branch: row.branch,
    place: status === 'queued' && row.place != null ? Number(row.place) : null,
    queueLength: status === 'queued' && row.queue_length != null ? Number(row.queue_length) : null,
    batchSize: status === 'testing' && row.batch_size != null ? Number(row.batch_size) : null,
    retest:
      status === 'testing' && row.batch_kind === 'confirm'
        ? 'confirm'
        : open && row.batch_cap != null
          ? 'split'
          : null,
    paused: open && row.lane_paused ? (row.lane_reason ?? 'paused') : null,
    note: row.note ?? null,
    queuedAt: iso(row.queued_at) as string,
    startedAt: iso(row.started_at),
    runningSince: status === 'testing' ? iso(row.batch_started_at ?? row.batch_requested_at) : null,
    finishedAt: iso(row.finished_at),
    durationMs: started !== null && end !== null ? Math.max(0, end - started) : null,
    failingCount: status === 'red' ? result.failing.reduce((n, s) => n + s.failing.length, 0) : 0,
    fixCards: fixes.slice(0, MERGE_CHECK_FIX_CARDS_MAX),
  };
}

const baseSuitesOf = (entries: Row[]) =>
  entries.flatMap((e) => resultOf(e.result).baseFailing.map((s) => ({ repoId: e.repo_id, suite: s.suite })));

/** The latest shown entry of each card (withdrawn entries skipped), as the board shows it. */
export async function mergeCheckBriefs(
  db: Queryable,
  projectId: string,
  cardIds: string[],
): Promise<Map<string, MergeCheckBrief>> {
  const out = new Map<string, MergeCheckBrief>();
  if (cardIds.length === 0) return out;
  const entries = await rows(
    db,
    ENTRY_SQL(`SELECT DISTINCT ON (e.card_id) e.* FROM merge_check_entries e
                WHERE e.project_id = $1 AND e.card_id = ANY($2::uuid[]) AND e.status <> 'withdrawn'
                ORDER BY e.card_id, e.position DESC`),
    [projectId, cardIds],
  );
  const fixes = await fixCardsOf(db, projectId, baseSuitesOf(entries));
  for (const e of entries) out.set(e.card_id, briefOf(e, fixes));
  return out;
}

/** The card's last entries with their results, newest first (card detail). */
export async function mergeChecksOfCard(db: Queryable, card: Row): Promise<MergeCheckDetail[]> {
  const entries = await rows(
    db,
    ENTRY_SQL(`SELECT e.* FROM merge_check_entries e
                WHERE e.project_id = $1 AND e.card_id = $2 AND e.status <> 'withdrawn'
                ORDER BY e.position DESC LIMIT ${MERGE_CHECK_DETAIL_MAX}`),
    [card.project_id, card.id],
  );
  if (entries.length === 0) return [];
  const fixes = await fixCardsOf(db, card.project_id, baseSuitesOf(entries));
  const project = await one(db, 'SELECT post_merge_known_failures FROM projects WHERE id=$1', [
    card.project_id,
  ]);
  const knownList = knownFailuresOf(project?.post_merge_known_failures);
  const otherIds = [
    ...new Set(
      entries
        .filter((e) => e.status === 'red')
        .flatMap((e) => (e.batch_card_ids ?? []) as string[])
        .filter((id) => id !== card.id),
    ),
  ];
  const refOf = new Map<string, string>(
    otherIds.length === 0
      ? []
      : (await rows(db, 'SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])', [otherIds])).map((r) => [
          r.id as string,
          r.ref as string,
        ]),
  );
  return entries.map((e) => {
    const brief = briefOf(e, fixes);
    const result = resultOf(e.result);
    const inList = (list: SuiteFailing[], suite: string, t: PostMergeFailingTest) =>
      list.some(
        (s) =>
          suiteKey(s.suite) === suiteKey(suite) && s.failing.some((f) => failureKey(f) === failureKey(t)),
      );
    const suites: MergeCheckSuiteDto[] = suitesOf(e.batch_suites).map((s) => ({
      name: s.name,
      outcome: s.outcome,
      reason: s.reason,
      passed: s.passed,
      failed: s.failed,
      skipped: s.skipped,
      durationMs: s.durationMs,
      failing: s.failing.slice(0, MERGE_CHECK_FAILING_SHOWN).map((t) => ({
        label: failingTestLabel(t),
        message: t.message ?? null,
        base: inList(result.baseFailing, s.name, t)
          ? { fixCard: fixes.get(fixKey(e.repo_id, s.name)) ?? null }
          : null,
        known: (t.file ? knownFailureOf(knownList, e.repo_id, s.name, t)?.reason : undefined) ?? null,
        flaky: inList(result.flaky, s.name, t),
      })),
      hasLog: !!s.outputTail,
    }));
    const tested = (e.batch_tested ?? null) as { base?: string; commit?: string } | null;
    return {
      ...brief,
      commit: tested?.commit ?? null,
      baseCommit: tested?.base ?? e.batch_base_sha ?? null,
      mergeCommit: e.merge_commit ?? null,
      redWith:
        e.status === 'red'
          ? ((e.batch_card_ids ?? []) as string[])
              .filter((id) => id !== card.id && refOf.has(id))
              .map((id) => ({ id, ref: refOf.get(id) as string }))
              .slice(0, 8)
          : [],
      suites,
      baseFailures: result.baseFailing
        .flatMap((s) =>
          s.failing.map((t) => ({
            suite: s.suite,
            label: failingTestLabel(t),
            fixCard: fixes.get(fixKey(e.repo_id, s.suite)) ?? null,
          })),
        )
        .slice(0, MERGE_CHECK_FAILING_SHOWN),
    };
  });
}

/** The stored output tail of one suite of an entry of this card; null when there is none (or not this card's). */
export async function mergeCheckLog(
  db: Queryable,
  cardId: string,
  checkId: string,
  suite: string,
): Promise<MergeCheckLogDto | null> {
  const row = await one(
    db,
    `SELECT b.suites FROM merge_check_entries e JOIN merge_check_batches b ON b.id = e.batch_id
      WHERE e.id = $1 AND e.card_id = $2 AND e.status <> 'withdrawn'`,
    [checkId, cardId],
  );
  if (!row) return null;
  const s = suitesOf(row.suites).find((x) => x.name === suite);
  if (!s?.outputTail) return null;
  return { checkId, suite: s.name, text: s.outputTail, truncated: true };
}
