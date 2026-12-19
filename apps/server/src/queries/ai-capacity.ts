import {
  type AiCapacityResponse,
  aiCapacityOf,
  aiPlanNumbers,
  type CapacityAccountInput,
  capacityInputsOf,
} from '@aom/shared';
import { aiPlanTable } from '../commands/ai-plans.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';

/**
 * How many agents the organization's AI plans run at once, from the plan facts its computers report and the operator's
 * table. Only the viewer's own accounts are listed; every computer serving the organization counts. No model is called
 * and no sign-in is read: the report holds plan facts only.
 */
export async function aiCapacityForOrg(ctx: Ctx, userId: string, orgId: string): Promise<AiCapacityResponse> {
  const stations = await rows<{
    id: string;
    name: string;
    user_id: string;
    runtimes: unknown;
    ai_plan_choices: Record<string, string> | null;
  }>(
    ctx.pool,
    `SELECT ws.id, ws.name, ws.user_id, ws.runtimes, ws.ai_plan_choices
       FROM workstations ws
      WHERE ws.status='active' AND ${wsServesOrgSql('ws', '$1::uuid')}
      ORDER BY ws.paired_at, ws.id`,
    [orgId],
  );
  const accounts: CapacityAccountInput[] = [];
  const choices: Record<string, string> = {};
  for (const ws of stations) {
    const runtimes = Array.isArray(ws.runtimes)
      ? (ws.runtimes as Parameters<typeof capacityInputsOf>[1])
      : [];
    accounts.push(...capacityInputsOf({ id: ws.id, name: ws.name, mine: ws.user_id === userId }, runtimes));
    for (const [k, v] of Object.entries(ws.ai_plan_choices ?? {})) choices[`${ws.id}|${k}`] = v;
  }
  return aiCapacityOf({ accounts, table: aiPlanNumbers(await aiPlanTable(ctx)), choices });
}
