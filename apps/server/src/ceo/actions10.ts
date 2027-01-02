import {
  type ApproveDevopsParams,
  ApproveDevopsParamsSchema,
  type ApproveStepParams,
  ApproveStepParamsSchema,
  adaDesignEscalationRefusal,
  type CeoActionName,
  DESIGN_GATE_STAGE,
  designGateMustStayWithAda,
  type InvolvementKind,
  involvementOf,
  involvementReservedKey,
  involvementRoute,
  switchBasis,
} from '@aom/shared';
import { orgOwnerId } from '../auth/org-context.ts';
import { type ApprovalDoc, decideStepForCeo, resolveApprover } from '../commands/approval.ts';
import { resolveDevOpsApproval } from '../commands/devops.ts';
import { isHighRisk } from '../commands/review-risk.ts';
import { one, type Row } from '../db/sql.ts';
import { refuse, truncate } from './actions.ts';
import { escalateDesignToOwner } from './design-hold.ts';
import { involvementLevelOf } from './involvement.ts';
import type { ActionDef, Prepared } from './types.ts';

/**
 * `approve-step`: Ada decides a card's approval step for the owner (GW2-07 section 6, switches "design approval" and
 * "sensitive code", and the section 3 merges). Only a step whose approver is the organization Owner: a starter's or a
 * member's step is their own request. Whether it is hers or the owner's follows the involvement route of the step; when it
 * is the owner's the call is recommended instead.
 */
const approveStep: ActionDef<ApproveStepParams> = {
  cls: 'card.approve_step',
  schema: ApproveStepParamsSchema,
  auditRefusals: true,
  describe: (p, pr) =>
    p.decision === 'escalate'
      ? `Escalate the design of ${pr.subjectLabel} to the owner`
      : `${p.decision === 'approve' ? 'Approve' : 'Send back'} ${pr.subjectLabel} at its approval step`,
  async prepare(env, p) {
    const card = await one(env.ctx.pool, `SELECT * FROM cards WHERE org_id=$1 AND (id::text=$2 OR ref=$2)`, [
      env.orgId,
      p.card,
    ]);
    if (!card) return refuse(`card ${p.card} not found in this organization`);
    const base: Prepared = {
      subjectKind: 'card',
      subjectId: card.id as string,
      subjectLabel: String(card.ref ?? card.id),
    };
    const ap = card.approval as ApprovalDoc | null;
    if (!ap || ap.state !== 'open' || ap.stageId !== card.stage)
      return { ...base, refuse: `${card.ref} is not waiting for an approval` };
    if (ap.approverUserId !== (await orgOwnerId(env.ctx.pool, card.org_id)))
      return {
        ...base,
        refuse: "this step is not the owner's to hand over: its approver is someone else, who decides it",
      };
    const design = card.stage === DESIGN_GATE_STAGE;
    const high = isHighRisk(card as Row);
    const route = involvementRoute(env.ceo.storedPolicy ?? env.ceo.policy, 'question', 'approval_step', {
      approvalStage: design ? 'design_gate' : undefined,
      highRisk: high,
    });
    const matter: string = design ? 'design_approval' : high ? 'sensitive_code' : 'section3:owner_approval';
    const stored = env.ceo.storedPolicy ?? env.ceo.policy;
    if (p.decision === 'escalate') {
      // Only a design goes up to the owner this way, and never at hands-off, where Ada decides designs (GW2-07 switch 1).
      if (!design) return { ...base, refuse: 'only a design approval can be escalated to the owner' };
      const refusal = adaDesignEscalationRefusal(involvementOf(stored).level);
      if (refusal) return { ...base, refuse: refusal };
      return {
        ...base,
        deskMode: 'decide',
        reservedKey: null,
        data: { cardRef: card.ref, deskItemId: ap.deskItemId },
      };
    }
    return {
      ...base,
      // 'recommend' when the owner keeps this kind: the engine puts the call on the Desk instead of deciding.
      deskMode: route === 'ada' ? 'decide' : 'recommend',
      ...(route === 'ada' ? {} : { ownerKeeps: matter }),
      reservedKey: null,
      ...(design && designGateMustStayWithAda({ level: involvementOf(stored).level, designGate: true })
        ? { noRecommendation: 'at hands-off you decide designs: approve or send back' }
        : {}),
      data: { cardRef: card.ref },
      involvement: {
        matter,
        basis: design || high ? switchBasis(stored, matter as InvolvementKind) : 'level',
        change: {
          kind: design ? 'design_report' : 'card_diff',
          cardId: card.id as string,
          ...(ap.sha ? { sha: ap.sha } : {}),
        },
      },
    };
  },
  async execute(env, p, prepared) {
    if (p.decision === 'escalate') {
      await escalateDesignToOwner(
        env.ctx,
        prepared.subjectId,
        prepared.data?.deskItemId ?? null,
        p.note,
        env.agentId,
      );
      return {
        message: `Escalated the design of ${prepared.subjectLabel} to the owner.`,
        result: { card: prepared.subjectId, decision: p.decision },
      };
    }
    const stale = await decideStepForCeo(
      env.ctx,
      env.owner,
      prepared.subjectId,
      p.decision === 'approve' ? 'approved' : 'sent_back',
      p.note,
      env.agentId,
    );
    if (stale)
      return {
        message:
          'The code changed after the diff was shown, so nothing was approved: the step is asked again.',
        result: { stale: true },
      };
    return {
      message: `${p.decision === 'approve' ? 'Approved' : 'Sent back'} ${prepared.subjectLabel}.`,
      result: { card: prepared.subjectId, decision: p.decision },
    };
  },
};

