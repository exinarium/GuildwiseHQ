import { randomUUID } from 'node:crypto';
import {
  ADA_REPAIR_ACTIONS,
  type CeoActionName,
  DEVOPS_CLOSE_OUTCOMES,
  involvementOf,
  isAdaRepairAction,
  REPAIR_GROUND_WORDS,
  RepairParamsFlagSchema,
  RepairRequestSchema,
  repairGround,
  streamId,
} from '@aom/shared';
import { z } from 'zod';
import { agentActor, orgScope } from '../commands/common.ts';
import { cardThreadNote, isAdaRequest, isFollowedConflictRequest } from '../commands/devops-ada.ts';
import { cancelDevopsRequestIn } from '../commands/devops-cancel.ts';
import { devopsFollowFacts, lastFinishedRepair, runnerConnectedIn } from '../commands/devops-follow.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { cardOf, refuse, truncate } from './actions.ts';
import type { ActionDef, ActionEnv, Prepared } from './types.ts';

const OPEN = new Set(['queued', 'running', 'needs_approval']);

const DevopsCloseP = z.object({
  request: z.uuid(),
  outcome: z.enum(DEVOPS_CLOSE_OUTCOMES),
  note: z.string().trim().min(3).max(1000),
  /** The new request that replaces this one (outcome superseded). */
  by: z.uuid().optional(),
});
type DevopsCloseP = z.infer<typeof DevopsCloseP>;

async function adaRequest(db: Queryable, env: ActionEnv, id: string): Promise<Row | string> {
  const r = await one(db, `SELECT * FROM devops_requests WHERE id=$1 AND org_id=$2`, [id, env.orgId]);
  const name = `request ${id.slice(0, 8)}`;
  if (!r) return `${name} is not a DevOps request of this organization`;
  if (r.requested_by_id !== env.agentId || !(await isAdaRequest(db, r)))
    return `${name} was not filed by you: you close only your own requests`;
  return r;
}

/**
 * The request Ada may close: her own, or at Hands-off a conflict request the server opened for one of her
 * organization's cards ({@link isFollowedConflictRequest}). The level is the owner's stored one.
 */
async function followedRequest(db: Queryable, env: ActionEnv, id: string): Promise<Row | string> {
  const r = await one(db, `SELECT * FROM devops_requests WHERE id=$1 AND org_id=$2`, [id, env.orgId]);
  if (r?.origin === 'conflict') {
    const level = involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).level;
    if (isFollowedConflictRequest(r, level)) return r;
    return `request ${id.slice(0, 8)} is a conflict request the server opened: you close those only at Hands-off`;
  }
  return adaRequest(db, env, id);
}

const cardRow = async (db: Queryable, id: unknown): Promise<Row | undefined> =>
  id ? await one(db, `SELECT * FROM cards WHERE id=$1`, [id]) : undefined;

/**
 * Owner's Card 71: Ada closes a DevOps request she filed, with its outcome on the card. An open request is cancelled
 * first (only `not_needed` or `superseded`); `fixed` needs a done request.
 */
const devopsClose: ActionDef<DevopsCloseP> = {
  cls: 'devops.request',
  schema: DevopsCloseP,
  undoable: false,
  describe: (p, pr) => `Close DevOps request ${pr.subjectLabel}: ${p.outcome}`,
  async prepare(env, p) {
    const r = await followedRequest(env.ctx.pool, env, p.request);
    if (typeof r === 'string') return refuse(r);
    const base: Prepared = { subjectKind: 'devops_request', subjectId: r.id, subjectLabel: r.id.slice(0, 8) };
    if (r.ada_closed_at) return { ...base, refuse: `request ${r.id.slice(0, 8)} is already closed` };
    if (p.outcome === 'superseded' && !p.by)
      return { ...base, refuse: 'outcome superseded names the new request with --by' };
    if (p.by) {
      const next = await adaRequest(env.ctx.pool, env, p.by);
      if (typeof next === 'string') return { ...base, refuse: `--by: ${next}` };
    }
    const open = OPEN.has(String(r.status));
    // not_fixed on an open request: DevOps did not fix it, her own repair on it has a result (Card 71, design 4.5).
    const repaired = !!lastFinishedRepair(r.ada_repairs);
    if (
      open &&
      p.outcome !== 'not_needed' &&
      p.outcome !== 'superseded' &&
      !(p.outcome === 'not_fixed' && repaired)
    )
      return {
        ...base,
        refuse: `request ${r.id.slice(0, 8)} is still ${r.status}: close an open request only as not_needed or superseded (or not_fixed after a repair of yours on it ended)`,
      };
    if (p.outcome === 'fixed' && r.status !== 'done')
      return {
        ...base,
        refuse: `request ${r.id.slice(0, 8)} ended ${r.status}: only a done request is fixed`,
      };
    return { ...base, data: { request: r, open } };
  },
  async execute(env, p, pr) {
    const r = pr.data?.request as Row;
    const card = await cardRow(env.ctx.pool, r.card_id);
    let closed = false;
    await withAppendTx(env.ctx.pool, async (tx) => {
      const locked = await one(tx, `SELECT * FROM devops_requests WHERE id=$1 FOR UPDATE`, [r.id]);
      if (!locked || locked.ada_closed_at) return;
      closed = true;
      if (OPEN.has(String(locked.status)))
        await cancelDevopsRequestIn(env.ctx, tx, locked, { kind: 'system', name: env.agentName }, 'ceo', {
          reason: 'no_longer_needed',
          note: p.note,
        });
      await env.ctx.store.append(
        [
          {
            streamId: streamId.thread(r.id),
            event: {
              type: 'DevOpsRequestClosed',
              payload: {
                requestId: r.id,
                by: { kind: 'agent', id: env.agentId, name: env.agentName },
                outcome: p.outcome,
                note: p.note,
                ...(p.by ? { supersededBy: p.by } : {}),
              },
            },
            actor: agentActor(env.agentId),
            scope: orgScope(env.orgId),
          },
          ...cardThreadNote(
            card,
            `${env.agentName} closed DevOps request ${r.id.slice(0, 8)}: ${p.outcome.replace('_', ' ')}. ${p.note}`,
            { devopsRequestId: r.id, adaClose: p.outcome },
          ),
        ],
        { tx },
      );
    });
    if (!closed)
      return { message: 'This request was already closed.', result: { request: r.id, already_closed: true } };
    env.ctx.services.dispatcher.trigger();
    return {
      message: `Closed DevOps request ${r.id.slice(0, 8)} (${p.outcome}); the outcome is on the card.`,
      result: { request: r.id, outcome: p.outcome },
    };
  },
};

