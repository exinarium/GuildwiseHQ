import { randomUUID } from 'node:crypto';
import { crewPreset, REUSE_MAX_BUSY_SHARE, streamId } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { type Queryable, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import { assertWithinLimit } from '../orgs/limits.ts';
import { agentScope, hireAgentIn, nextFreeName } from './agents.ts';
import { projectScope, userActor } from './common.ts';

/**
 * Who staffs each role of a new project: people already in the organization first (those who work on every project,
 * then suitable people with time to spare), and new hires only for what is still missing. The plan screen shows it
 * before Start and the setup staffs exactly it.
 */

/** How far back the busy share looks. */
export const BUSY_WINDOW_DAYS = 14;

export interface RoleStaffing {
  roleKey: string;
  count: number;
  reuse: Array<{ agentId: string; name: string; everywhere: boolean; busyShare: number }>;
  /** The names the new people will get. */
  hire: string[];
}

/** Senior for the roles whose steps ask for one (review, design, the BA's spec); junior otherwise. */
export const seniorityFor = (roleKey: string): 'junior' | 'senior' =>
  ['ba', 'architect', 'reviewer', 'planner'].includes(roleKey) ? 'senior' : 'junior';

const BOARD_NAMES: Readonly<Record<string, string[]>> = (() => {
  const out: Record<string, string[]> = {};
  for (const s of crewPreset('full').slots) {
    const names = out[s.roleKey] ?? [];
    names.push(s.name);
    out[s.roleKey] = names;
  }
  return out;
})();

/**
 * The staffing of `roles` for a new project (`projectId` null while it is only a plan). People who work on every project
 * are listed even above the count (they will work on it anyway). A person whose list is empty was benched by a manager
 * and is never reused; a person busy `REUSE_MAX_BUSY_SHARE` or more of the last BUSY_WINDOW_DAYS is not either.
 */
export async function planStaffing(
  db: Queryable,
  orgId: string,
  roles: ReadonlyArray<{ roleKey: string; count: number }>,
  now: Date = new Date(),
  projectId: string | null = null,
): Promise<RoleStaffing[]> {
  const since = new Date(now.getTime() - BUSY_WINDOW_DAYS * 86_400_000);
  const people = await rows<{
    id: string;
    name: string;
    role_key: string;
    everywhere: boolean;
    busy: string;
  }>(
    db,
    `SELECT a.id, a.name, a.role_key, (a.allowed_project_ids IS NULL) AS everywhere,
            (COALESCE((SELECT sum(EXTRACT(EPOCH FROM (LEAST(COALESCE(s.ended_at, $2), $2) - GREATEST(s.started_at, $3))))
                         FROM shifts s WHERE s.agent_id = a.id AND COALESCE(s.ended_at, $2) > $3), 0)
              / ($4::numeric * 86400))::text AS busy
       FROM agents a
      WHERE a.org_id = $1 AND a.status = 'active' AND a.paused_at IS NULL AND NOT a.is_devops AND a.role_key <> 'ceo'
        AND (a.allowed_project_ids IS NULL OR cardinality(a.allowed_project_ids) > 0)
        AND ($5::uuid IS NULL OR a.allowed_project_ids IS NULL OR NOT ($5::uuid = ANY (a.allowed_project_ids)))
      ORDER BY a.hired_at, a.id`,
    [orgId, now, since, BUSY_WINDOW_DAYS, projectId],
  );
  const taken = new Set(
    (await rows<{ n: string }>(db, 'SELECT lower(name) AS n FROM agents WHERE org_id=$1', [orgId])).map(
      (r) => r.n,
    ),
  );
  const out: RoleStaffing[] = [];
  for (const role of roles) {
    const mine = people
      .filter((p) => p.role_key === role.roleKey)
      .map((p) => ({ agentId: p.id, name: p.name, everywhere: p.everywhere, busyShare: Number(p.busy) }));
    const everywhere = mine.filter((p) => p.everywhere);
    const free = mine
      .filter((p) => !p.everywhere && p.busyShare < REUSE_MAX_BUSY_SHARE)
      .sort((a, b) => a.busyShare - b.busyShare);
    const reuse = [...everywhere, ...free.slice(0, Math.max(0, role.count - everywhere.length))];
    const hire: string[] = [];
    const board = [...(BOARD_NAMES[role.roleKey] ?? [])];
    for (let i = reuse.length; i < role.count; i++) {
      const own = board.shift();
      const name = own && !taken.has(own.toLowerCase()) ? own : nextFreeName(taken);
      taken.add(name.toLowerCase());
      hire.push(name);
    }
    out.push({ roleKey: role.roleKey, count: role.count, reuse, hire });
  }
  return out;
}

export interface ProjectStaffed {
  workstationId: string;
  agentIds: string[];
  reusedAgentIds: string[];
  hiredAgentIds: string[];
}

/**
 * Staffs a new project with exactly the owner's counts per role: the people planStaffing reuses are allowed on the
 * project (their list gains it), the rest are hired for it. All or nothing, inside the caller's transaction.
 */
export async function staffProjectIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  org: { id: string },
  req: { projectId: string; workstationId: string; roles: ReadonlyArray<{ roleKey: string; count: number }> },
): Promise<ProjectStaffed> {
  const plan = await planStaffing(tx, org.id, req.roles, ctx.clock.now(), req.projectId);
  const newCount = plan.reduce((n, r) => n + r.hire.length, 0);
  await assertWithinLimit(ctx, tx, org.id, 'agents', newCount);
  const reusedAgentIds: string[] = [];
  const hiredAgentIds: string[] = [];
  for (const role of plan) {
    for (const p of role.reuse) {
      reusedAgentIds.push(p.agentId);
      if (p.everywhere) continue;
      const a = (
        await rows(tx, 'SELECT id, org_id, allowed_project_ids FROM agents WHERE id=$1 FOR UPDATE', [
          p.agentId,
        ])
      )[0];
      if (!a) continue;
      const list = [...new Set([...((a.allowed_project_ids as string[] | null) ?? []), req.projectId])];
      await ctx.store.append(
        [
          {
            streamId: streamId.agent(p.agentId),
            event: {
              type: 'AgentAllowedSet',
              payload: { agentId: p.agentId, projectIds: list, by: user.id },
            },
            actor: userActor(user.id),
            scope: agentScope(a),
          },
        ],
        { tx },
      );
    }
    for (const name of role.hire) {
      const id = randomUUID();
      try {
        await hireAgentIn(
          ctx,
          tx,
          user,
          org,
          {
            name,
            roleKey: role.roleKey,
            seniority: seniorityFor(role.roleKey),
            workstationId: req.workstationId,
            projectId: req.projectId,
            allowedProjectIds: [req.projectId],
            capacity: 1,
          },
          {},
          id,
        );
      } catch (e) {
        if (e instanceof HttpError)
          throw new HttpError(
            e.status,
            e.code,
            `The team was not hired. ${name} (${role.roleKey}): ${e.message}`,
            {
              roleKey: role.roleKey,
              name,
              ...(e.details && typeof e.details === 'object' ? (e.details as object) : {}),
            },
          );
        throw e;
      }
      hiredAgentIds.push(id);
    }
  }
  // What the owner approved: later hires that only complete this crew stay outside the CEO's own hire limits.
  await ctx.store.append(
    [
      {
        streamId: streamId.project(req.projectId),
        event: {
          type: 'ProjectCrewApproved',
          payload: {
            projectId: req.projectId,
            roles: req.roles.map((r) => ({ roleKey: r.roleKey, count: r.count })),
            reusedAgentIds,
            hiredAgentIds,
            by: user.id,
          },
        },
        actor: userActor(user.id),
        scope: projectScope(org.id, req.projectId),
      },
    ],
    { tx },
  );
  return {
    workstationId: req.workstationId,
    agentIds: [...reusedAgentIds, ...hiredAgentIds],
    reusedAgentIds,
    hiredAgentIds,
  };
}
