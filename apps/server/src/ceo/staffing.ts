import { ceoLimitText, crewMinimum, getBuiltinWorkflow } from '@aom/shared';
import { one, rows } from '../db/sql.ts';
import type { ActionEnv } from './types.ts';

const money = (m: number) => `$${(m / 1e6).toFixed(2)}`;

/**
 * The budget guard of D12 (docs/design/ceo-agent-v2.md section 3.4): a hire or a model-up is allowed only while the
 * forecast spend of the month for the project it works on stays under `budgetHeadroom` of the project's budget. The
 * forecast is the month so far spread over the days passed, plus what one more agent (or the dearer model) would add.
 * Projects without a budget do not hold it back. Returns the reason it is blocked, or undefined.
 */
export async function budgetBlock(
  env: ActionEnv,
  projectIds: string[] | null,
  kind: 'hire' | 'model_up',
  agentMonthMicros = 0,
): Promise<string | undefined> {
  const now = env.now;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsed = Math.max(1, (now.getTime() - start.getTime()) / 86_400_000);
  // The optional organization budget holds hires and model-ups back too.
  if (env.ceo.settings.orgBudgetMonthlyMicros > 0) {
    const { orgBudgetState } = await import('./orgbudget.ts');
    const st = await orgBudgetState(env.ctx, env.ceo, now);
    const org = (st.spent / elapsed) * daysInMonth;
    const nAgents = await one<{ n: string }>(
      env.ctx.pool,
      `SELECT count(*)::text AS n FROM agents WHERE org_id=$1 AND status='active' AND NOT is_devops AND role_key <> 'ceo'`,
      [env.orgId],
    );
    const add = kind === 'hire' ? org / Math.max(1, Number(nAgents?.n ?? 1)) : agentMonthMicros * 0.5;
    if (org + add > env.ceo.policy.limits.budgetHeadroom * st.budget)
      return `the organization budget: the forecast ${money(org + add)} for the month would pass ${Math.round(env.ceo.policy.limits.budgetHeadroom * 100)}% of ${money(st.budget)}; ${ceoLimitText('budgetHeadroom', env.ceo.policy.limits.budgetHeadroom)}`;
  }
  const projects = await rows(
    env.ctx.pool,
    `SELECT p.id, p.key, p.budget_micros,
            (SELECT COALESCE(sum(cost_usd_micros),0) FROM shift_costs s WHERE s.project_id = p.id AND s.ended_at >= $3) AS spent
       FROM projects p
      WHERE p.org_id=$1 AND p.status='active' AND p.kind='project' AND p.budget_micros IS NOT NULL
        AND ($2::uuid[] IS NULL OR p.id = ANY($2::uuid[]))`,
    [env.orgId, projectIds, start],
  );
  if (projects.length === 0) return undefined;
  const agents = await one<{ n: string }>(
    env.ctx.pool,
    `SELECT count(*)::text AS n FROM agents WHERE org_id=$1 AND status='active' AND NOT is_devops AND role_key <> 'ceo' AND paused_at IS NULL`,
    [env.orgId],
  );
  const n = Math.max(1, Number(agents?.n ?? 1));
  const limit = env.ceo.policy.limits.budgetHeadroom;
  for (const p of projects) {
    const spent = Number(p.spent);
    const forecast = (spent / elapsed) * daysInMonth;
    const added = kind === 'hire' ? forecast / n : agentMonthMicros * 0.5;
    const budget = Number(p.budget_micros);
    if (forecast + added > limit * budget)
      return `${p.key}: the forecast ${money(forecast + added)} for the month would pass ${Math.round(limit * 100)}% of the ${money(budget)} budget; ${ceoLimitText('budgetHeadroom', limit)}`;
  }
  return undefined;
}

/**
 * The staffing gap of role `roleKey` on project `projectId`: a step of the project's workflow needs the role (its crew
 * minimum) and no active agent of the role may work the project. Built-in workflows only (a custom workflow names its
 * own roles).
 */
export async function staffingGap(env: ActionEnv, roleKey: string, projectId: string): Promise<boolean> {
  const p = await one<{ workflow_key: string | null; approved_crew: ApprovedCrew | null }>(
    env.ctx.pool,
    `SELECT workflow_key, approved_crew FROM projects WHERE id=$1 AND org_id=$2 AND status='active'`,
    [projectId, env.orgId],
  );
  if (!p) return false;
  // The owner's count wins: a role the owner set to 0 on the plan (missing from the approved crew) is not a gap.
  if (approvedCount(p.approved_crew, roleKey) === 0) return false;
  const wf = getBuiltinWorkflow(p.workflow_key ?? 'code');
  if (!wf) return false;
  // With an approved crew, docs are on only when it has a writer; without one the writer counts as needed.
  const docs = (approvedCount(p.approved_crew, 'writer') ?? 1) > 0;
  if (!crewMinimum({ workflow: wf, docs }).some((r) => r.roleKey === roleKey)) return false;
  const have = await one<{ n: string }>(
    env.ctx.pool,
    `SELECT count(*)::text AS n FROM agents WHERE org_id=$1 AND role_key=$2 AND status='active'
        AND (allowed_project_ids IS NULL OR $3::uuid = ANY(allowed_project_ids))`,
    [env.orgId, roleKey, projectId],
  );
  return Number(have?.n ?? 0) === 0;
}

