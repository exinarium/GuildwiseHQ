import {
  FULL_CAPACITY_REPORT,
  type FloorDigest,
  highRiskSummary,
  ShiftRejectReasonSchema,
  type SignalBrief,
} from '@aom/shared';
import { spendDigest } from '../costs/index.ts';
import { iso, type Queryable, rows } from '../db/sql.ts';
import { plainText, questionTitles, summarize } from './report-text.ts';

export const toSignalBrief = (r: Record<string, any>): SignalBrief => ({
  id: r.id,
  kind: r.kind,
  urgency: r.urgency,
  fingerprint: r.fingerprint,
  count: r.count,
  status: r.status,
  firstSeenAt: iso(r.first_seen_at) as string,
  lastSeenAt: iso(r.last_seen_at) as string,
  subject: r.subject,
  evidence: r.evidence ?? {},
});

/** Time of the organization's previous floor report (null before the first). */
export async function lastFloorReportAt(db: Queryable, orgId: string): Promise<Date | null> {
  const r = await rows<{ t: Date | null }>(
    db,
    `SELECT max(created_at) AS t FROM desk_items WHERE org_id=$1 AND subkind IN ('floor_report','ceo_report')`,
    [orgId],
  );
  return r[0]?.t ? new Date(r[0].t) : null;
}

/**
 * The facts of the daily floor report (owner decision B6): phases waiting or open and those held open by late bugs
 * (A6), stuck, blocked and backing-off cards, repeated approvals, failures, the open DevOps requests and what the BA
 * resolved by itself. Deterministic SQL; the BA only adds prose (or the server's template does).
 */
