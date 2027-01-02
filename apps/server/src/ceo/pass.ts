import { randomUUID } from 'node:crypto';
import {
  CEO_OUTCOME,
  CEO_READ_BOX_CAPABILITY,
  type CeoShift,
  floorDigestIsEmpty,
  floorReportDue,
  isHandoverReason,
  type ReadRepo,
  type ServerToRunnerOf,
  type ShiftBrief,
  streamId,
} from '@aom/shared';
import { loadRole } from '../catalogue/loader.ts';
import { orgScope, runnerActor, SYSTEM_ACTOR } from '../commands/common.ts';
import { orgGraphScopeFor } from '../commands/org-graph.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { subjectProjectPaused } from '../dispatcher/project-hold.ts';
import { ceoName } from '../push/ceo-name.ts';
import { agentSpecFor, shiftVaults } from '../runner-gateway/brief.ts';
import { projectReadRepos } from '../runner-gateway/read-repos.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { buildCeoBrief, ceoReadableText } from './brief.ts';
import { carrierProject } from './carrier.ts';
import { ageDecisionMemories } from './decision-memory.ts';
import { buildFloorDigest } from './digest.ts';
import { ceoGate } from './gate.ts';
import { OPERATOR_MESSAGE_REASON, snapshotKeyBatch } from './key-chat.ts';
import { closeEpisodeNotice, closeSupersededNotices } from './notice-supersede.ts';
import { notifyOwner } from './notify.ts';
import { checkOrgBudget } from './orgbudget.ts';
import { reportingOf } from './prefs.ts';
import { postFallbackReview } from './report.ts';
import { ceoFailures, FAILURE_NOTICE_AT, releaseBatch, releaseStuckBatches } from './shift.ts';
import { type CeoState, ceoReachable, loadCeo } from './state.ts';
import { enqueueWake } from './wakes.ts';

type ShiftStartPayload = Omit<ServerToRunnerOf<'shift.start'>, 'v' | 'id' | 'type' | 'ts'>;

export const CEO_WAKE_MAX_MINUTES = 15;
export const CEO_REVIEW_MAX_MINUTES = 30;
const OFFLINE_NOTICE_MS = 30 * 60_000;
const FALLBACK_REVIEW_MS = 2 * 3600_000;
const MISSED_DROP_MS = 24 * 3600_000;
const OVERRUN_SLACK_MS = 10 * 60_000;
const MAX_ATTEMPTS = 2;

/** Model and effort for a purpose: the owner's settings (wake, review, chat) override the role default. */
export function modelFor(
  ceo: CeoState,
  purpose: 'wake' | 'review' | 'chat' | 'handover',
): { model: string; effort: string } {
  return ceo.settings.models[purpose];
}

/** The outcomes a CEO shift may report. */
export const ceoOutcomes = (purpose: 'wake' | 'review'): BriefOutcome[] =>
  purpose === 'review'
    ? [{ id: CEO_OUTCOME.report, label: 'The daily report', kind: 'success', data: 'ceoReport' }]
    : [{ id: CEO_OUTCOME.done, label: 'The wake is handled', kind: 'success', data: 'ceoDone' }];

type BriefOutcome = ShiftBrief['shift']['outcomes'][number];

