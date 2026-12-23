import {
  type ActionClass,
  DESK_SUBKIND,
  ENV_OPTION_DEVOPS,
  effectiveSwitch,
  type InvolvementKind,
  type InvolvementLevel,
  involvementOf,
  involvementReservedKey,
  isHardNever,
  OPERATOR,
  type OperatorKind,
  type OperatorOutcome,
  type OwnerReservedKey,
  operatorGate,
  streamId,
} from '@aom/shared';
import { cardMissing } from '../commands/spec-card.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { ciBlockedKey } from '../delivery/ci-gate.ts';
import { holdFailureFacts } from '../delivery/ci-manual.ts';
import { liveFixCards } from '../delivery/ci-streak.ts';
import { latestMerge } from '../delivery/gate.ts';
import {
  detectTriageNeeds,
  endTriageRun,
  runBacklogTriage,
  type TriageRunInput,
  type TriageRunResult,
} from './backlog-triage.ts';
import { type CallOrigin, makeEnv, ownerPrincipal, runAction } from './engine.ts';
import {
  closeCleared,
  closedWithinCooldown,
  insertRow,
  type NewLogRow,
  openRow,
  touchRow,
  updateRow,
} from './operator-log.ts';
import { type CeoState, ceoActive } from './state.ts';
import { enqueueWake } from './wakes.ts';

/**
 * The operator loop (GWP-420): once per organization every few minutes, inside the existing signal sweep, Ada checks the
 * board for stuck cards, environment problems, red CI, lagging submodule pins and drafts that should run. Mechanical
 * remedies run as Ada through `runAction` (policy, reserved keys, limits, audit and undo all apply); a choice wakes her with
 * the facts. Which of them she may do is decided by `operatorGate` from the owner's involvement level, read fresh every pass.
 * No tokens are spent here. The loop never raises an owner question of its own.
 */

export interface Found {
  key: string;
  kind: OperatorKind;
  projectId?: string | undefined;
  saw: string;
  /** What the report links to. */
  subject: { kind: 'card' | 'desk' | 'project'; id: string; label: string };
  cls: ActionClass;
  needsJudgment?: boolean;
  switchKind?: InvolvementKind | undefined;
  deskKind?: string | undefined;
  deskSubkind?: string | undefined;
  /** The mechanical remedy (when the gate says act). */
  act?: { action: string; params: Record<string, unknown>; reason: string } | undefined;
  /** A backlog triage run (kind `release_backlog`): carried out by `runBacklogTriage`. */
  triage?: TriageRunInput | undefined;
  /** What is told to Ada when a choice is needed. */
  wake?: { cause: string; urgent: boolean; deskItemId?: string | undefined } | undefined;
}

export interface OperatorRun {
  orgs: number;
  acted: number;
  woke: number;
  recorded: number;
}

const ORDER: OperatorKind[] = ['ci_red', 'environment', 'pin_lag', 'stuck', 'draft_ready', 'release_backlog'];

const short = (s: string) => String(s).slice(0, 7);
const hoursText = (ms: number) => `${Math.max(1, Math.round(ms / 3_600_000))} hours`;

async function activeCeoOrgs(db: Ctx['pool']): Promise<string[]> {
  const orgs = await rows<{ org_id: string }>(
    db,
    `SELECT s.org_id FROM ceo_settings s JOIN organizations o ON o.id = s.org_id AND o.status IN ('trial','active')
       JOIN users u ON u.id = o.owner_user_id AND u.status='active'
      WHERE s.enabled AND NOT s.paused AND s.agent_id IS NOT NULL`,
  );
  return orgs.map((o) => o.org_id);
}

/** Once per organization every `intervalMinutes`: two sweeps (or two server processes) cannot both take the pass. */
async function takePass(ctx: Ctx, orgId: string, now: Date): Promise<boolean> {
  const n = await exec(
    ctx.pool,
    `INSERT INTO ceo_flags (org_id, flag, value, at) VALUES ($1,'operator_pass_at','1',$2)
     ON CONFLICT (org_id, flag) DO UPDATE SET at=EXCLUDED.at WHERE ceo_flags.at <= $3`,
    [orgId, now, new Date(now.getTime() - OPERATOR.intervalMinutes * 60_000)],
  );
  return n > 0;
}