export async function buildFloorDigest(
  db: Queryable,
  orgId: string,
  now: Date,
  localDate: string,
): Promise<FloorDigest> {
  const since = await lastFloorReportAt(db, orgId);
  const sinceOrEpoch = since ?? new Date(0);

  const phaseRows = await rows(
    db,
    `SELECT ph.id, ph.ref, ph.name, ph.status, ph.completed_at, p.key AS project_key
       FROM phases ph JOIN projects p ON p.id = ph.project_id
      WHERE ph.org_id=$1 AND p.status='active'
        AND ph.status NOT IN ('proposed','done','done_with_failures','followups_rejected','discarded','cancelled')
      ORDER BY ph.created_at, ph.id`,
    [orgId],
  );
  const lateBugRows = phaseRows.length
    ? await rows(
        db,
        `SELECT c.phase_id, c.ref FROM cards c JOIN phases ph ON ph.id = c.phase_id
          WHERE c.phase_id = ANY($1::uuid[]) AND c.origin = 'test_failure' AND c.status NOT IN ('done','cancelled')
            AND ph.completed_at IS NOT NULL AND c.created_at > ph.completed_at
          ORDER BY c.created_at`,
        [phaseRows.map((p) => p.id)],
      )
    : [];
  const phases = phaseRows.map((p) => ({
    ref: p.ref as string,
    name: p.name as string,
    status: p.status as string,
    projectKey: p.project_key as string,
    lateBugs: lateBugRows.filter((b) => b.phase_id === p.id).map((b) => b.ref as string),
  }));

  const signalRows = await rows(
    db,
    `SELECT * FROM ba_signals WHERE org_id=$1 AND status <> 'resolved' ORDER BY first_seen_at, id`,
    [orgId],
  );
  const signals = signalRows.map((r) => ({
    ...toSignalBrief(r),
    isNew: r.status === 'open' || (r.reported_at ? new Date(r.reported_at) > sinceOrEpoch : true),
  }));

  const backing = await rows(
    db,
    `SELECT c.ref, c.title, c.retry_failures, c.retry_after FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.org_id=$1 AND p.status='active' AND c.retry_after > $2 AND c.status NOT IN ('done','cancelled')
      ORDER BY c.retry_after`,
    [orgId, now],
  );

  const devops = await rows(
    db,
    `SELECT r.id, r.summary, r.status, w.name AS ws_name FROM devops_requests r JOIN workstations w ON w.id = r.workstation_id
      WHERE r.org_id=$1 AND r.status IN ('queued','running','needs_approval') ORDER BY r.created_at`,
    [orgId],
  );

  const resolved = await rows(
    db,
    `SELECT d.id, d.title, d.triage, d.status, d.ba_note, d.answer FROM desk_items d
      WHERE d.org_id=$1 AND d.updated_at > $2
        AND (d.triage IN ('dismissed','merged')
             OR (d.status='answered' AND d.kind='question' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = d.answered_by_agent_id AND a.role_key='ba')))
      ORDER BY d.updated_at`,
    [orgId, sinceOrEpoch],
  );

  // High-risk cards finished (merge, PR or push) since the last report with the reviewer's risk call `high` (unknown and
  // NULL do not count). The first report, or a long gap, looks back 24 hours at most; the newest HIGH_RISK_LIMIT are listed.
  const riskSince = since ?? new Date(now.getTime() - 24 * 3600_000);
  const highRiskAll = await rows(
    db,
    `SELECT c.ref, c.title, c.review_risk->>'analysis' AS analysis, p.key
       FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.org_id=$1 AND c.status='done' AND c.finalized_at > $2 AND c.review_risk->>'level' = 'high'
      ORDER BY c.finalized_at DESC, c.id DESC LIMIT ${HIGH_RISK_LIMIT + 1000}`,
    [orgId, riskSince],
  );
  const highRisk = highRiskAll.slice(0, HIGH_RISK_LIMIT);

  // A24: holds a workstation has waited more than an hour for an approval (open, not run out), oldest first.
  const localHolds = await rows(
    db,
    `SELECT h.kind, h.held_at, w.name AS ws_name, c.ref AS card_ref
       FROM workstation_holds h JOIN workstations w ON w.id = h.workstation_id LEFT JOIN cards c ON c.id = h.card_id
      WHERE h.org_id=$1 AND h.closed_at IS NULL AND h.expires_at > $2 AND h.held_at < $3
      ORDER BY h.held_at, h.id LIMIT ${HIGH_RISK_LIMIT}`,
    [orgId, now, new Date(now.getTime() - 3600_000)],
  );
  // Computers that kept refusing shifts as busy (at their shift limit): one row per computer, only when the refusals
  // are spread over a while (one burst is not "at full capacity"). A capacity fact, never a bug or a Desk item.
  const fullCapacity = await rows(
    db,
    `SELECT w.name AS ws_name, count(*)::int AS n, min(s.ended_at) AS first_at, max(s.ended_at) AS last_at
       FROM shifts s JOIN workstations w ON w.id = s.workstation_id
      WHERE s.org_id=$1 AND s.outcome='rejected' AND s.rejection_code=$2 AND s.ended_at > $3
      GROUP BY w.id, w.name
     HAVING count(*) >= $4 AND max(s.ended_at) - min(s.ended_at) >= make_interval(mins => $5)
      ORDER BY n DESC, w.name`,
    [
      orgId,
      ShiftRejectReasonSchema.enum.busy,
      new Date(now.getTime() - FULL_CAPACITY_REPORT.lookbackHours * 3600_000),
      FULL_CAPACITY_REPORT.minRefusals,
      FULL_CAPACITY_REPORT.minSpanMinutes,
    ],
  );
  // High-risk cards that finished without the owner approval because the project turned it off (the per-card marker is
  // set when the review or the finalize gate waived it), and the projects where the switch is off now.
  const waivedAll = await rows(
    db,
    `SELECT c.ref, c.title, c.high_risk_paths, c.finalize_result, c.finalized_at, p.key
       FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.org_id=$1 AND c.status='done' AND c.finalized_at > $2 AND c.owner_approval_reason = 'waived_high_risk'
      ORDER BY c.finalized_at DESC, c.id DESC LIMIT ${HIGH_RISK_LIMIT + 1000}`,
    [orgId, riskSince],
  );
  const waived = waivedAll.slice(0, HIGH_RISK_LIMIT);
  const approvalOff = await rows(
    db,
    `SELECT p.key, p.name, p.owner_approval_high_risk_changed_at AS at, u.display_name AS by_name
       FROM projects p LEFT JOIN users u ON u.id = p.owner_approval_high_risk_changed_by
      WHERE p.org_id=$1 AND p.status='active' AND p.owner_approval_high_risk = false ORDER BY p.key`,
    [orgId],
  );

  const failures = await rows(
    db,
    `SELECT c.ref, c.title, count(*)::int AS n FROM shifts s JOIN cards c ON c.id = s.card_id
      WHERE s.org_id=$1 AND s.status='ended' AND s.outcome IN ('no_report','crashed','timeout') AND s.ended_at > $2
      GROUP BY c.ref, c.title ORDER BY n DESC, c.ref`,
    [orgId, sinceOrEpoch],
  );

  // The report is read by a person: ids, validation messages and long request bodies are turned into plain words.
  const titles = await questionTitles(db, orgId, [
    ...signals.flatMap((s) => [s.subject?.title, s.subject?.detail]),
    ...resolved.map((r) => r.ba_note ?? r.answer),
    ...resolved.map((r) => r.title),
    ...devops.map((r) => r.summary),
  ]);
  const plain = (t: unknown): string => plainText(String(t ?? ''), titles);
  const readableSignals = signals.map((s) => ({
    ...s,
    subject: {
      ...s.subject,
      ...(s.subject?.title !== undefined ? { title: plain(s.subject.title) } : {}),
      ...(s.subject?.detail !== undefined ? { detail: plain(s.subject.detail) } : {}),
    },
  }));

  const interests = await interestsDigest(db, orgId, sinceOrEpoch);
  const spend = await spendDigest(db, orgId, now, sinceOrEpoch);

  return {
    generatedAt: now.toISOString(),
    localDate,
    since: since ? since.toISOString() : null,
    phases,
    signals: readableSignals,
    backingOff: backing.map((b) => ({
      ref: b.ref,
      title: b.title,
      failures: b.retry_failures,
      until: iso(b.retry_after) as string,
    })),
    devopsOpen: devops.map((r) => ({
      id: r.id,
      summary: summarize(plain(r.summary)),
      status: r.status,
      workstation: r.ws_name,
    })),
    resolvedByBa: resolved.map((r) => ({
      id: r.id,
      title: plain(r.title),
      how: r.triage === 'merged' ? 'merged' : r.triage === 'dismissed' ? 'dismissed' : 'answered',
      note: (r.ba_note ?? r.answer) ? summarize(plain(r.ba_note ?? r.answer)) || null : null,
    })),
    highRiskMerges: highRisk.map((c) => ({
      ref: c.ref,
      title: c.title,
      projectKey: c.key,
      analysis: summarize(plain(c.analysis ?? '')),
    })),
    highRiskMergesMore: Math.max(0, highRiskAll.length - highRisk.length),
    localHolds: localHolds.map((h) => ({
      workstation: h.ws_name,
      kind: h.kind,
      card: h.card_ref ?? null,
      heldAt: (h.held_at as Date).toISOString(),
      ageMinutes: Math.max(0, Math.floor((now.getTime() - (h.held_at as Date).getTime()) / 60_000)),
    })),
    fullCapacity: fullCapacity.map((c) => ({
      workstation: c.ws_name,
      refusals: c.n,
      hours: Math.max(
        1,
        Math.ceil((new Date(c.last_at).getTime() - new Date(c.first_at).getTime()) / 3_600_000),
      ),
    })),
    highRiskApprovalOff: approvalOff.map((r) => ({
      projectKey: r.key,
      projectName: r.name,
      byName: r.by_name ?? 'unknown',
      at: iso(r.at),
    })),
    highRiskWithoutApproval: waived.map((c) => ({
      ref: c.ref,
      title: c.title,
      projectKey: c.key,
      categories: riskCategoryLabels((c.high_risk_paths ?? []) as string[]),
      landed: landedAs(c.finalize_result),
      at: iso(c.finalized_at) as string,
    })),
    highRiskWithoutApprovalMore: Math.max(0, waivedAll.length - waived.length),
    failures: failures.map((f) => ({ ref: f.ref, title: f.title, failedShifts: f.n })),
    interests,
    spend,
  };
}

