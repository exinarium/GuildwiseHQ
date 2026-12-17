import {
  AI_PLAN_SCOPE_PROVIDER,
  type AiPlanCapacityRow,
  type AiPlanId,
  aiPlanRow,
  aiPlanTableOf,
  type EventMeta,
  type SetAiPlanChoiceRequest,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, notFound } from '../errors.ts';
import { userActor, userScope } from './common.ts';

/**
 * How many agents each AI plan runs at once. The rows and their defaults ship in `AI_PLANS`; the operator's overrides
 * live in one platform setting. Only plan ids and numbers: never a sign-in, token or key.
 */
export const AI_PLAN_CAPACITY_KEY = 'ai_plan_capacity';

async function overridesOf(db: Queryable, lock = false): Promise<Record<string, number>> {
  const r = await one<{ value: unknown }>(
    db,
    `SELECT value FROM platform_settings WHERE key=$1${lock ? ' FOR UPDATE' : ''}`,
    [AI_PLAN_CAPACITY_KEY],
  );
  const v = r?.value;
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {};
}

/** The table: shipped rows with the operator's overrides. */
export async function aiPlanTable(ctx: Ctx, db: Queryable = ctx.pool): Promise<AiPlanCapacityRow[]> {
  return aiPlanTableOf(await overridesOf(db));
}

/**
 * The super admin sets one plan's number (null or the default: back to the default). Appends one
 * `PlatformAiPlanCapacityChanged` when the number changes; a repeat writes nothing.
 */
export async function setAiPlanCapacity(
  ctx: Ctx,
  by: { id: string },
  planId: AiPlanId,
  agentsAtOnce: number | null,
  meta?: EventMeta,
): Promise<AiPlanCapacityRow[]> {
  await withAppendTx(ctx.pool, async (tx) => {
    const overrides = await overridesOf(tx, true);
    const before = aiPlanTableOf(overrides).find((r) => r.id === planId)!.agentsAtOnce;
    const row = aiPlanRow(planId);
    const after = agentsAtOnce ?? row.defaultAgentsAtOnce;
    const next: Record<string, number> = {};
    // Keep only valid overrides of known rows.
    for (const r of aiPlanTableOf(overrides))
      if (r.overridden && r.id !== planId) next[r.id] = r.agentsAtOnce;
    if (after !== row.defaultAgentsAtOnce) next[planId] = after;
    await exec(
      tx,
      `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [AI_PLAN_CAPACITY_KEY, JSON.stringify(next), by.id, ctx.clock.now()],
    );
    if (before === after) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.platformSettings(),
          event: {
            type: 'PlatformAiPlanCapacityChanged' as const,
            payload: { planId, before, after, by: by.id, ...(meta ? { meta } : {}) },
          },
          actor: { kind: 'user' as const, id: by.id },
          scope: { orgId: null, projectId: null, audience: 'admin' as const },
        },
      ],
      { tx },
    );
  });
  return aiPlanTable(ctx);
}

/**
 * The owner of a computer chooses the plan of one of its accounts (when the computer cannot read it). The plan must be
 * one of the scope's provider rows: 400 `plan_not_for_provider` otherwise.
 */
export async function setAiPlanChoice(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  req: SetAiPlanChoiceRequest,
): Promise<void> {
  if (req.planId !== null && aiPlanRow(req.planId).provider !== AI_PLAN_SCOPE_PROVIDER[req.scope])
    throw badRequest('plan_not_for_provider', 'this plan is not one of this AI company’s plans');
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one<{ ai_plan_choices: Record<string, string> | null }>(
      tx,
      `SELECT ai_plan_choices FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`,
      [workstationId, user.id],
    );
    if (!ws) throw notFound('workstation not found');
    const k = `${req.scope}|${req.account}`;
    const cur = ws.ai_plan_choices && Object.hasOwn(ws.ai_plan_choices, k) ? ws.ai_plan_choices[k] : null;
    if ((cur ?? null) === req.planId) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: {
            type: 'WorkstationAiPlanChosen' as const,
            payload: {
              workstationId,
              scope: req.scope,
              account: req.account,
              planId: req.planId,
              changedBy: user.id,
            },
          },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
}