const RepairP = z
  .object({
    /** The DevOps request of Ada's this repair is for (or `card` when no DevOps can take a request at all). */
    request: z.uuid().optional(),
    card: z.string().max(40).optional(),
    action: z.string().min(1).max(60),
    /** `--params '<json>'` arrives as text through the flat flag parsing. */
    params: RepairParamsFlagSchema,
  })
  .refine((p) => p.request || p.card, {
    message: 'name the --request (or the --card when no DevOps can take a request)',
  });
type RepairP = z.infer<typeof RepairP>;

/** The repair target, from the server's card row (never from Ada's params). Undefined: the card has no worktree. */
async function repairCardOf(db: Queryable, card: Row) {
  const project = await one(db, `SELECT key, working_branch FROM projects WHERE id=$1`, [card.project_id]);
  const repo = card.repo_id
    ? await one(db, 'SELECT remote_url_normalized, working_branch FROM project_repos WHERE id=$1', [
        card.repo_id,
      ])
    : undefined;
  if (!card.branch_name || !card.worktree_path || !repo?.remote_url_normalized || !project?.key)
    return undefined;
  const workingBranch = (repo.working_branch ?? project.working_branch) as string | null | undefined;
  return {
    ref: String(card.ref),
    projectKey: String(project.key),
    branch: String(card.branch_name),
    worktreePath: String(card.worktree_path),
    remoteUrlNormalized: String(repo.remote_url_normalized),
    ...(workingBranch ? { workingBranch: String(workingBranch) } : {}),
  };
}

/**
 * Owner's Card 71: Ada runs a Card 70 repair herself, only when the server measures that DevOps is stuck, offline or
 * itself the problem (`repairGround`); otherwise refused and audited. The ground never comes from Ada's words or a card's
 * text. The runner checks its own list and the per-computer permission again.
 */