export async function operatorStep(ctx: Ctx, now: Date): Promise<OperatorRun> {
  const run: OperatorRun = { orgs: 0, acted: 0, woke: 0, recorded: 0 };
  for (const orgId of await activeCeoOrgs(ctx.pool)) {
    if (!(await takePass(ctx, orgId, now))) continue;
    // Read fresh every pass: a change of level applies on the next pass, with no restart.
    const ceo = await ceoActive(ctx.pool, orgId);
    if (!ceo?.agentId) continue;
    run.orgs++;
    try {
      const r = await operatorPass(ctx, ceo, now);
      run.acted += r.acted;
      run.woke += r.woke;
      run.recorded += r.recorded;
    } catch (err) {
      ctx.log.error({ err, orgId }, 'operator pass failed');
    }
  }
  return run;
}

async function operatorPass(ctx: Ctx, ceo: CeoState, now: Date) {
  const orgId = ceo.orgId;
  const level = involvementOf(ceo.policy).level;
  const found = (await detectOperatorConditions(ctx, ceo, now)).sort(
    (a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind),
  );
  let acted = 0;
  let woke = 0;
  let recorded = 0;
  for (const f of found) {
    const open = await openRow(ctx.pool, orgId, f.key);
    // Idempotent: what was acted on, or handed to Ada, is not done again while the condition lasts.
    if (open && ['acted', 'woke_ada', 'failed'].includes(open.outcome)) {
      await touchRow(ctx.pool, open.id, now);
      continue;
    }
    if (!open && (await closedWithinCooldown(ctx.pool, orgId, f.key, now))) continue;
    const v = operatorGate(gateInput(f, ceo, level));
    if (v.do === 'act' && acted >= OPERATOR.maxActsPerPass) continue;
    if (v.do === 'wake' && woke >= OPERATOR.maxWakesPerPass) continue;
    const row = await carryOut(ctx, ceo, f, v, level, now);
    if (open) await updateRow(ctx.pool, open.id, row, now);
    else await insertRow(ctx.pool, row, now);
    // One triage run is one act, finished or not (it continues on the next pass).
    if (row.outcome === 'acted' || row.outcome === 'in_progress') acted++;
    else if (row.outcome === 'woke_ada') woke++;
    recorded++;
  }
  await closeCleared(
    ctx.pool,
    orgId,
    found.map((f) => f.key),
    now,
  );
  return { acted, woke, recorded };
}

function gateInput(f: Found, ceo: CeoState, level: InvolvementLevel) {
  const stored = ceo.policy;
  const reservedKey: OwnerReservedKey | null = f.deskKind
    ? involvementReservedKey(stored, f.deskKind, f.deskSubkind)
    : null;
  return {
    kind: f.kind,
    level,
    switchOf: (k: InvolvementKind) => effectiveSwitch(stored, k),
    reservedKey,
    reservedDelegated: reservedKey ? ceo.effectivePolicy.delegated.includes(reservedKey) : false,
    hardNever: isHardNever(f.cls),
    classMode: ceo.effectivePolicy.classes[f.cls]?.mode ?? 'decide',
    needsJudgment: f.needsJudgment ?? false,
    switchKind: f.switchKind,
  };
}

// ------------------------------------------------------------------------------------------------ detection