/**
 * `approve-devops`: Ada answers a DevOps approval that is neither destructive nor a computer's own safety switch (GW2-07
 * switch "DevOps outside the project"). Those two stay the owner's: the call is refused for a switch item and
 * recommended for a destructive one.
 */
const approveDevops: ActionDef<ApproveDevopsParams> = {
  cls: 'devops.approve',
  schema: ApproveDevopsParamsSchema,
  auditRefusals: true,
  describe: (p, pr) =>
    `${p.decision === 'approve' ? 'Approve' : 'Reject'} the DevOps request ${pr.subjectLabel}`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND kind='approval' AND subkind='devops'`,
      [p.item, env.orgId],
    );
    if (!item) return refuse(`DevOps approval ${p.item} not found in this organization`);
    const base: Prepared = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(String(item.title), 80),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    const data = (item.data ?? {}) as Record<string, unknown>;
    if (data.devopsSwitch || data.blockedBy)
      return { ...base, refuse: "each computer's safety settings stay the owner's" };
    if (item.addressee_user_id && item.addressee_user_id !== (await orgOwnerId(env.ctx.pool, env.orgId)))
      return {
        ...base,
        refuse: "this request runs on another person's computer: that person decides it",
      };
    const stored = env.ceo.storedPolicy ?? env.ceo.policy;
    const facts = { destructive: data.destructive === true };
    const route = involvementRoute(stored, 'approval', 'devops', facts);
    return {
      ...base,
      deskMode: route === 'ada' ? 'decide' : 'recommend',
      ...(route === 'ada' ? {} : { ownerKeeps: 'devops_outside' }),
      reservedKey: involvementReservedKey(stored, 'approval', 'devops', facts),
      data: { item, requestId: data.devopsRequestId },
      involvement: { matter: 'devops_outside', basis: switchBasis(stored, 'devops_outside') },
    };
  },
  async execute(env, p, prepared) {
    const requestId = prepared.data?.requestId as string | undefined;
    if (!requestId) throw new Error('the DevOps approval carries no request');
    await resolveDevOpsApproval(
      env.ctx,
      env.owner,
      requestId,
      p.decision === 'approve' ? 'approved' : 'rejected',
      p.note,
      undefined,
      { level: await involvementLevelOf(env.ctx.pool, env.orgId), kind: 'devops_outside' },
    );
    return {
      message: `${p.decision === 'approve' ? 'Approved' : 'Rejected'} the DevOps request.`,
      result: { item: prepared.subjectId, decision: p.decision },
    };
  },
};

export const ACTIONS10: Partial<Record<CeoActionName, ActionDef>> = {
  'approve-step': approveStep,
  'approve-devops': approveDevops,
};