/** The readable risk categories of a card's high-risk paths ('rated high by the reviewer' when none matched). */
export function riskCategoryLabels(paths: readonly string[]): string[] {
  const labels = highRiskSummary(paths).labels;
  return labels.length ? labels : ['rated high by the reviewer'];
}

/** Where a finished card landed: the short merge commit, the pull request or the pushed branch. */
export function landedAs(r: unknown): string | null {
  const f = (r ?? {}) as { mergeCommit?: string; prUrl?: string; pushedBranch?: string };
  return f.mergeCommit?.slice(0, 10) ?? f.prUrl ?? f.pushedBranch ?? null;
}

const HIGHLIGHTS_PER_INTEREST = 3;
const HIGH_RISK_LIMIT = 20;

/**
 * The interests of the organization for the floor report and the interests e-mail: counts, the top delivered items per
 * interest since `since` (what a delivery put on the desk: useful-rated first, then the curator's order, never an item
 * rated irrelevant or boring) and the interests that cannot run.
 */
export async function interestsDigest(
  db: Queryable,
  orgId: string,
  since: Date,
): Promise<FloorDigest['interests']> {
  const all = await rows(
    db,
    `SELECT id, name, status, fail_count, last_error FROM interests
      WHERE org_id=$1 AND project_id IS NOT NULL AND archived_at IS NULL ORDER BY lower(name), id`,
    [orgId],
  );
  const runs = await rows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM interest_runs WHERE org_id=$1 AND started_at > $2`,
    [orgId, since],
  );
  const items = await rows(
    db,
    `SELECT c.interest_id, d.title, d.kind, d.source, d.url, d.verdict FROM digest_items d
       JOIN cards c ON c.id = d.card_id JOIN interests i ON i.id = c.interest_id
      WHERE i.org_id=$1 AND i.archived_at IS NULL AND d.delivered_at IS NOT NULL AND d.delivered_at > $2
      ORDER BY d.event_seq, d.position`,
    [orgId, since],
  );
  const highlights = [];
  let delivered = 0;
  let unrated = 0;
  for (const i of all) {
    const mine = items.filter((x) => x.interest_id === i.id);
    delivered += mine.length;
    unrated += mine.filter((x) => x.verdict == null).length;
    const shown = [
      ...mine.filter((x) => x.verdict === 'useful'),
      ...mine.filter((x) => x.verdict == null),
    ].slice(0, HIGHLIGHTS_PER_INTEREST);
    if (shown.length)
      highlights.push({
        interest: i.name as string,
        items: shown.map((x) => ({ title: x.title, kind: x.kind, source: x.source, url: x.url })),
        more: Math.max(
          0,
          mine.filter((x) => x.verdict !== 'irrelevant' && x.verdict !== 'boring').length - shown.length,
        ),
      });
  }
  return {
    count: all.length,
    active: all.filter((i) => i.status === 'active').length,
    runs: runs[0]?.n ?? 0,
    delivered,
    unrated,
    highlights,
    failing: all
      .filter((i) => Number(i.fail_count) >= 3)
      .map((i) => ({ interest: i.name, failCount: Number(i.fail_count), error: i.last_error ?? null })),
  };
}