export async function detectOperatorConditions(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const orgId = ceo.orgId;
  const out: Found[] = [];
  const db = ctx.pool;

  // CI red on the working branch: an open CI streak, one fix card per streak.
  for (const s of await rows(
    db,
    `SELECT s.streak_id, s.project_id, s.env, s.opened_at, p.key FROM ci_streaks s JOIN projects p ON p.id = s.project_id
      WHERE s.closed_at IS NULL AND p.org_id=$1 AND p.status='active' AND p.kind='project' ORDER BY s.opened_at`,
    [orgId],
  )) {
    const fixes = await liveFixCards(db, s.streak_id);
    if (fixes.length) {
      // The fix card is filed, but the CI notice was raised again (the next CI reconcile opens a fresh one) and held for
      // Ada: it is answered by the same fix card, so it is acknowledged rather than left to reach the owner's Desk.
      const alert = await one(
        db,
        `SELECT id, title FROM desk_items WHERE org_id=$1 AND status='open' AND subject_key=$2
            AND held_for IS NOT NULL AND triage='pending' LIMIT 1`,
        [orgId, ciBlockedKey(s.project_id, s.env)],
      );
      if (alert) {
        const refs = fixes.map((c) => c.ref).join(', ');
        out.push({
          key: `ci:${s.project_id}:${s.env}:${s.streak_id}:alert:${alert.id}`,
          kind: 'ci_red',
          projectId: s.project_id,
          saw: `the CI alert of ${s.key} was raised again while ${refs || 'its fix card'} is open`,
          subject: { kind: 'desk', id: alert.id, label: String(alert.title).slice(0, 80) },
          cls: 'ci.fix_card',
          deskKind: 'alert',
          deskSubkind: 'ci_blocked',
          act: {
            action: 'resolve-notice',
            params: { item: alert.id, note: `Fix card ${refs || 'already'} filed by Ada` },
            reason: 'The failing CI already has its fix card: the alert needs nothing from you.',
          },
        });
      }
      continue;
    }
    const project = await one(db, 'SELECT * FROM projects WHERE id=$1', [s.project_id]);
    if (!project) continue;
    const facts = await holdFailureFacts(db, project, s.env, null);
    if (!facts.repos.length) continue; // CI is running again: wait for the result
    const what = facts.repos
      .map(
        (r) =>
          `${r.repoName} ${r.shortSha}${r.jobs[0] ? `, job "${r.jobs.find((j) => j.status !== 'passed')?.name ?? r.jobs[0].name}"` : ''}`,
      )
      .join('; ');
    out.push({
      key: `ci:${s.project_id}:${s.env}:${s.streak_id}`,
      kind: 'ci_red',
      projectId: s.project_id,
      saw: `CI on ${facts.envLabel} of ${s.key} has failed (${what})`,
      subject: { kind: 'project', id: s.project_id, label: `${s.key} CI` },
      cls: 'ci.fix_card',
      deskKind: 'alert',
      deskSubkind: 'ci_blocked',
      act: {
        action: 'ci-fix-card',
        params: { project: s.project_id, env: s.env },
        reason: `CI on ${facts.envLabel} has failed (${what}). One fix card per failing streak.`,
      },
    });
  }

  // Submodule pins that lag the latest merge: the open notice of a pin that was not moved.
  for (const n of await rows(
    db,
    `SELECT id, title, project_id, data FROM desk_items WHERE org_id=$1 AND status='open' AND subkind='submodule_pin' ORDER BY created_at`,
    [orgId],
  )) {
    const d = (n.data ?? {}) as { projectId?: string; repoId?: string; sourceRepoId?: string };
    if (!d.projectId || !d.repoId || !d.sourceRepoId) continue;
    const merge = await latestMerge(db, d.projectId, d.sourceRepoId);
    if (!merge) continue;
    const pending = await one(
      db,
      `SELECT 1 FROM runner_commands WHERE type='repo.bump_submodule' AND status IN ('pending','sent')
         AND payload->>'projectId'=$1 AND payload->>'repoId'=$2 AND payload->>'sourceRepoId'=$3 LIMIT 1`,
      [d.projectId, d.repoId, d.sourceRepoId],
    ).catch(() => undefined);
    if (pending) continue;
    out.push({
      key: `pin:${d.projectId}:${d.repoId}:${d.sourceRepoId}:${merge.commit}`,
      kind: 'pin_lag',
      projectId: d.projectId,
      saw: `a submodule pin lags the latest merge (${short(merge.commit)}): ${n.title}`,
      subject: { kind: 'desk', id: n.id, label: String(n.title).slice(0, 80) },
      cls: 'delivery.pin_bump',
      deskKind: 'alert',
      deskSubkind: 'submodule_pin',
      act: {
        action: 'pin-bump',
        params: { item: n.id },
        reason: `The pin lags the latest merge (${short(merge.commit)}): asking the workstation to move it.`,
      },
    });
  }

  // Environment problems an agent reported: to DevOps, directly, as Ada's own request (card C).
  for (const e of await rows(
    db,
    `SELECT id, title, project_id, subject_key FROM desk_items WHERE org_id=$1 AND status='open' AND subkind='environment_problem' ORDER BY created_at`,
    [orgId],
  )) {
    out.push({
      key: `env:${e.subject_key ?? e.id}`,
      kind: 'environment',
      projectId: e.project_id ?? undefined,
      saw: `an environment problem was reported: ${e.title}`,
      subject: { kind: 'desk', id: e.id, label: String(e.title).slice(0, 80) },
      cls: 'desk.answer_question',
      switchKind: 'environment_problem',
      deskKind: 'question',
      deskSubkind: 'environment_problem',
      act: {
        action: 'answer',
        params: { item: e.id, option: ENV_OPTION_DEVOPS },
        reason: 'An agent reported an environment problem: DevOps fixes it.',
      },
    });
  }

  // Stuck cards: a claim with no activity is put back; the rest needs a choice, so Ada is woken with the cause.
  for (const c of await rows(
    db,
    `SELECT c.id, c.ref, c.title, c.claim_id, c.project_id FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.org_id=$1 AND c.status='claimed' AND c.claim_id IS NOT NULL AND c.claimed_at < $2 AND p.status='active'
        AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.card_id = c.id AND (s.status IN ('starting','running') OR s.started_at > $2 OR s.ended_at > $2))`,
    [orgId, new Date(now.getTime() - OPERATOR.claimIdleHours * 3_600_000)],
  ))
    out.push({
      key: `stuck:${c.id}:idle:${c.claim_id}`,
      kind: 'stuck',
      projectId: c.project_id,
      saw: `${c.ref} had been claimed for over ${OPERATOR.claimIdleHours} hours with no activity`,
      subject: { kind: 'card', id: c.id, label: c.ref },
      cls: 'card.release',
      act: {
        action: 'release',
        params: { card: c.ref, note: 'claimed with no activity: put back in the queue' },
        reason: `The card had no activity for ${OPERATOR.claimIdleHours} hours: back in the queue.`,
      },
    });
  for (const s of await rows(
    db,
    `SELECT id, kind, fingerprint, urgency, subject FROM ba_signals WHERE org_id=$1 AND status <> 'resolved' AND kind IN ('blocked','loop','unclaimed')`,
    [orgId],
  )) {
    const sub = (s.subject ?? {}) as { cardId?: string; cardRef?: string; title?: string };
    if (!sub.cardId) continue;
    out.push({
      key: `stuck:${s.kind}:${s.fingerprint}`,
      kind: 'stuck',
      saw: sub.title ?? `${sub.cardRef ?? 'a card'} is stuck (${s.kind})`,
      subject: { kind: 'card', id: sub.cardId, label: sub.cardRef ?? 'card' },
      cls: 'card.reassign',
      needsJudgment: true,
      wake: { cause: s.kind, urgent: s.kind === 'blocked' || s.urgency === 'urgent' },
    });
  }
  for (const i of await rows(
    db,
    `SELECT id, title, data FROM desk_items WHERE org_id=$1 AND status='open' AND subkind=$2 AND created_at < $3`,
    [orgId, DESK_SUBKIND.stopLoss, new Date(now.getTime() - OPERATOR.stopLossWaitMinutes * 60_000)],
  )) {
    const cardId = ((i.data ?? {}) as { cardId?: string }).cardId;
    out.push({
      key: `stuck:stop_loss:${i.id}`,
      kind: 'stuck',
      saw: `the budget of a card ran out: ${i.title}`,
      subject: cardId
        ? { kind: 'card', id: cardId, label: String(i.title).slice(0, 60) }
        : { kind: 'desk', id: i.id, label: String(i.title).slice(0, 60) },
      cls: 'desk.answer_question',
      needsJudgment: true,
      switchKind: 'budget_extension',
      deskKind: 'question',
      deskSubkind: DESK_SUBKIND.stopLoss,
      wake: { cause: 'stop_loss', urgent: true, deskItemId: i.id },
    });
  }

  // Drafts that should run: complete, and nobody is still writing them.
  for (const d of await rows(
    db,
    `SELECT c.* FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.org_id=$1 AND c.status='draft' AND p.status='active' AND c.updated_at < $2 ORDER BY c.created_at LIMIT 40`,
    [orgId, new Date(now.getTime() - OPERATOR.draftQuietMinutes * 60_000)],
  )) {
    if (await draftHeld(ctx, d)) continue;
    if ((await cardMissing(db, d)).length) continue;
    out.push({
      key: `draft:${d.id}`,
      kind: 'draft_ready',
      projectId: d.project_id,
      saw: `the draft ${d.ref} is complete and nobody holds it`,
      subject: { kind: 'card', id: d.id, label: d.ref },
      cls: 'card.specify',
      act: {
        action: 'specify',
        params: { card: d.ref },
        reason: 'The draft has every required field and nobody is holding it: specified so it is built.',
      },
    });
  }

  // The backlog after a release (or a backlog nobody triaged): every run still open keeps its key, so its row stays open.
  for (const t of await detectTriageNeeds(db, orgId, now))
    out.push({
      key: `backlog:${t.runKey}`,
      kind: 'release_backlog',
      projectId: t.projectId,
      saw:
        t.trigger === 'release'
          ? `${t.releaseLabel ?? `${t.projectKey} release`} went out and ${t.openItems} backlog items are open`
          : `${t.openItems} open backlog items of ${t.projectKey} have no verdict yet`,
      subject: { kind: 'project', id: t.projectId, label: `${t.projectKey} backlog` },
      cls: 'backlog.manage',
      triage: t,
    });
  return out;
}