/** The `shift.start` of a CEO batch: no worktree, the brief carries a placeholder card (like a BA task). */
async function buildCeoShiftStart(
  ctx: Ctx,
  ceo: CeoState,
  agent: Row,
  batchId: string,
  shiftId: string,
  wakes: Row[],
  purpose: 'wake' | 'review',
  localDate?: string,
  workstationId?: string,
): Promise<ShiftStartPayload | null> {
  const role = await loadRole(ctx.pool, agent.org_id, agent.role_key, agent.role_version);
  if (!role) return null;
  const projectId = await carrierProject(ctx.pool, agent.org_id, null);
  const project = projectId
    ? await one(ctx.pool, 'SELECT * FROM projects WHERE id=$1', [projectId])
    : undefined;
  // GWP-600: the read box only where the CEO's workstation can hold it; the code of the batch's projects only (server
  // records: wake subjects, repository rows and the workstation's capabilities, never any wake text)
  const readBox = workstationId ? await ceoReadBoxOffered(ctx, workstationId) : false;
  const readRepos = readBox ? await ceoReadRepos(ctx, agent.org_id as string, wakes) : [];
  const built = await buildCeoBrief(ctx, ceo, agent, wakes, purpose, localDate);
  const reasons = built.reasons;
  const text = readBox ? `${built.text}\n\n${ceoReadableText(readRepos.map((r) => r.name))}` : built.text;
  const maxMinutes = purpose === 'review' ? CEO_REVIEW_MAX_MINUTES : CEO_WAKE_MAX_MINUTES;
  const handover = purpose === 'wake' && wakes.some((w) => isHandoverReason(String(w.reason)));
  const m = modelFor(ceo, purpose === 'review' ? 'review' : handover ? 'handover' : 'wake');
  // The CEO's configured model is its own route; the workstation's switch replaces it (GWP-462).
  const spec = await agentSpecFor(ctx, agent, {
    own: { runtime: agent.runtime as string, model: m.model, ...(m.effort ? { effort: m.effort } : {}) },
  });
  const ceoShift: CeoShift = {
    purpose,
    batchId,
    wakeIds: wakes.map((w) => w.id),
    reasons,
    brief: text,
    ...(localDate ? { localDate } : {}),
  };
  const brief: ShiftBrief = {
    shift: {
      id: shiftId,
      kind: 'ceo',
      stage: 'ceo',
      stageLabel: purpose === 'review' ? 'Daily review' : 'Wake',
      doneCriteria: purpose === 'review' ? 'The daily report is written.' : 'Every reason is handled.',
      outcomes: ceoOutcomes(purpose),
      maxShiftMinutes: maxMinutes,
    },
    agent: { id: agent.id, name: agent.name, seniority: agent.seniority },
    card: {
      id: batchId,
      ref: 'CEO',
      title: purpose === 'review' ? 'Daily review' : 'Management wake',
      cardType: 'support',
      fields: {},
      riskTier: null,
      reworkRound: 0,
      completionAction: null,
      docsNeeded: false,
      dependencies: [],
    },
    project: {
      id: project?.id ?? '00000000-0000-4000-8000-000000000000',
      key: project?.key ?? 'ORG',
      name: project?.name ?? 'Organization',
      workingBranch: 'main',
      e2eGlobs: [],
      architecturalGlobs: [],
    },
    role: {
      key: role.definition.key,
      name: role.definition.name,
      instructions: role.definition.instructions,
      coreRules: role.definition.coreRules,
      skills: agent.skills,
    },
    handoffs: [],
    reviewComments: [],
    thread: [],
    standingOrders: [],
    ledger: [],
  };
  // `vault` stays the one vault writes go to; `vaults` lists every vault the shift reads (the organization vault and
  // the project's own), as for a question shift of the same project.
  const vaults = projectId ? await shiftVaults(ctx, agent, projectId) : { vault: null };
  return {
    shiftId,
    claimId: randomUUID(),
    kind: 'ceo',
    agent: spec,
    brief,
    worktree: null,
    prepare: { rebase: false },
    orgId: agent.org_id,
    maxShiftMinutes: maxMinutes,
    ceo: readBox ? { ...ceoShift, readBox: true } : ceoShift,
    ...(readBox && readRepos.length ? { readRepos } : {}),
    ...vaults,
    ...(await orgGraphScopeFor(ctx, agent.org_id).then((orgGraph) => (orgGraph ? { orgGraph } : {}))),
  };
}

