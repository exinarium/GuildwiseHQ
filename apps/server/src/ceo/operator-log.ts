import { randomUUID } from 'node:crypto';
import {
  OPERATOR,
  type OperatorEntry,
  type OperatorKind,
  type OperatorOutcome,
  type WakeMemory,
} from '@aom/shared';
import { exec, iso, one, type Queryable, rows } from '../db/sql.ts';
import { triageEntriesOfPeriod } from './backlog-triage.ts';

/** The operator loop's log: one open row per condition key (GWP-420). Plain table, written by `operatorStep`. */

export interface LogRow {
  id: string;
  key: string;
  kind: OperatorKind;
  outcome: OperatorOutcome;
  verdict: string;
  first_seen_at: Date;
  wake_state: string | null;
  wake_members: WakeMemory['members'] | null;
  woke_at: Date | null;
}

const LOG_ROW_COLUMNS = 'id, key, kind, outcome, verdict, first_seen_at, wake_state, wake_members, woke_at';

/**
 * What Ada was last told about the row's condition. A `woke_ada` row from before the memory was kept counts as woken at
 * its first sighting with no known state; any other row never woke her (null: the condition is new to her).
 */
export function memoryOf(row: LogRow): WakeMemory | null {
  const members = row.wake_members ?? {};
  if (row.woke_at || row.wake_state !== null || Object.keys(members).length)
    return { state: row.wake_state, members, wokeAt: iso(row.woke_at) };
  if (row.outcome === 'woke_ada') return { state: null, members: {}, wokeAt: iso(row.first_seen_at) };
  return null;
}

export interface NewLogRow {
  orgId: string;
  projectId?: string | null | undefined;
  key: string;
  kind: OperatorKind;
  verdict: string;
  outcome: OperatorOutcome;
  saw: string;
  did: string;
  why?: string | undefined;
  subjectKind?: string | undefined;
  subjectId?: string | undefined;
  linkLabel?: string | undefined;
  actionId?: string | undefined;
  /** The Desk item the row is about, whatever its subject: the daily report lists each item once. */
  deskItemId?: string | undefined;
  level: string;
}

export async function openRow(db: Queryable, orgId: string, key: string): Promise<LogRow | undefined> {
  return one<LogRow>(
    db,
    `SELECT ${LOG_ROW_COLUMNS} FROM ceo_operator_log WHERE org_id=$1 AND key=$2 AND status='open'`,
    [orgId, key],
  );
}

/** The latest row of a key closed within the cool-down (its memory says what Ada was told before it cleared). */
export async function lastClosedWithinCooldown(
  db: Queryable,
  orgId: string,
  key: string,
  now: Date,
): Promise<LogRow | undefined> {
  return one<LogRow>(
    db,
    `SELECT ${LOG_ROW_COLUMNS} FROM ceo_operator_log WHERE org_id=$1 AND key=$2 AND status='closed' AND closed_at > $3
      ORDER BY closed_at DESC LIMIT 1`,
    [orgId, key, new Date(now.getTime() - OPERATOR.cooldownHours * 3_600_000)],
  );
}

/** A key closed within the cool-down: a flapping signal does not act again. */
export async function closedWithinCooldown(
  db: Queryable,
  orgId: string,
  key: string,
  now: Date,
): Promise<boolean> {
  return !!(await lastClosedWithinCooldown(db, orgId, key, now));
}

const memoryParams = (m: WakeMemory | undefined) =>
  m ? [m.state, JSON.stringify(m.members), m.wokeAt] : [null, '{}', null];

export async function insertRow(
  db: Queryable,
  r: NewLogRow,
  now: Date,
  memory?: WakeMemory | undefined,
): Promise<string> {
  const id = randomUUID();
  await exec(
    db,
    `INSERT INTO ceo_operator_log (id, org_id, project_id, key, kind, status, verdict, outcome, saw, did, why,
       subject_kind, subject_id, link_label, ceo_action_id, level, first_seen_at, last_seen_at,
       wake_state, wake_members, woke_at, desk_item_id)
     VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$18::jsonb,$19,$20)
     ON CONFLICT (org_id, key) WHERE status = 'open' DO NOTHING`,
    [
      id,
      r.orgId,
      r.projectId ?? null,
      r.key,
      r.kind,
      r.verdict,
      r.outcome,
      r.saw,
      r.did,
      r.why ?? null,
      r.subjectKind ?? null,
      r.subjectId ?? null,
      r.linkLabel ?? null,
      r.actionId ?? null,
      r.level,
      now,
      ...memoryParams(memory),
      r.deskItemId ?? null,
    ],
  );
  return id;
}