/** A draft is held when it waits for a dependency, a person made it, a Desk item is open on it, or its project is paused. */
export async function draftHeld(ctx: Ctx, card: Row): Promise<boolean> {
  const db = ctx.pool;
  if (
    await one(
      db,
      `SELECT 1 FROM card_dependencies d JOIN cards x ON x.id = d.depends_on_card_id
        WHERE d.card_id=$1 AND x.status NOT IN ('done','cancelled') LIMIT 1`,
      [card.id],
    )
  )
    return true;
  const made = await one(
    db,
    `SELECT actor_kind FROM events WHERE stream_id=$1 AND type='CardCreated' ORDER BY seq LIMIT 1`,
    [streamId.card(card.id)],
  );
  if (made?.actor_kind === 'user') return true;
  if (
    await one(
      db,
      `SELECT 1 FROM desk_items WHERE status='open' AND $1::uuid = ANY(affected_card_ids) LIMIT 1`,
      [card.id],
    )
  )
    return true;
  const paused = await one(db, `SELECT 1 FROM projects WHERE id=$1 AND paused_at IS NOT NULL`, [
    card.project_id,
  ]).catch(() => undefined);
  return !!paused;
}

// ------------------------------------------------------------------------------------------------ carrying out

async function carryOut(
  ctx: Ctx,
  ceo: CeoState,
  f: Found,
  v: ReturnType<typeof operatorGate>,
  level: InvolvementLevel,
  now: Date,
): Promise<NewLogRow> {
  const base = {
    orgId: ceo.orgId,
    projectId: f.projectId,
    key: f.key,
    kind: f.kind,
    saw: f.saw,
    subjectKind: f.subject.kind,
    subjectId: f.subject.id,
    linkLabel: f.subject.label,
    level,
  };
  if (v.do === 'desk')
    return { ...base, verdict: 'desk', outcome: 'left_for_owner', did: 'Left it for you.', why: v.why };
  if (v.do === 'report')
    return { ...base, verdict: 'report', outcome: 'reported', did: 'No action taken.', why: v.why };
  if (v.do === 'wake') {
    const w = f.wake ?? { cause: f.kind, urgent: false };
    await enqueueWake(
      ctx.pool,
      ceo.orgId,
      {
        reason: 'operator_stuck',
        urgency: w.urgent ? 'urgent' : 'normal',
        subjectKind: f.subject.kind === 'project' ? 'project' : f.subject.kind,
        subjectId: f.subject.id,
        subjectLabel: f.subject.label,
        detail: { cause: w.cause, saw: f.saw, ...(w.deskItemId ? { deskItemId: w.deskItemId } : {}) },
        dedupe: { key: `operator:${f.key}`, state: w.cause },
      },
      now,
    );
    return {
      ...base,
      verdict: 'wake',
      outcome: 'woke_ada',
      did: `Asked Ada to decide (${w.cause}).`,
      why: v.reason,
    };
  }
  if (f.triage) {
    let t: TriageRunResult;
    try {
      t = await runBacklogTriage(ctx, ceo, f.triage, now);
    } catch (err) {
      // A triage run that stops on an error ends as failed, whatever started it: the rest of this pass goes on and the
      // run is not tried again (a sweep also frees the organization's sweep slot for a later pass).
      const sweep = f.triage.trigger === 'sweep';
      ctx.log.error(
        { err, orgId: ceo.orgId, runKey: f.triage.runKey, trigger: f.triage.trigger },
        sweep ? 'backlog sweep failed' : 'backlog triage failed',
      );
      await endTriageRun(ctx.pool, f.triage, level, 'failed', now);
      return {
        ...base,
        verdict: 'act',
        outcome: 'failed',
        did: sweep
          ? 'Started a backlog sweep; it stopped on an error'
          : f.triage.trigger === 'release'
            ? 'Started the backlog triage after a release; it stopped on an error'
            : 'Started a backlog triage; it stopped on an error',
        why: (err as Error).message?.slice(0, 300),
      };
    }
    return {
      ...base,
      verdict: 'act',
      outcome: t.complete ? 'acted' : 'in_progress',
      did: t.did,
    };
  }
  if (!f.act) return { ...base, verdict: 'report', outcome: 'reported', did: 'No action taken.' };
  const r = await actAsAda(ctx, ceo, { ...f.act, key: `operator:${f.key}` });
  if (r.status === 'duplicate') {
    // The same action was already taken (or recommended) under this key: the row keeps what it was.
    const kept = await openRow(ctx.pool, ceo.orgId, f.key);
    if (kept && kept.outcome !== 'acted')
      return { ...base, verdict: kept.verdict, outcome: kept.outcome, did: r.message, why: f.act.reason };
  }
  if (r.status === 'executed' || r.status === 'duplicate') {
    const card = (r.result?.cards as Array<{ id?: string; ref: string }> | undefined)?.[0];
    // The environment problem links to the DevOps request Ada's answer filed, not to the question it answered.
    const request =
      f.kind === 'environment' && f.subject.kind === 'desk'
        ? await devopsRequestOf(ctx, ceo.orgId, f.subject.id)
        : undefined;
    return {
      ...base,
      verdict: 'act',
      outcome: 'acted',
      did: request ? `Sent it to DevOps (request ${String(request.id).slice(0, 8)}).` : r.message,
      why: f.act.reason,
      actionId: r.actionId,
      ...(card?.ref
        ? { subjectKind: 'card', linkLabel: card.ref, ...(card.id ? { subjectId: card.id } : {}) }
        : {}),
      ...(request
        ? {
            subjectKind: 'devops',
            subjectId: request.id,
            linkLabel: `DevOps request ${String(request.id).slice(0, 8)}`,
          }
        : {}),
    };
  }
  if (r.status === 'recommended')
    return {
      ...base,
      verdict: 'act',
      outcome: 'left_for_owner',
      did: 'Recommended it to you.',
      why: r.message,
      actionId: r.actionId,
    };
  return { ...base, verdict: 'act', outcome: 'failed', did: `${f.act.action} was refused.`, why: r.message };
}

