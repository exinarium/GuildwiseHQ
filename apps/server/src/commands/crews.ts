import { randomUUID } from 'node:crypto';
import { type CrewId, type CrewSlot, crewPreset, type HireCrewRequest } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, HttpError } from '../errors.ts';
import { assertWithinLimit } from '../orgs/limits.ts';
import { hireAgentIn, nextFreeName } from './agents.ts';

/**
 * Hires a whole crew (docs/design/v2 GW2-01-SPEC section 5) in one step. Every check of a single hire runs for each agent
 * of the crew, inside one transaction: when one agent cannot be hired none is, and the caller gets one error that names
 * the agent and the reason. Names, models and the computer come from defaults: the board name when free (else the next free
 * name of the pool), the role's own default model, and the caller's own active computer (connected first).
 */

export interface CrewHired {
  crewId: CrewId;
  workstationId: string;
  agentIds: string[];
}

/** The caller's own active computer (or the organization's simulated one), connected first. */
export async function defaultCrewWorkstation(
  db: Queryable,
  userId: string,
  orgId: string,
): Promise<string | undefined> {
  const w = await one(
    db,
    `SELECT id FROM workstations WHERE status='active' AND (user_id=$1 OR simulation_org_id=$2)
      ORDER BY connected DESC, last_seen_at DESC NULLS LAST, paired_at LIMIT 1`,
    [userId, orgId],
  );
  return w?.id;
}

export const NO_WORKSTATION_MESSAGE = 'Connect this computer first: the crew needs a computer to work on.';

/** The names a crew gets in this organization: the board names when free, else the next free pool names. Retired names count. */
export async function crewNames(db: Queryable, orgId: string, slots: readonly CrewSlot[]): Promise<string[]> {
  const existing = new Set(
    (await rows<{ n: string }>(db, 'SELECT lower(name) AS n FROM agents WHERE org_id=$1', [orgId])).map(
      (r) => r.n,
    ),
  );
  // A fallback never takes the board name of another slot of the crew.
  const taken = new Set([...existing, ...slots.map((s) => s.name.toLowerCase())]);
  const used = new Set<string>();
  return slots.map((s) => {
    const own = s.name.toLowerCase();
    const name = !existing.has(own) && !used.has(own) ? s.name : nextFreeName(taken);
    used.add(name.toLowerCase());
    return name;
  });
}

export function hireCrew(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string },
  req: HireCrewRequest,
): Promise<CrewHired> {
  return withAppendTx(ctx.pool, (tx) => hireCrewIn(ctx, tx, user, org, req));
}

export async function hireCrewIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  org: { id: string },
  req: HireCrewRequest,
): Promise<CrewHired> {
  const preset = crewPreset(req.crewId);
  const workstationId = req.workstationId ?? (await defaultCrewWorkstation(tx, user.id, org.id));
  if (!workstationId) throw conflict('no_workstation', NO_WORKSTATION_MESSAGE);
  await assertWithinLimit(ctx, tx, org.id, 'agents', preset.slots.length);
  const names = await crewNames(tx, org.id, preset.slots);
  const agentIds: string[] = [];
  for (const [i, slot] of preset.slots.entries()) {
    const name = names[i] as string;
    const id = randomUUID();
    try {
      await hireAgentIn(
        ctx,
        tx,
        user,
        org,
        {
          name,
          roleKey: slot.roleKey,
          seniority: slot.seniority,
          workstationId,
          ...(req.projectId ? { projectId: req.projectId, allowedProjectIds: [req.projectId] } : {}),
          capacity: 1,
          ...(req.acknowledgeUnsandboxed ? { acknowledgeUnsandboxed: true } : {}),
        },
        {},
        id,
      );
    } catch (e) {
      if (e instanceof HttpError)
        throw new HttpError(
          e.status,
          e.code,
          `The crew was not hired. ${name} (${slot.title}): ${e.message}`,
          {
            crewId: req.crewId,
            slot: slot.slot,
            roleKey: slot.roleKey,
            name,
            ...(e.details && typeof e.details === 'object' ? (e.details as object) : {}),
          },
        );
      throw e;
    }
    agentIds.push(id);
  }
  return { crewId: req.crewId, workstationId, agentIds };
}