/**
 * The verdict changed while the row was open (the owner moved a switch), or Ada was woken again: the row is brought up
 * to date in place. A memory is written only with a wake that was sent; without one the row keeps what it remembers.
 */
export async function updateRow(
  db: Queryable,
  id: string,
  r: NewLogRow,
  now: Date,
  memory?: WakeMemory | undefined,
): Promise<void> {
  await exec(
    db,
    `UPDATE ceo_operator_log SET verdict=$2, outcome=$3, saw=$4, did=$5, why=$6, subject_kind=$7, subject_id=$8,
       link_label=$9, ceo_action_id=$10, level=$11, last_seen_at=$12,
       wake_state=CASE WHEN $13 THEN $14 ELSE wake_state END,
       wake_members=CASE WHEN $13 THEN $15::jsonb ELSE wake_members END,
       woke_at=CASE WHEN $13 THEN $16::timestamptz ELSE woke_at END,
       desk_item_id=COALESCE($17::uuid, desk_item_id)
     WHERE id=$1`,
    [
      id,
      r.verdict,
      r.outcome,
      r.saw,
      r.did,
      r.why ?? null,
      r.subjectKind ?? null,
      r.subjectId ?? null,
      r.linkLabel ?? null,
      r.actionId ?? null,
      r.level,
      now,
      !!memory,
      ...memoryParams(memory),
      r.deskItemId ?? null,
    ],
  );
}

/** Ada already knows the condition: the row remembers what it looks like now, with no wake. */
export async function rememberRow(
  db: Queryable,
  id: string,
  memory: WakeMemory,
  saw: string,
  now: Date,
): Promise<void> {
  await exec(
    db,
    `UPDATE ceo_operator_log SET last_seen_at=$2, saw=$3, wake_state=$4, wake_members=$5::jsonb WHERE id=$1`,
    [id, now, saw, memory.state, JSON.stringify(memory.members)],
  );
}

/** The conditions still open that Ada was told of, or that wait for the owner, oldest first (for her brief). */
export async function openConditions(db: Queryable, orgId: string, limit = 20) {
  return rows<{
    key: string;
    kind: string;
    outcome: string;
    saw: string;
    subject_kind: string | null;
    subject_id: string | null;
    first_seen_at: Date;
    woke_at: Date | null;
  }>(
    db,
    `SELECT key, kind, outcome, saw, subject_kind, subject_id, first_seen_at, woke_at FROM ceo_operator_log
      WHERE org_id=$1 AND status='open' AND outcome IN ('woke_ada','reported','left_for_owner')
      ORDER BY first_seen_at, key LIMIT $2`,
    [orgId, limit],
  );
}

export async function touchRow(db: Queryable, id: string, now: Date): Promise<void> {
  await exec(db, `UPDATE ceo_operator_log SET last_seen_at=$2 WHERE id=$1`, [id, now]);
}

/** Open rows whose condition is gone are closed (this starts the cool-down). */
export async function closeCleared(
  db: Queryable,
  orgId: string,
  liveKeys: string[],
  now: Date,
): Promise<void> {
  // Question rows are kept by the question clock (every sweep), not by the pass: the pass never closes them.
  await exec(
    db,
    `UPDATE ceo_operator_log SET status='closed', closed_at=$3
      WHERE org_id=$1 AND status='open' AND NOT (key = ANY($2::text[])) AND kind <> 'question'`,
    [orgId, liveKeys, now],
  );
}

/** The open rows of one kind (the question clock's, the standing-still board's). */
export async function openRowsOfKind(db: Queryable, orgId: string, kind: OperatorKind) {
  return rows<{
    id: string;
    key: string;
    subject_kind: string | null;
    subject_id: string | null;
    project_id: string | null;
    first_seen_at: Date;
    due_at: Date | null;
    first_action_at: Date | null;
    first_action: string | null;
    wake_state: string | null;
    woke_at: Date | null;
  }>(
    db,
    `SELECT id, key, subject_kind, subject_id, project_id, first_seen_at, due_at, first_action_at, first_action, wake_state, woke_at
       FROM ceo_operator_log WHERE org_id=$1 AND kind=$2 AND status='open' ORDER BY first_seen_at, key`,
    [orgId, kind],
  );
}