/** GWP-600: does the CEO's workstation advertise the read box (`ceo-read-box:1`)? */
export async function ceoReadBoxOffered(ctx: Ctx, workstationId: string): Promise<boolean> {
  const caps = await one<{ capabilities: string[] | null }>(
    ctx.pool,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  return (caps?.capabilities ?? []).includes(CEO_READ_BOX_CAPABILITY);
}

/** GWP-600: at most this many repositories are sent to one CEO read box. */
export const CEO_READ_REPOS_MAX = 8;

/**
 * GWP-600: the repositories a woken CEO shift may read: those of the projects its wakes are about (a card, a project, a Desk
 * item, a deploy run), of this organization only, project repositories only, deduplicated, at most `CEO_READ_REPOS_MAX`.
 * Only the subject columns of the wake rows are read, never their text.
 */
export async function ceoReadRepos(ctx: Ctx, orgId: string, wakes: Row[]): Promise<ReadRepo[]> {
  const projects: string[] = [];
  const add = (id: unknown) => {
    if (typeof id === 'string' && !projects.includes(id)) projects.push(id);
  };
  const lookup: Record<string, string> = {
    card: 'SELECT c.project_id AS id FROM cards c JOIN projects p ON p.id=c.project_id WHERE c.id=$1 AND p.org_id=$2',
    project: 'SELECT id FROM projects WHERE id=$1 AND org_id=$2',
    desk: 'SELECT d.project_id AS id FROM desk_items d JOIN projects p ON p.id=d.project_id WHERE d.id=$1 AND p.org_id=$2',
    deploy_run:
      'SELECT r.project_id AS id FROM deploy_runs r JOIN projects p ON p.id=r.project_id WHERE r.id=$1 AND p.org_id=$2',
  };
  for (const w of wakes) {
    const sql = lookup[String(w.subject_kind ?? '')];
    if (!sql || typeof w.subject_id !== 'string') continue;
    try {
      add((await one<{ id: string }>(ctx.pool, sql, [w.subject_id, orgId]))?.id);
    } catch {
      // a subject that does not resolve gives no code (the board is still read through `aom ceo`)
    }
  }
  const out: ReadRepo[] = [];
  for (const id of projects) {
    for (const r of await projectReadRepos(ctx.pool, id)) {
      if (out.length >= CEO_READ_REPOS_MAX) return out;
      if (r.kind === 'project' && !out.some((o) => o.repoId === r.repoId)) out.push(r);
    }
  }
  return out;
}

/** Has a CEO shift run (started) since `since`? */
async function ceoShiftSince(ctx: Ctx, orgId: string, since: Date): Promise<boolean> {
  return !!(await one(
    ctx.pool,
    `SELECT 1 FROM shifts s JOIN agents a ON a.id = s.agent_id
      WHERE s.kind='ceo' AND a.org_id=$1 AND s.started_at > $2 AND COALESCE(s.outcome,'') NOT IN ('rejected','lost') LIMIT 1`,
    [orgId, since],
  ));
}

/** Is the CEO's workstation unreachable for a while with something urgent waiting? One e-mail and one notice. */
async function offlineNotice(
  ctx: Ctx,
  ceo: CeoState,
  block: { reason: string; unreachable: boolean; noHome?: boolean } | null,
  now: Date,
): Promise<void> {
  const waiting = await one<{ at: Date }>(
    ctx.pool,
    `SELECT min(created_at) AS at FROM ceo_wakes WHERE org_id=$1 AND status='pending' AND urgency='urgent'`,
    [ceo.orgId],
  );
  const flag = await one<{ at: Date }>(
    ctx.pool,
    `SELECT at FROM ceo_flags WHERE org_id=$1 AND flag='offline_notice'`,
    [ceo.orgId],
  );
  if (!block || !waiting?.at) {
    // The episode ends only when a CEO shift has actually run since the notice: being reachable for a moment (or the urgent
    // wake being dropped) is not recovery, and clearing the flag then made the notice flap (33 times in production).
    if (flag && (await ceoShiftSince(ctx, ceo.orgId, new Date(flag.at)))) {
      await exec(ctx.pool, `DELETE FROM ceo_flags WHERE org_id=$1 AND flag='offline_notice'`, [ceo.orgId]);
      // p3 (card 3, rule 4): the episode ended, so its own notice closes
      await closeEpisodeNotice(ctx, ceo.orgId, 'offline');
    }
    return;
  }
  if (flag || now.getTime() - new Date(waiting.at).getTime() < OFFLINE_NOTICE_MS) return;
  await exec(
    ctx.pool,
    `INSERT INTO ceo_flags (org_id, flag, value, at) VALUES ($1,'offline_notice','1',$2) ON CONFLICT DO NOTHING`,
    [ceo.orgId, now],
  );
  const name = await ceoName(ctx.pool, ceo.orgId);
  await notifyOwner(ctx, ceo.orgId, {
    kind: 'urgent',
    title: block.noHome
      ? `${name} has no computer`
      : block.unreachable
        ? `${name} is offline`
        : `${name} is not running: ${block.reason}`.slice(0, 200),
    text: block.noHome
      ? `Something urgent is waiting for ${name}, who has no computer to work on (${block.reason}). Items still reach your desk unchanged. Choose a computer for ${name} on ${name}'s page, or add one.`
      : block.unreachable
        ? `Something urgent is waiting for ${name}, who cannot work right now (${block.reason}). Items still reach your desk unchanged. Bring the computer back online, or sign in again if the login expired.`
        : `Something urgent has been waiting for ${name} for over 30 minutes and no shift was started: ${block.reason}. Items still reach your desk unchanged.`,
    subject: 'offline',
  });
}

/**
 * After `FAILURE_NOTICE_AT` failed CEO shifts in a row: one desk notice (and e-mail) naming the reason. The flag keeps it to
 * one per episode; it is cleared when a shift has run since.
 */
async function failureNotice(
  ctx: Ctx,
  orgId: string,
  streak: number,
  lastError: string | null,
  now: Date,
): Promise<void> {
  const flag = await one(ctx.pool, `SELECT 1 FROM ceo_flags WHERE org_id=$1 AND flag='start_failed'`, [
    orgId,
  ]);
  if (streak < FAILURE_NOTICE_AT) {
    if (flag && streak === 0) {
      await exec(ctx.pool, `DELETE FROM ceo_flags WHERE org_id=$1 AND flag='start_failed'`, [orgId]);
      // p3 (card 3, rule 4): the episode ended, so its own notice closes
      await closeEpisodeNotice(ctx, orgId, 'start_failed');
    }
    return;
  }
  if (flag) return;
  await exec(
    ctx.pool,
    `INSERT INTO ceo_flags (org_id, flag, value, at) VALUES ($1,'start_failed','1',$2) ON CONFLICT DO NOTHING`,
    [orgId, now],
  );
  const reason = lastError ?? 'unknown reason';
  const name = await ceoName(ctx.pool, orgId);
  await notifyOwner(ctx, orgId, {
    kind: 'urgent',
    title: `${name} cannot start: ${reason}`.slice(0, 200),
    text: `The last ${streak} shifts of ${name} failed, so nothing ${name} was woken for has been handled. Reason: ${reason}. Items still reach your desk unchanged. ${name} tries again by itself; the Overview shows the last error.`,
    subject: 'start_failed',
  });
}

/** The deterministic fallback of a `scheduled_brief` wake nobody took in time: a notice, and the wake is closed. */
async function postMissedScheduledBriefs(ctx: Ctx, orgId: string, now: Date): Promise<void> {
  const late = await rows(
    ctx.pool,
    `SELECT id, subject_label, detail FROM ceo_wakes WHERE org_id=$1 AND status='pending' AND reason='scheduled_brief' AND created_at < $2`,
    [orgId, new Date(now.getTime() - FALLBACK_REVIEW_MS)],
  );
  const name = late.length ? await ceoName(ctx.pool, orgId) : '';
  for (const w of late) {
    const d = (w.detail ?? {}) as { instructions?: string };
    await notifyOwner(ctx, orgId, {
      kind: 'needs_you',
      title: `${w.subject_label || 'A scheduled task'} was not carried out`.slice(0, 200),
      text: `${name} could not run for two hours, so this scheduled task was skipped.\n\nWhat the schedule asked for:\n\n${d.instructions ?? ''}`,
      subject: `scheduled_brief:${w.id}`,
    });
    await exec(ctx.pool, `UPDATE ceo_wakes SET status='done', done_at=$2 WHERE id=$1`, [w.id, now]);
  }
}

/** Ends CEO shifts the runner never reported on (a lost connection). */
async function endStale(ctx: Ctx, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - CEO_REVIEW_MAX_MINUTES * 60_000 - OVERRUN_SLACK_MS);
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM shifts WHERE kind='ceo' AND status <> 'ended' AND started_at < $1`,
    [cutoff],
  );
  if (!stale.length) return;
  const { endCeoShift } = await import('./shift.ts');
  for (const s of stale)
    await withAppendTx(ctx.pool, async (tx) => {
      const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
      if (shift)
        await ctx.store.append(
          await endCeoShift(tx, shift, 'lost', {
            error: 'the Guildwise app never reported on this shift',
            at: now,
          }),
          { tx },
        );
    });
}

const isDue = (w: Row, window: number, now: Date) =>
  w.urgency !== 'normal' || now.getTime() - new Date(w.created_at).getTime() >= window;

/**
 * The wakes one shift takes. A message from an API key is worked in its own batch, one key per batch, so Ada's `done`
 * summary (her reply to the key) covers only that key's messages; a review never takes them. Key batches start only
 * while the organization's key batches of the last hour stay below half of `maxWakesPerHour` (at least one). Otherwise
 * the due group with the oldest wake goes first.
 */
export async function chooseWakeGroup(
  ctx: Ctx,
  orgId: string,
  pending: Row[],
  maxWakesPerHour: number,
  window: number,
  now: Date,
): Promise<Row[] | null> {
  const others = pending.filter((w) => w.reason !== OPERATOR_MESSAGE_REASON);
  if (others.some((w) => w.reason === 'daily_review')) return others;
  const groups: Row[][] = [];
  if (others.length > 0 && others.some((w) => isDue(w, window, now))) groups.push(others);
  const keyWakes = pending.filter((w) => w.reason === OPERATOR_MESSAGE_REASON);
  if (keyWakes.length > 0) {
    const recent = (
      await one(
        ctx.pool,
        `SELECT count(DISTINCT batch_id)::int AS n FROM ceo_wakes
          WHERE org_id=$1 AND reason=$2 AND batch_id IS NOT NULL AND taken_at >= $3`,
        [orgId, OPERATOR_MESSAGE_REASON, new Date(now.getTime() - 3_600_000)],
      )
    )?.n as number;
    if (recent < Math.max(1, Math.floor(maxWakesPerHour / 2))) {
      const byKey = new Map<string, Row[]>();
      for (const w of keyWakes) byKey.set(w.subject_id, [...(byKey.get(w.subject_id) ?? []), w]);
      for (const g of byKey.values()) if (g.some((w) => isDue(w, window, now))) groups.push(g);
    }
  }
  if (groups.length === 0) return null;
  const oldest = (g: Row[]) => Math.min(...g.map((w) => new Date(w.created_at).getTime()));
  return groups.reduce((a, b) => (oldest(b) < oldest(a) ? b : a));
}

/**
 * The CEO dispatcher pass (the shape of `baTaskPass`): per organization with an active CEO, when its workstation is
 * reachable, take every pending wake into one shift (urgent ones at once, normal ones after the debounce window, the
 * daily review when due), at most one shift at a time and `maxWakesPerHour` shifts an hour. Unreachable: wakes wait, an
 * offline notice goes out after 30 minutes, and a review nobody wrote in time is posted from a template.
 */
export async function ceoPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  await endStale(ctx, now);
  const orgs = await rows<{ org_id: string }>(
    ctx.pool,
    `SELECT s.org_id FROM ceo_settings s JOIN organizations o ON o.id = s.org_id AND o.status IN ('trial','active')
      WHERE s.enabled AND NOT s.paused AND s.agent_id IS NOT NULL`,
  );
  let started = 0;
  for (const { org_id: orgId } of orgs) {
    const ceo = await loadCeo(ctx.pool, orgId);
    if (!ceo?.agentId) continue;
    // p3 (card 3): notices the owner has acted on (or that a request ending made moot) close before anything reads the Desk
    await closeSupersededNotices(ctx, orgId).catch((err) =>
      ctx.log.error({ err, orgId }, 'closing superseded CEO notices failed'),
    );
    // Old wakes are not worth a shift any more: the next report lists them as missed while offline.
    await exec(
      ctx.pool,
      `UPDATE ceo_wakes SET status='dropped' WHERE org_id=$1 AND status='pending' AND urgency <> 'scheduled' AND created_at < $2`,
      [orgId, new Date(now.getTime() - MISSED_DROP_MS)],
    );
    // Organization budget: 80% and 100% notices; at 100% minimal mode (only the daily report; the chat is not a wake).
    const { minimal } = await checkOrgBudget(ctx, ceo, now).catch(() => ({ minimal: false }));
    const reach = await ceoReachable(ctx.pool, orgId, now);
    // A review nobody took for two hours: the server writes it.
    const lateReview = await rows(
      ctx.pool,
      `SELECT id, local_date, attempts, created_at FROM ceo_wakes WHERE org_id=$1 AND status='pending' AND reason='daily_review'
          AND (created_at < $2 OR attempts >= $3)`,
      [orgId, new Date(now.getTime() - FALLBACK_REVIEW_MS), MAX_ATTEMPTS],
    );
    for (const r of lateReview)
      await postFallbackReview(ctx, orgId, r.local_date ?? '', [r.id]).catch((err) =>
        ctx.log.error({ err }, 'ceo fallback report failed'),
      );
    // A schedule's task the CEO did not take for two hours (it cannot run): the owner is told it was not carried out.
    await postMissedScheduledBriefs(ctx, orgId, now).catch((err) =>
      ctx.log.error({ err }, 'ceo missed scheduled briefs failed'),
    );
    // A batch that can never finish must not hold its wakes (backlog #79).
    await releaseStuckBatches(ctx, orgId).catch((err) => ctx.log.error({ err }, 'ceo stuck batches failed'));
    // The CEO's shifts keep failing: tell the owner once, with the reason; the Overview shows it too.
    const failures = await ceoFailures(ctx.pool, orgId);
    await failureNotice(ctx, orgId, failures.streak, failures.lastError, now).catch((err) =>
      ctx.log.error({ err }, 'ceo failure notice failed'),
    );
    // Why nothing starts, if so: unreachable, backoff after shifts the runner never started, a running shift, the hourly limit.
    const gate = reach.ok
      ? await ceoGate(ctx.pool, orgId, ceo.policy.limits.maxWakesPerHour, failures, now)
      : null;
    const block = !reach.ok
      ? {
          reason: reach.reason ?? 'unreachable',
          unreachable: true,
          noHome: reach.code === 'removed' || reach.code === 'no_home',
        }
      : gate && gate.code !== 'running'
        ? { reason: gate.text, unreachable: false }
        : null;
    await offlineNotice(ctx, ceo, block, now).catch((err) =>
      ctx.log.error({ err }, 'ceo offline notice failed'),
    );
    if (!reach.ok || gate) continue;

    const all = await rows(
      ctx.pool,
      `SELECT * FROM ceo_wakes WHERE org_id=$1 AND status='pending' ORDER BY created_at, id`,
      [orgId],
    );
    // A wake about a project an Owner or Admin paused waits (it is not taken, so it does not start a shift or burn the
    // hourly limit); it is dropped as old when it outlives MISSED_DROP_MS, like any wake nobody took.
    const live: Row[] = [];
    for (const w of all)
      if (!(await subjectProjectPaused(ctx.pool, w.subject_kind, w.subject_id))) live.push(w);
    const eligible = minimal ? live.filter((w) => w.reason === 'daily_review') : live;
    if (eligible.length === 0) continue;
    const window = ceo.settings.wakeWindowMinutes * 60_000;
    const pending = await chooseWakeGroup(
      ctx,
      orgId,
      eligible,
      ceo.policy.limits.maxWakesPerHour,
      window,
      now,
    );
    if (!pending) continue;

    const conn = ctx.services.runners.get(reach.workstationId as string);
    if (!conn || !conn.reconciled) continue;
    const agent = await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [ceo.agentId]);
    if (!agent) continue;
    const review = pending.find((w) => w.reason === 'daily_review');
    const purpose = review ? 'review' : 'wake';
    const batchId = randomUUID();
    const shiftId = randomUUID();
    const ok = await withAppendTx(ctx.pool, async (tx) => {
      const taken = await rows(
        tx,
        `UPDATE ceo_wakes SET status='taken', batch_id=$2, taken_at=$3 WHERE id = ANY($1::uuid[]) AND status='pending' RETURNING id`,
        [pending.map((w) => w.id), batchId, now],
      );
      if (taken.length === 0) return false;
      // An operator batch answers the key messages unanswered now; later ones wait for the next batch.
      await snapshotKeyBatch(tx, batchId);
      await exec(
        tx,
        `INSERT INTO ceo_batches (id, org_id, agent_id, shift_id, purpose, local_date, status, attempts, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,'running',$7,$8,$8)`,
        [
          batchId,
          orgId,
          agent.id,
          shiftId,
          purpose,
          review?.local_date ?? null,
          Math.max(0, ...pending.map((w) => Number(w.attempts))),
          now,
        ],
      );
      await ctx.store.append(
        [
          {
            streamId: streamId.ceo(orgId),
            event: {
              type: 'CeoShiftDispatched',
              payload: {
                orgId,
                batchId,
                shiftId,
                agentId: agent.id,
                workstationId: reach.workstationId as string,
                purpose,
                wakeCount: taken.length,
              },
            },
            actor: SYSTEM_ACTOR,
            scope: orgScope(orgId),
          },
        ],
        { tx },
      );
      return true;
    });
    if (!ok) continue;
    let built: ShiftStartPayload | null = null;
    try {
      built = await buildCeoShiftStart(
        ctx,
        ceo,
        agent,
        batchId,
        shiftId,
        pending,
        purpose,
        review?.local_date ?? undefined,
        reach.workstationId as string,
      );
    } catch (err) {
      ctx.log.error({ err }, 'ceo brief failed');
      await releaseBatch(ctx, batchId, `could not build the brief: ${(err as Error).message}`);
      continue;
    }
    if (!built) {
      await releaseBatch(ctx, batchId, 'could not build the brief (the CEO role is missing)');
      continue;
    }
    if (!(await sendShiftStartMessage(ctx, reach.workstationId as string, built, now))) {
      await releaseBatch(ctx, batchId, 'the Guildwise app is not connected');
      continue;
    }
    started++;
  }
  return started;
}

/** Queues the day's review wake once the owner's clock passes the report time. Called from the signal sweep (`ceo/signals.ts`). */
export async function queueCeoReviews(ctx: Ctx, now: Date): Promise<number> {
  const orgs = await rows<{ org_id: string }>(
    ctx.pool,
    `SELECT s.org_id FROM ceo_settings s JOIN organizations o ON o.id = s.org_id AND o.status IN ('trial','active')
       JOIN users u ON u.id = o.owner_user_id AND u.status='active'
      WHERE s.enabled AND NOT s.paused AND s.agent_id IS NOT NULL`,
  );
  let n = 0;
  for (const { org_id: orgId } of orgs) {
    const ceo = await loadCeo(ctx.pool, orgId);
    if (!ceo) continue;
    const prefs = await reportingOf(ctx.pool, orgId);
    const due = floorReportDue(
      now,
      prefs.timezone,
      ceo.settings.reportAt ?? prefs.dailyAt,
      ceo.reportDay,
      prefs.createdAt,
    );
    if (!due.due) continue;
    const exists = await one(
      ctx.pool,
      `SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND reason='daily_review' AND local_date=$2 AND status <> 'dropped'`,
      [orgId, due.localDate],
    );
    if (exists) continue;
    // Old uncorrected decision memories age out once a day: a start context never grows without limit.
    await ageDecisionMemories(ctx, orgId, now).catch(() => 0);
    // A day with nothing to say needs no report (the CEO's own activity counts).
    const digest = await buildFloorDigest(ctx.pool, orgId, now, due.localDate);
    const acts = await one(
      ctx.pool,
      `SELECT 1 FROM ceo_actions WHERE org_id=$1 AND created_at > $2 AND mode IN ('decided','recommended') LIMIT 1`,
      [orgId, new Date(now.getTime() - 86_400_000)],
    );
    if (floorDigestIsEmpty(digest) && !acts) continue;
    await enqueueWake(
      ctx.pool,
      orgId,
      {
        reason: 'daily_review',
        urgency: 'scheduled',
        subjectKind: 'review',
        subjectId: due.localDate,
        localDate: due.localDate,
      },
      now,
    );
    n++;
  }
  return n;
}

export { runnerActor };