/** `projects.approved_crew`, projected from `ProjectCrewApproved`. */
export interface ApprovedCrew {
  roles: Array<{ roleKey: string; count: number }>;
  reusedAgentIds?: string[];
  hiredAgentIds?: string[];
}

/**
 * The owner's approved count of a role; null when the project has no recorded crew. The setup records only the roles
 * it staffs (count 1 or more), so a role missing from a recorded crew is one the owner set to 0 on the plan.
 */
export function approvedCount(crew: ApprovedCrew | null | undefined, roleKey: string): number | null {
  if (!crew?.roles) return null;
  return crew.roles.find((x) => x.roleKey === roleKey)?.count ?? 0;
}

/**
 * How many people of `roleKey` the project still misses from the crew the owner approved: the approved count minus the
 * active agents of the role who may work it (0 when no crew is recorded or it is complete).
 */
export async function planCrewShortfall(env: ActionEnv, roleKey: string, projectId: string): Promise<number> {
  const p = await one<{ approved_crew: ApprovedCrew | null }>(
    env.ctx.pool,
    `SELECT approved_crew FROM projects WHERE id=$1 AND org_id=$2 AND status='active'`,
    [projectId, env.orgId],
  );
  const want = approvedCount(p?.approved_crew, roleKey);
  if (!want) return 0;
  const have = await one<{ n: string }>(
    env.ctx.pool,
    `SELECT count(*)::text AS n FROM agents WHERE org_id=$1 AND role_key=$2 AND status='active'
        AND (allowed_project_ids IS NULL OR $3::uuid = ANY(allowed_project_ids))`,
    [env.orgId, roleKey, projectId],
  );
  return Math.max(0, want - Number(have?.n ?? 0));
}

/**
 * The hire cites `gap:<role>` and on every project of the hire the role is a staffing gap, or the project still misses a
 * person of the role from the crew the owner approved (a member retired, a setup hire failed).
 */
export async function hireFillsGap(
  env: ActionEnv,
  hire: { roleKey: string; projectIds: readonly string[] },
): Promise<boolean> {
  if (!env.evidence.includes(`gap:${hire.roleKey}`) || hire.projectIds.length === 0) return false;
  for (const pid of hire.projectIds)
    if (!(await staffingGap(env, hire.roleKey, pid)) && (await planCrewShortfall(env, hire.roleKey, pid)) < 1)
      return false;
  return true;
}

/**
 * The hire cites `gap:<role>` and every project of the hire still misses a person of the role from the crew the owner
 * approved on the plan. Only such a hire completes the approved crew, so only it is left out of Ada's daily and total
 * limits; a plain staffing gap (no approved crew recorded, or the crew is complete) is evidence but counts as her hire.
 */
export async function hireCompletesApprovedCrew(
  env: ActionEnv,
  hire: { roleKey: string; projectIds: readonly string[] },
): Promise<boolean> {
  if (!env.evidence.includes(`gap:${hire.roleKey}`) || hire.projectIds.length === 0) return false;
  for (const pid of hire.projectIds) if ((await planCrewShortfall(env, hire.roleKey, pid)) < 1) return false;
  return true;
}

/**
 * A hire must cite a current HR recommendation, an open signal, a tester bottleneck, or a staffing gap (`gap:<role>`:
 * a workflow step needs the role and nobody on the project has it): the server refuses evidence-free hires.
 */
export async function hireEvidenceMissing(
  env: ActionEnv,
  hire?: { roleKey: string; projectIds: readonly string[] },
): Promise<boolean> {
  if (hire && (await hireFillsGap(env, hire))) return false;
  for (const raw of env.evidence) {
    const [kind, id] = raw.split(':');
    if (!id) continue;
    if (kind === 'signal' && /^[0-9a-f-]{36}$/i.test(id)) {
      if (await one(env.ctx.pool, 'SELECT 1 FROM ba_signals WHERE id=$1 AND org_id=$2', [id, env.orgId]))
        return false;
    }
    if (kind === 'hr') {
      const { computeRecommendations } = await import('../hr/recommendations.ts');
      const recs = await computeRecommendations(env.ctx, env.orgId);
      // A recommendation id has colons itself (`add_to_role:<project>:<role>`): everything after `hr:`.
      const recId = raw.slice('hr:'.length);
      if (recs.some((r) => r.id === recId || r.id === id)) return false;
    }
    if (kind === 'desk' && /^[0-9a-f-]{36}$/i.test(id)) {
      if (
        await one(
          env.ctx.pool,
          `SELECT 1 FROM desk_items WHERE id=$1 AND org_id=$2 AND subkind='tester_bottleneck'`,
          [id, env.orgId],
        )
      )
        return false;
    }
  }
  return true;
}