/** Sets the question clock's (or the board's) deadline columns on a row; null leaves a column as it is. */
export async function setDeadlineColumns(
  db: Queryable,
  id: string,
  c: {
    now: Date;
    dueAt?: Date | null;
    firstActionAt?: Date | null;
    firstAction?: string | null;
    movedAt?: Date | null;
    wakeState?: string | null;
    wokeAt?: Date | null;
    outcome?: OperatorOutcome | null;
    did?: string | null;
    why?: string | null;
  },
): Promise<void> {
  await exec(
    db,
    `UPDATE ceo_operator_log SET last_seen_at=$2,
       due_at=COALESCE($3, due_at), first_action_at=COALESCE($4, first_action_at), first_action=COALESCE($5, first_action),
       moved_at=COALESCE($6, moved_at), wake_state=COALESCE($7, wake_state), woke_at=COALESCE($8, woke_at),
       outcome=COALESCE($9, outcome), did=COALESCE($10, did), why=COALESCE($11, why)
     WHERE id=$1`,
    [
      id,
      c.now,
      c.dueAt ?? null,
      c.firstActionAt ?? null,
      c.firstAction ?? null,
      c.movedAt ?? null,
      c.wakeState ?? null,
      c.wokeAt ?? null,
      c.outcome ?? null,
      c.did ?? null,
      c.why ?? null,
    ],
  );
}

/** Closes one row (a question that is no longer open or no longer blocks). */
export async function closeRow(db: Queryable, id: string, now: Date): Promise<void> {
  await exec(db, `UPDATE ceo_operator_log SET status='closed', closed_at=$2 WHERE id=$1 AND status='open'`, [
    id,
    now,
  ]);
}

/** The entries of the period (default: the last 24 hours), oldest first, for the "What I did" section. */
export async function operatorEntriesOfPeriod(
  db: Queryable,
  orgId: string,
  since: Date,
): Promise<OperatorEntry[]> {
  const all = await rows(
    db,
    `SELECT l.*, a.status AS action_status FROM ceo_operator_log l LEFT JOIN ceo_actions a ON a.id = l.ceo_action_id
      WHERE l.org_id=$1 AND (l.first_seen_at > $2 OR (l.status='open' AND l.last_seen_at > $2))
      ORDER BY l.first_seen_at, l.key LIMIT 60`,
    [orgId, since],
  );
  // One entry per Desk item: a question the pass already reported on (its own row links the item) shows that row only;
  // the question clock's row keeps the time to first action for the record.
  // The pass's row names the item in desk_item_id (its subject may be the card); older rows only by their subject.
  const reported = new Set(
    all
      .filter((r) => r.kind !== 'question')
      .flatMap((r) => [r.desk_item_id, r.subject_id])
      .filter(Boolean)
      .map(String),
  );
  const list = all.filter(
    (r) => r.kind !== 'question' || !reported.has(String(r.key).slice('question:'.length)),
  );
  const runKeys = list
    .filter((r) => r.kind === 'release_backlog')
    .map((r) => String(r.key).replace(/^backlog:/, ''));
  const triage = runKeys.length ? await triageEntriesOfPeriod(db, orgId, new Date(0), runKeys) : [];
  return list.map((r) => ({
    ...(r.kind === 'release_backlog'
      ? { triage: triage.filter((t) => `backlog:${t.runKey}` === r.key) }
      : {}),
    key: r.key,
    kind: r.kind,
    at: iso(r.first_seen_at) as string,
    saw: r.saw,
    did: r.did,
    outcome: r.outcome,
    ...(r.subject_kind && r.subject_id && r.link_label
      ? {
          link: {
            kind: r.subject_kind === 'project' ? ('ci' as const) : r.subject_kind,
            id: r.subject_id,
            label: r.link_label,
          },
        }
      : {}),
    ...(r.why ? { why: r.why } : {}),
    ...(r.ceo_action_id ? { actionId: r.ceo_action_id } : {}),
  }));
}

/** The subjects the loop acted on in the period (card, desk item or project ids): "Handled by the team" skips them. */
export async function operatorSubjectsOfPeriod(
  db: Queryable,
  orgId: string,
  since: Date,
): Promise<Set<string>> {
  const list = await rows<{ subject_id: string }>(
    db,
    `SELECT DISTINCT subject_id FROM ceo_operator_log
      WHERE org_id=$1 AND subject_id IS NOT NULL AND (first_seen_at > $2 OR (status='open' AND last_seen_at > $2))`,
    [orgId, since],
  );
  return new Set(list.map((r) => r.subject_id));
}
