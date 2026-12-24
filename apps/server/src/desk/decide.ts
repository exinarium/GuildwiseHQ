import {
  DESK_DEFAULT_NOTE,
  type DecideDeskItemRequest,
  type DeskChoice,
  OWN_JUDGEMENT_ANSWER,
  type ResolveDeskItemRequest,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { approveStep, sendBackStep } from '../commands/approval.ts';
import { overrideProjectBudget } from '../commands/budgets.ts';
import { answerDeskItem, deskItemForPasskey, dismissDeskItem } from '../commands/desk.ts';
import { cancelWaitCmd, continueWaitCmd, extendWaitCmd, resendLinkCmd } from '../commands/journey-waits.ts';
import { reopenPhase } from '../commands/phases.ts';
import { passQa, sendBackQa, skipQa } from '../commands/qa.ts';
import type { Ctx } from '../context.ts';
import type { Row } from '../db/sql.ts';
import { createCiFixCard, runEnvCiNow } from '../delivery/ci-manual.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { decideGate } from '../journeys/gates.ts';
import { phaseDeskBlock } from '../queries/phases.ts';
import { deskDecisionOf } from './choices.ts';

/** How the caller resolves an item: the `/resolve` route's own handler (step-up, passkey proof, audit). */
export type ResolveThroughRoute = (body: ResolveDeskItemRequest) => Promise<void>;

/** Where a choice that cannot be carried out on the Desk is decided instead. */
export interface DecideElsewhere {
  where: 'release_sheet' | 'workstation';
  link: string;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/**
 * Carries out one choice of a Desk item through the existing command its effect names (the same command the Desk
 * button calls). It adds no permission or passkey rule of its own: every check stays in the called command, and a
 * resolve goes through the `/resolve` route's handler. A choice decided on the release sheet or the computer answers
 * 409 `decide_elsewhere` with the way there; it is never resolved silently.
 */
export async function decideDeskChoice(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  req: DecideDeskItemRequest,
  resolve: ResolveThroughRoute,
): Promise<{ choice: DeskChoice }> {
  const { item } = await deskItemForPasskey(ctx, user, id);
  if (item.status !== 'open') throw conflict('already_answered', `this item is already ${item.status}`);
  const decision = deskDecisionOf(item);
  if (!decision) throw badRequest('nothing_to_decide', 'this item asks nothing');
  const choice = decision.choices.find((ch) => ch.id === req.choiceId);
  if (!choice) throw notFound(`'${req.choiceId}' is not one of this item's choices`);
  const note = req.note?.trim() || undefined;
  await carryOut(ctx, user, item, choice, note, resolve, req.gapListKey);
  return { choice };
}

async function carryOut(
  ctx: Ctx,
  user: AuthSession['user'],
  item: Row,
  choice: DeskChoice,
  note: string | undefined,
  resolve: ResolveThroughRoute,
  gapListKey?: string,
): Promise<void> {
  const e = choice.effect;
  const data = (item.data ?? {}) as Record<string, unknown>;
  switch (e.via) {
    case 'answer': {
      const answer = note ?? e.text ?? (e.optionId ? choice.label : OWN_JUDGEMENT_ANSWER);
      await answerDeskItem(ctx, user, item.id, {
        answer,
        ...(e.optionId ? { optionId: e.optionId } : {}),
        ledger: { scope: 'decision' },
      });
      return;
    }
    case 'resolve':
      await resolve({
        resolution: e.resolution,
        ...(note ? { note } : {}),
        ...(e.scope ? { scope: e.scope } : {}),
        ...(e.workstationId ? { workstationId: e.workstationId } : {}),
        ...(gapListKey ? { gapListKey } : {}),
      });
      return;
    case 'dismiss':
      await dismissDeskItem(ctx, user, item.id, note);
      return;
    case 'approval':
      if (!item.card_id) throw badRequest('no_card', 'this approval has no card');
      if (e.action === 'approve') await approveStep(ctx, user, item.card_id, note ? { note } : {});
      else await sendBackStep(ctx, user, item.card_id, { comment: note ?? DESK_DEFAULT_NOTE.sendBack });
      return;
    case 'qa':
      if (!item.card_id) throw badRequest('no_card', 'this QA item has no card');
      if (e.action === 'pass') await passQa(ctx, user, item.card_id, note ? { note } : {});
      else if (e.action === 'skip') await skipQa(ctx, user, item.card_id, note ? { reason: note } : {});
      else await sendBackQa(ctx, user, item.card_id, { comment: note ?? DESK_DEFAULT_NOTE.sendBack });
      return;
    case 'journey_gate':
    case 'journey_wait': {
      const waitId = str(data.waitId);
      if (!waitId) throw badRequest('no_wait', 'this journey item names no wait');
      const role = await orgRoleOf(ctx.pool, user.id, item.org_id);
      if (!role) throw forbidden('not a member of this organization');
      const who = { userId: user.id, orgId: item.org_id as string, role };
      if (e.via === 'journey_gate') await decideGate(ctx, who, waitId, e.decision, note);
      else if (e.action === 'extend') await extendWaitCmd(ctx, who, waitId, { amount: 1, unit: 'days' });
      else if (e.action === 'continue') await continueWaitCmd(ctx, who, waitId);
      else if (e.action === 'cancel') await cancelWaitCmd(ctx, who, waitId);
      else await resendLinkCmd(ctx, who, waitId);
      return;
    }
    case 'phase_reopen': {
      const phase = await phaseDeskBlock(ctx.pool, item);
      if (!phase) throw badRequest('no_phase', 'this item names no phase');
      await reopenPhase(ctx, user, phase.phaseId, note ?? DESK_DEFAULT_NOTE.reopen);
      return;
    }
    case 'ci': {
      const projectId = str(data.projectId) ?? (item.project_id as string | null);
      const env = str(data.env);
      if (!projectId || !env) throw badRequest('no_env', 'this CI item names no environment');
      if (e.action === 'run_ci') await runEnvCiNow(ctx, user, projectId, env);
      else await createCiFixCard(ctx, user, projectId, env, 'one');
      return;
    }
    case 'budget': {
      const projectId = item.project_id as string | null;
      if (!projectId) throw badRequest('no_project', 'this budget item names no project');
      await overrideProjectBudget(ctx, user, projectId);
      return;
    }
    case 'workstation_hold':
    case 'elsewhere':
      throw decideElsewhere(item, e.via === 'elsewhere' ? e.where : 'workstation');
  }
}

/** 409 `decide_elsewhere`: the choice is signed on the release sheet or on the computer, with the way there. */
function decideElsewhere(item: Row, where: DecideElsewhere['where']): Error {
  const link = where === 'release_sheet' ? `/desk?item=${item.id}` : `/desk?item=${item.id}`;
  const err = conflict(
    'decide_elsewhere',
    where === 'release_sheet'
      ? 'This release is signed on the release sheet with your passkey.'
      : 'This request is decided on the workstation, with your passkey.',
  ) as Error & { details?: unknown };
  err.details = { where, link } satisfies DecideElsewhere;
  return err;
}