const repair: ActionDef<RepairP> = {
  cls: 'devops.ada_repair',
  schema: RepairP,
  auditRefusals: true,
  undoable: false,
  describe: (p, pr) => `Run repair ${p.action} on ${pr.subjectLabel}`,
  async prepare(env, p) {
    const db = env.ctx.pool;
    if (!isAdaRepairAction(p.action))
      return refuse(`not a repair Ada may run: ${p.action} (only ${ADA_REPAIR_ACTIONS.join(', ')})`);
    const parsed = RepairRequestSchema.safeParse({ action: p.action, params: p.params });
    if (!parsed.success) return refuse(`the parameters of ${p.action} are not valid`);
    if (p.action === 'undo') {
      const id = String((p.params as { id?: string }).id);
      const own = await one(
        db,
        `SELECT 1 FROM devops_requests WHERE org_id=$1 AND origin='ceo'
            AND ada_repairs @> jsonb_build_array(jsonb_build_object('repairId', $2::text))`,
        [env.orgId, id],
      );
      if (!own) return refuse('undo only a repair you ran yourself, never a DevOps repair');
    }
    const connected = runnerConnectedIn(env.ctx.services.runners);
    let req: Row | undefined;
    let card: Row | undefined;
    let ws: string;
    let ground: { ground: 'stuck' | 'offline' | 'devops_problem'; why: string } | null;
    if (p.request) {
      const conflict = await one(
        db,
        `SELECT 1 FROM devops_requests WHERE id=$1 AND org_id=$2 AND origin='conflict'`,
        [p.request, env.orgId],
      );
      if (conflict)
        return refuse(
          'a repair is not run on a conflict request: the runner moves the branch after DevOps resolves it; close it as not_needed to send the card to Rework',
        );
      const r = await adaRequest(db, env, p.request);
      if (typeof r === 'string') return refuse(r);
      req = r;
      if (!r.card_id)
        return refuse('this request names no card: a repair only touches a card worktree and branch');
      card = await cardRow(db, r.card_id);
      ws = String(r.workstation_id);
      const facts = await devopsFollowFacts(db, r, connected, env.now);
      ground = repairGround(facts, env.now);
      if (!ground) {
        const mins = Math.floor((env.now.getTime() - facts.lastProgressAt.getTime()) / 60_000);
        return {
          subjectKind: 'card',
          subjectId: String(r.card_id),
          subjectLabel: truncate(String(card?.ref ?? r.id), 80),
          refuse: facts.runnerConnected
            ? `DevOps is available and progressing on request ${r.id.slice(0, 8)} (last progress ${mins} min ago): follow it; a repair is for when DevOps is stuck, offline or the problem`
            : 'the workstation is offline: only the owner can bring it back',
        };
      }
    } else {
      card = await cardOf(db, env, String(p.card));
      if (!card) return refuse(`card ${p.card} not found`);
      // No request: only when no DevOps can take one for this card at all.
      const wsRow = await one(
        db,
        `SELECT s.workstation_id FROM shifts s WHERE s.card_id=$1 ORDER BY s.started_at DESC LIMIT 1`,
        [card.id],
      );
      if (!wsRow) return refuse(`card ${card.ref} has not run on a workstation yet`);
      ws = String(wsRow.workstation_id);
      const devops = await one(
        db,
        `SELECT 1 FROM agents a WHERE a.workstation_id=$1 AND a.org_id=$2 AND a.is_devops AND a.status='active'
            AND a.paused_at IS NULL`,
        [ws, env.orgId],
      );
      if (devops)
        return refuse('a DevOps engineer can take this: file the request with `devops --card` and follow it');
      ground = { ground: 'offline', why: 'no DevOps engineer is available on the workstation' };
    }
    const label = truncate(String(card?.ref ?? ''), 80);
    if (!card) return refuse('the card of this request no longer exists');
    if (!connected(ws)) return refuse('the workstation is offline: only the owner can bring it back');
    const target = await repairCardOf(db, card);
    if (!target) return refuse(`card ${card.ref} has no worktree, branch and repository to repair`);
    return {
      subjectKind: 'card',
      subjectId: String(card.id),
      subjectLabel: label,
      reservedKey: null,
      data: { ground, ws, card, target, requestId: req?.id },
    };
  },
  async execute(env, p, pr) {
    const d = pr.data as {
      ground: { ground: 'stuck' | 'offline' | 'devops_problem'; why: string };
      ws: string;
      card: Row;
      target: Record<string, unknown>;
      requestId?: string;
    };
    const repairRef = randomUUID();
    await withAppendTx(env.ctx.pool, async (tx) => {
      await enqueueRunnerCommand(tx, d.ws, 'repair.run', {
        repairRef,
        orgId: env.orgId,
        ...(d.requestId ? { requestId: d.requestId } : {}),
        action: p.action,
        params: p.params,
        card: d.target,
        by: { kind: 'ceo', agentId: env.agentId, name: env.agentName },
        ground: d.ground.ground,
        why: d.ground.why,
      });
      await env.ctx.store.append(
        [
          {
            streamId: d.requestId ? streamId.thread(d.requestId) : streamId.card(String(d.card.id)),
            event: {
              type: 'CeoRepairRequested',
              payload: {
                repairRef,
                ...(d.requestId ? { requestId: d.requestId } : {}),
                cardId: String(d.card.id),
                workstationId: d.ws,
                action: p.action,
                params: p.params,
                ground: d.ground.ground,
                why: d.ground.why,
                by: { kind: 'agent', id: env.agentId, name: env.agentName },
              },
            },
            actor: agentActor(env.agentId),
            scope: orgScope(env.orgId),
          },
          ...cardThreadNote(
            d.card,
            `${env.agentName} ran repair ${p.action} because DevOps ${REPAIR_GROUND_WORDS[d.ground.ground]}: ${d.ground.why}.`,
            { ...(d.requestId ? { devopsRequestId: d.requestId } : {}), repairRef, ground: d.ground.ground },
          ),
        ],
        { tx },
      );
    });
    await env.ctx.services.gateway.deliverPending(d.ws);
    return {
      message: `Repair ${p.action} sent to the workstation (DevOps ${REPAIR_GROUND_WORDS[d.ground.ground]}: ${d.ground.why}). You are woken with its result.`,
      result: { repairRef, ground: d.ground.ground, why: d.ground.why },
    };
  },
};

export const ACTIONS15: Partial<Record<CeoActionName, ActionDef>> = {
  'devops-close': devopsClose,
  repair,
};