/** The DevOps request an answer to an environment question filed (the request keeps the question in its context). */
async function devopsRequestOf(ctx: Ctx, orgId: string, deskItemId: string) {
  return one<{ id: string }>(
    ctx.pool,
    `SELECT id FROM devops_requests WHERE org_id=$1 AND context->>'deskItemId'=$2 ORDER BY created_at DESC LIMIT 1`,
    [orgId, deskItemId],
  ).catch(() => undefined);
}

/** Ada's own action through `runAction` (policy, reserved keys, limits, audit and undo all apply). */
export async function actAsAda(
  ctx: Ctx,
  ceo: CeoState,
  act: { action: string; params: Record<string, unknown>; reason: string; key: string },
) {
  const agent = await one<{ id: string; name: string }>(ctx.pool, 'SELECT id, name FROM agents WHERE id=$1', [
    ceo.agentId,
  ]);
  if (!agent)
    return {
      status: 'refused' as const,
      message: 'there is no CEO agent',
      result: undefined,
      actionId: undefined,
    };
  const owner = await ownerPrincipal(ctx, ceo.orgId);
  // The condition comes from the server's own records, not from text an agent wrote.
  const origin: CallOrigin = { kind: 'wake', scopeId: `operator:${ceo.orgId}`, untrusted: false };
  const env = makeEnv(ctx, ceo, agent, owner, origin);
  const r = await runAction(
    env,
    {
      op: 'act',
      action: act.action as never,
      params: act.params,
      reason: act.reason,
      confidence: 0.9,
      evidence: [],
      key: act.key,
      dryRun: false,
    },
    origin,
  );
  return r as {
    status: string;
    message: string;
    result?: Record<string, unknown> | undefined;
    actionId?: string | undefined;
  };
}

export type { OperatorOutcome };
