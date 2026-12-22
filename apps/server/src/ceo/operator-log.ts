import { randomUUID } from 'node:crypto';
import { OPERATOR, type OperatorEntry, type OperatorKind, type OperatorOutcome } from '@aom/shared';
import { exec, iso, one, type Queryable, rows } from '../db/sql.ts';
import { triageEntriesOfPeriod } from './backlog-triage.ts';

/** The operator loop's log: one open row per condition key (GWP-420). Plain table, written by `operatorStep`. */

export interface LogRow {
  id: string;
  key: string;
  kind: OperatorKind;
  outcome: OperatorOutcome;
  verdict: string;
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
  level: string;
}

export async function openRow(db: Queryable, orgId: string, key: string): Promise<LogRow | undefined> {
  return one<LogRow>(
    db,
    `SELECT id, key, kind, outcome, verdict FROM ceo_operator_log WHERE org_id=$1 AND key=$2 AND status='open'`,
    [orgId, key],
  );
}

/** A key closed within the cool-down: a flapping signal does not act again. */
export async function closedWithinCooldown(
  db: Queryable,
  orgId: string,
  key: string,
  now: Date,
): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM ceo_operator_log WHERE org_id=$1 AND key=$2 AND status='closed' AND closed_at > $3 LIMIT 1`,
    [orgId, key, new Date(now.getTime() - OPERATOR.cooldownHours * 3_600_000)],
  ));
}

export async function insertRow(db: Queryable, r: NewLogRow, now: Date): Promise<string> {
  const id = randomUUID();
  await exec(
    db,
    `INSERT INTO ceo_operator_log (id, org_id, project_id, key, kind, status, verdict, outcome, saw, did, why,
       subject_kind, subject_id, link_label, ceo_action_id, level, first_seen_at, last_seen_at)
     VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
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
    ],
  );
  return id;
}

/** The verdict changed while the row was open (the owner moved a switch): the row is brought up to date in place. */
export async function updateRow(db: Queryable, id: string, r: NewLogRow, now: Date): Promise<void> {
  await exec(
    db,
    `UPDATE ceo_operator_log SET verdict=$2, outcome=$3, saw=$4, did=$5, why=$6, subject_kind=$7, subject_id=$8,
       link_label=$9, ceo_action_id=$10, level=$11, last_seen_at=$12 WHERE id=$1`,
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
    ],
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
  await exec(
    db,
    `UPDATE ceo_operator_log SET status='closed', closed_at=$3
      WHERE org_id=$1 AND status='open' AND NOT (key = ANY($2::text[]))`,
    [orgId, liveKeys, now],
  );
}

/** The entries of the period (default: the last 24 hours), oldest first, for the "What I did" section. */
export async function operatorEntriesOfPeriod(
  db: Queryable,
  orgId: string,
  since: Date,
): Promise<OperatorEntry[]> {
  const list = await rows(
    db,
    `SELECT l.*, a.status AS action_status FROM ceo_operator_log l LEFT JOIN ceo_actions a ON a.id = l.ceo_action_id
      WHERE l.org_id=$1 AND (l.first_seen_at > $2 OR (l.status='open' AND l.last_seen_at > $2))
      ORDER BY l.first_seen_at, l.key LIMIT 60`,
    [orgId, since],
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
