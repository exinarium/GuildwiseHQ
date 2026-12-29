import { randomUUID } from 'node:crypto';
import {
  type AgentChanges,
  type AgentPermissions,
  CEO_EFFECTIVE_PERMISSIONS,
  canHireAgentInOrg,
  canManageAgentInOrg,
  canWidenPermissions,
  ceoModelsOnAgentModel,
  checkPermissions,
  claudeBackendRoleProblem,
  DEFAULT_AVATAR_STYLE,
  DEVOPS_ROLE_KEY,
  DIRECT_RUNTIME,
  directModelId,
  directRuntimeRoleProblem,
  type HireAgentRequest,
  isBusinessRoleKey,
  isCeoRole,
  isOrgManager,
  officeRefusal,
  type PackPersonaRef,
  type PackProvenance,
  RUNTIME_GUARANTEES,
  RUNTIME_LABEL,
  type RuntimeEnvironment,
  randomAvatarSeed,
  runtimeRoleProblem,
  splitBackendModel,
  splitDirectModel,
  streamId,
  type UnsandboxedAck,
  type WriteLimitState,
  writeLimitPlacement,
  writeLimitRefusal,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { projectRole } from '../authz/scope.ts';
import { qualifiedSkillKeys } from '../capabilities/agent-skills.ts';
import { isOthersPrivateRole, loadRole } from '../catalogue/loader.ts';
import { loadCeo } from '../ceo/state.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { assertWithinLimit } from '../orgs/limits.ts';
import { ceoName } from '../push/ceo-name.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { providersOf, type RuntimeReport } from '../sessions/offer.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { orgScope, userActor } from './common.ts';
import { runtimeReopenEvents } from './devops.ts';
import { releaseClaimsOfAgentEvents } from './devops-retire.ts';
import { mcpServerCandidates } from './mcp-servers.ts';
import { serveOnHireIn } from './workstation-serving.ts';

// A name in this pool that is also an ordinary word must be added to ORDINARY_WORD_HANDLES (packages/shared/src/release/changelog-entries.ts).
const NAMES: Record<string, string[]> = {
  default: [
    'Ada',
    'Alan',
    'Grace',
    'Linus',
    'Margaret',
    'Dennis',
    'Barbara',
    'Ken',
    'Radia',
    'Edsger',
    'Hedy',
    'Tim',
    'Donald',
    'Frances',
    'Guido',
    'Bjarne',
    'Katherine',
    'Claude',
    'Vint',
    'Sophie',
    'Niklaus',
    'Annie',
    'Brian',
    'Lynn',
    'Leslie',
    'Shafi',
    'Jean',
    'Mary',
    'Anita',
    'Whitfield',
    'Karen',
    'Yukihiro',
    'Rob',
    'Evelyn',
    'Joan',
    'Seymour',
    'Marissa',
    'Fernando',
    'Betty',
    'Ivan',
  ],
  birds: [
    'Heron',
    'Kestrel',
    'Wren',
    'Osprey',
    'Finch',
    'Plover',
    'Egret',
    'Swift',
    'Lark',
    'Merlin',
    'Tern',
    'Robin',
    'Ibis',
    'Crane',
    'Sparrow',
    'Falcon',
    'Curlew',
    'Magpie',
    'Starling',
    'Nuthatch',
  ],
  trees: [
    'Alder',
    'Birch',
    'Cedar',
    'Elm',
    'Hazel',
    'Juniper',
    'Larch',
    'Maple',
    'Oak',
    'Poplar',
    'Rowan',
    'Spruce',
    'Willow',
    'Yew',
    'Aspen',
    'Beech',
    'Cypress',
    'Hawthorn',
    'Linden',
    'Sycamore',
  ],
  rivers: [
    'Danube',
    'Nile',
    'Orinoco',
    'Volga',
    'Yukon',
    'Tigris',
    'Zambezi',
    'Rhine',
    'Loire',
    'Mekong',
    'Indus',
    'Tagus',
    'Elbe',
    'Seine',
    'Limpopo',
    'Congo',
    'Ganges',
    'Thames',
    'Murray',
    'Niger',
  ],
  planets: [
    'Mercury',
    'Venus',
    'Mars',
    'Jupiter',
    'Saturn',
    'Neptune',
    'Titan',
    'Europa',
    'Callisto',
    'Triton',
    'Io',
    'Ganymede',
    'Rhea',
    'Oberon',
    'Miranda',
    'Ceres',
    'Phobos',
    'Enceladus',
    'Iapetus',
    'Charon',
  ],
};

/** Names not used in the org (retired agents' names count as used, they are never reused). */
export async function suggestNames(
  ctx: Pick<Ctx, 'pool'>,
  orgId: string,
  theme: string | undefined,
  count: number,
): Promise<string[]> {
  const used = new Set(
    (await rows<{ n: string }>(ctx.pool, 'SELECT lower(name) AS n FROM agents WHERE org_id=$1', [orgId])).map(
      (r) => r.n,
    ),
  );
  const pool = NAMES[(theme ?? 'default').toLowerCase()] ?? NAMES.default ?? [];
  const out: string[] = [];
  while (out.length < count) out.push(nextFreeName(used, pool));
  return out;
}

/** The next name of the pool not in `taken` (lower case), else a numbered variant; the pick is added to `taken`. */
export function nextFreeName(taken: Set<string>, pool: string[] = NAMES.default ?? []): string {
  for (const n of pool) {
    if (!taken.has(n.toLowerCase())) {
      taken.add(n.toLowerCase());
      return n;
    }
  }
  for (let i = 2; ; i++) {
    for (const base of pool) {
      const candidate = `${base} ${i}`;
      if (!taken.has(candidate.toLowerCase())) {
        taken.add(candidate.toLowerCase());
        return candidate;
      }
    }
  }
}

/**
 * Throws `runtime_not_for_role` when this role cannot run on this runtime (or on a Claude Code backend model): the one rule hiring,
 * moving an agent, re-homing and the CEO's raise-model action share. A runtime without restrictions (Claude Code, the mock) passes.
 */
export function assertRuntimeFitsRole(
  runtimeId: string,
  role: { roleKey: string; isDevops?: boolean; permissions?: AgentPermissions; model?: string },
  /** What the workstation reported about the runtime (`reportedEnv`), when the caller has it. */
  env: RuntimeEnvironment = {},
): void {
  const g = RUNTIME_GUARANTEES[runtimeId];
  if (g) {
    // the DevOps and CEO branches of the shared rule return before the permission checks: their fixed profile stands in
    const fixed = role.isDevops || role.roleKey === 'devops' || isCeoRole(role);
    const permissions = role.permissions ?? (fixed ? CEO_EFFECTIVE_PERMISSIONS : undefined);
    const problem = permissions ? runtimeRoleProblem(runtimeId, { ...role, permissions }, env) : null;
    if (problem) throw badRequest('runtime_not_for_role', `${g.label} cannot run this agent: ${problem}`);
  }
  if (runtimeId === 'claude-code' && role.model) {
    const problem = claudeBackendRoleProblem(role.model, role);
    if (problem) throw badRequest('runtime_not_for_role', `this model cannot run this agent: ${problem}`);
  }
}

/**
 * GWP-650: what a workstation reported about one of its runtimes, for the shared rule: the version the runner read (a runtime
 * whose DevOps runs only on proven versions, Codex, is refused on any other). A runtime the workstation does not report, or
 * reports without a version, reads as unreadable (null): deny by default.
 */
export function reportedEnv(runtimes: unknown, runtimeId: string): RuntimeEnvironment {
  const report = (
    Array.isArray(runtimes) ? (runtimes as Array<{ id?: unknown; version?: unknown }>) : []
  ).find((r) => r?.id === runtimeId);
  return { runtimeVersion: typeof report?.version === 'string' ? report.version : null };
}

/**
 * The first model of the workstation's model-only runtime, as a `<provider>:<model>` direct-model id, for an office hire.
 * The runner reports its providers with bare model ids; a provider whose last key check failed is the last choice.
 */
export function officeDefaultModel(runtimes: unknown): string | undefined {
  const providers = providersOf(Array.isArray(runtimes) ? (runtimes as RuntimeReport[]) : []);
  const ordered = [...providers.filter((p) => !p.problem), ...providers.filter((p) => p.problem)];
  for (const p of ordered) {
    const first = p.models[0];
    if (first) return directModelId(p.id, first.id);
  }
  return undefined;
}

/**
 * Path-limited edit (the architect, the writer): refuses a runtime whose write limit the computer reported not working, naming
 * the computer, the runtime and the reason. An unknown report (an older runner, not checked yet) passes: the shift start still
 * decides. A role that is not path-limited, or a role without known permissions, is placed as before.
 */
export function assertWriteLimit(
  ws: { name?: string; runtimes?: unknown } | undefined,
  runtimeId: string,
  role: { roleKey: string; isDevops?: boolean; permissions?: AgentPermissions } | undefined,
): void {
  if (!role?.permissions) return;
  const report = (
    Array.isArray(ws?.runtimes)
      ? (ws.runtimes as Array<{ id: string; writeLimit?: WriteLimitState; writeLimitReason?: string }>)
      : []
  ).find((r) => r.id === runtimeId);
  const p = writeLimitPlacement({ ...role, permissions: role.permissions }, runtimeId, report);
  if (p?.kind === 'refused')
    throw conflict(
      'write_limit_not_working',
      writeLimitRefusal(ws?.name ?? 'this computer', RUNTIME_LABEL[runtimeId] ?? runtimeId, p.reason),
    );
}

/**
 * A workstation's runtime may only take an agent when it can run one: `unavailable` is refused with the runner's reason;
 * `unsandboxed` needs the caller's explicit acknowledgement, which is returned for the event (who and when).
 */
export async function sandboxGate(
  ctx: Ctx,
  tx: Queryable,
  userId: string,
  workstationId: string,
  runtimeId: string,
  acknowledged: boolean | undefined,
  /**
   * The agent's role (and model), when known: a CLI harness runtime refuses the roles its sandbox cannot confine
   * (`runtimeRoleProblem`), and a Bedrock, Vertex or gateway model follows the shared backend rule (DevOps runs on a gateway,
   * Bedrock or Vertex AI in the runner's safety box; `claudeBackendRoleProblem`).
   */
  role?: { roleKey: string; isDevops?: boolean; permissions?: AgentPermissions; model?: string },
): Promise<UnsandboxedAck | undefined> {
  const ws = await one(tx, 'SELECT name, runtimes, mode, office_reason FROM workstations WHERE id=$1', [
    workstationId,
  ]);
  const business = !!role && !role.isDevops && isBusinessRoleKey(role.roleKey);
  // Office work only: business agents on the model-only runtime, nothing else (no files, no shell, no code work).
  if (ws?.mode === 'office') {
    if (!business || runtimeId !== DIRECT_RUNTIME) {
      const r = officeRefusal('code_role', ws.office_reason ?? null);
      throw conflict(r.code, `${r.title}. ${r.body} ${r.fix}`);
    }
    if (!role?.model || !splitDirectModel(role.model))
      throw badRequest(
        'model_not_direct',
        'an office agent needs a model of this PC’s AI key (provider:model): add the key on the PC first, or pick one of its models',
      );
    return undefined;
  }
  // Agents work cards and shifts with a shell and edit tools. The direct API models are for session turns, business agents
  // (office work needs neither) and the CEO (its actions are the typed aom tool): the shared rule.
  if (runtimeId === DIRECT_RUNTIME) {
    const problem = directRuntimeRoleProblem({
      roleKey: role?.roleKey ?? '',
      isDevops: role?.isDevops,
      business,
    });
    if (problem) throw badRequest('runtime_not_for_agents', problem);
  }
  if (runtimeId === DIRECT_RUNTIME) return undefined;
  if (role) assertRuntimeFitsRole(runtimeId, role, reportedEnv(ws?.runtimes, runtimeId));
  assertWriteLimit(ws, runtimeId, role);
  const rt = (
    ws?.runtimes as Array<{ id: string; sandbox?: string; sandboxReason?: string }> | undefined
  )?.find((r) => r.id === runtimeId);
  if (rt?.sandbox === 'unavailable')
    throw conflict(
      'sandbox_unavailable',
      `${ws?.name}: the ${runtimeId} runtime cannot run agents: ${rt.sandboxReason ?? 'the OS sandbox is unavailable'}`,
    );
  if (rt?.sandbox !== 'unsandboxed') return undefined;
  if (!acknowledged)
    throw conflict(
      'unsandboxed_ack_required',
      `${ws?.name} runs the ${runtimeId} runtime without a private space: an agent could read files your user can read, including the Guildwise app's token. Run the Guildwise app in WSL2 to give it a private space, or set acknowledgeUnsandboxed to accept the risk.`,
    );
  return { by: userId, at: ctx.clock.now().toISOString() };
}

/**
 * Hires an agent (docs/design/organizations.md section 4.2): the Owner and Admins hire anything in the organization;
 * Members and Guests only onto their own workstation and only for a project they are on. `org` is the request's
 * organization (an org-wide hire); a project-scoped hire belongs to the project's organization.
 */
export interface HireExtra {
  /** R3a, hire from pack: where the agent came from, and permissions narrower than the role's (never wider). */
  provenance?: PackProvenance;
  permissions?: AgentPermissions;
  /** Hired onto a seat as a pack agent: the pack agent it works as. Its name, skills and brief block come from it. */
  packPersona?: PackPersonaRef;
  /** Skills added to the agent's own list after the role's (or the request's), without duplicates. Already qualified. */
  addSkills?: string[];
  /**
   * Registers the role this agent is hired into, inside the hire transaction and after every authorization check, so a
   * refused hire leaves no role behind (describe-an-agent: the drafted role).
   */
  registerRole?: (tx: Tx, orgId: string) => Promise<void>;
  /** Like `registerRole`, but returns the key of the role to hire into (it overrides `req.roleKey`). */
  roleKeyOf?: (tx: Tx, orgId: string) => Promise<string>;
}

export async function hireAgent(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string },
  req: HireAgentRequest,
  extra: HireExtra = {},
): Promise<string> {
  const agentId = randomUUID();
  await withAppendTx(ctx.pool, async (tx) => {
    await hireAgentIn(ctx, tx, user, org, req, extra, agentId);
  });
  return agentId;
}

/**
 * `hireAgent` inside the caller's transaction (all-or-nothing hires of several agents: the whole team of a pack). Every check
 * of a normal hire runs for each agent; the plan limit on agents is the caller's to check once for the total.
 */
export async function hireAgentIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  org: { id: string },
  req: HireAgentRequest,
  extra: HireExtra,
  agentId: string,
): Promise<{ orgId: string; roleKey: string; skills: string[]; name: string }> {
  // Own workstation; or the organization's simulated workstation (a simulation organization's agents run there).
  const ws = await one(
    tx,
    `SELECT id, user_id, simulation_org_id, mode, runtimes FROM workstations WHERE id=$1 AND status='active' AND (user_id=$2 OR simulation_org_id=$3)`,
    [req.workstationId, user.id, org.id],
  );
  if (!ws) throw notFound('computer not found');
  let orgId = org.id;
  let role: Awaited<ReturnType<typeof projectRole>> = null;
  // The agent belongs to the organization of the project it is hired for, or of the first project it is allowed on
  // (a guest hires into the organization that shared the project with them).
  const anchor = req.projectId ?? req.allowedProjectIds?.[0];
  if (anchor) {
    const p = await one(tx, 'SELECT org_id, status FROM projects WHERE id=$1', [anchor]);
    role = await projectRole(tx, user.id, anchor);
    if (!p || !role) throw notFound('project not found');
    if (p.status === 'archived')
      throw conflict('project_archived', 'this project is archived; unarchive it to hire');
    orgId = p.org_id;
  }
  const orgRole = await orgRoleOf(tx, user.id, orgId);
  // Where the agent may work: an explicit list (or null: any project), else the alias project, else any project.
  const allowed: string[] | null =
    req.allowedProjectIds !== undefined ? req.allowedProjectIds : req.projectId ? [req.projectId] : null;
  const allowedList = allowed === null ? null : [...new Set(allowed)];
  if (allowedList) await assertProjectsOfOrg(tx, orgId, allowedList);
  const focus = [...new Set(req.focusProjectIds ?? [])];
  assertFocusInside(focus, allowedList);
  if (focus.length) await assertProjectsOfOrg(tx, orgId, focus);
  if (
    !canHireAgentInOrg({
      orgRole,
      projectScoped: allowedList !== null && allowedList.length > 0,
      projectMember: allowedList !== null && (await memberOfAll(tx, user.id, allowedList)),
    })
  ) {
    throw forbidden('you cannot hire agents here');
  }
  // A workstation the organization does not use yet counts as one more (the DevOps engineer does not count).
  const uses = await one(
    tx,
    `SELECT 1 FROM agents WHERE org_id=$1 AND workstation_id=$2 AND status='active' AND NOT is_builtin LIMIT 1`,
    [orgId, req.workstationId],
  );
  if (!uses) await assertWithinLimit(ctx, tx, orgId, 'workstations');
  if (extra.registerRole) await extra.registerRole(tx, orgId);
  const roleKey = extra.roleKeyOf ? await extra.roleKeyOf(tx, orgId) : req.roleKey;
  const roleDef = await loadRole(tx, orgId, roleKey);
  if (!roleDef) throw badRequest('unknown_role', `role '${roleKey}' does not exist`);
  // a role made from someone's private pack is that person's alone
  if (isOthersPrivateRole(roleDef.definition.source, user.id))
    throw badRequest('unknown_role', `role '${roleKey}' does not exist`);
  if (roleDef.definition.key === DEVOPS_ROLE_KEY)
    throw badRequest('invalid_role', 'DevOps engineers are hired automatically, one per computer');
  if (roleDef.definition.key === 'ceo')
    throw badRequest(
      'invalid_role',
      `${await ceoName(tx, orgId)} is built in: every organization has one CEO, so another cannot be hired`,
    );
  if (!roleDef.definition.seniorityLevels.includes(req.seniority)) {
    throw badRequest(
      'invalid_seniority',
      `${roleDef.definition.name} is available as: ${roleDef.definition.seniorityLevels.join(', ')}`,
    );
  }
  if (await one(tx, 'SELECT 1 FROM agents WHERE org_id=$1 AND lower(name)=lower($2)', [orgId, req.name])) {
    throw conflict(
      'name_taken',
      `the name '${req.name}' is already used in this organization (retired agents keep their names)`,
    );
  }
  // Without an explicit runtime, an agent hired on the simulated workstation (or in a simulation organization) is a mock
  // agent: the simulated runner has no model to call, and real model names there only produce failing shifts.
  const simulated =
    !!ws.simulation_org_id ||
    !!(await one(tx, 'SELECT 1 FROM organizations WHERE id=$1 AND simulation', [orgId]));
  // A business role hired on an office PC with no runtime named runs on the model-only runtime with the PC's own key
  // (no model yet = no key yet: the gate explains it). A code role keeps its default, which the gate refuses there.
  const officeHire = ws.mode === 'office' && req.runtime === undefined && isBusinessRoleKey(roleDef.key);
  const dm =
    req.runtime === undefined && simulated
      ? { ...roleDef.definition.defaultModel, runtime: 'mock' as const, model: 'mock' }
      : officeHire
        ? {
            ...roleDef.definition.defaultModel,
            runtime: DIRECT_RUNTIME,
            model: officeDefaultModel(ws.runtimes) ?? '',
          }
        : roleDef.definition.defaultModel;
  const unsandboxedAck = await sandboxGate(
    ctx,
    tx,
    user.id,
    req.workstationId,
    req.runtime ?? dm.runtime,
    req.acknowledgeUnsandboxed,
    { roleKey: roleDef.key, permissions: roleDef.definition.permissions, model: req.model ?? dm.model },
  );
  // Skills named in the hire (typed by hand) are stored as the registry knows them: a bare pack skill name gets its pack.
  const base = req.skills
    ? await qualifiedSkillKeys(tx, orgId, req.skills, { projectId: anchor ?? null, userId: user.id })
    : roleDef.definition.skills;
  const skills = [...new Set([...base, ...(extra.addSkills ?? [])])];
  // R9 (audit F4): hiring onto your own workstation is your consent that it works for this organization [rv 8].
  await serveOnHireIn(
    ctx,
    tx,
    user.id,
    ws as { id: string; user_id: string; simulation_org_id: string | null },
    orgId,
  );
  await ctx.store.append(
    [
      {
        streamId: streamId.agent(agentId),
        event: {
          type: 'AgentHired',
          payload: {
            agentId,
            orgId,
            ...(req.projectId ? { projectId: req.projectId } : {}),
            allowedProjectIds: allowedList,
            ...(focus.length ? { focusProjectIds: focus } : {}),
            hiredByUserId: user.id,
            workstationId: req.workstationId,
            name: req.name,
            roleKey: roleDef.key,
            roleVersion: roleDef.version,
            seniority: req.seniority,
            runtime: req.runtime ?? dm.runtime,
            model: req.model ?? dm.model,
            effort: req.effort ?? dm.effort,
            skills,
            permissions: extra.permissions ?? roleDef.definition.permissions,
            capacity: req.capacity,
            isDevops: false,
            avatarSeed: randomAvatarSeed(),
            avatarStyle: DEFAULT_AVATAR_STYLE,
            ...(unsandboxedAck ? { unsandboxedAck } : {}),
            ...(extra.provenance ? { provenance: extra.provenance } : {}),
            ...(extra.packPersona ? { packPersona: extra.packPersona } : {}),
          },
        },
        actor: userActor(user.id),
        scope: orgScope(orgId),
      },
    ],
    { tx },
  );
  return { orgId, roleKey: roleDef.key, skills, name: req.name };
}

/**
 * The agent when the user may change it: the Owner and Admins of its organization (any agent), or the manager who
 * hired it. An agent the user cannot see at all is a 404.
 */
export async function manageableAgent(tx: Tx, user: AuthSession['user'], agentId: string): Promise<Row> {
  const a = await one(
    tx,
    `SELECT a.* FROM agents a WHERE a.id=$1 AND (
        a.manager_user_id = $2
        OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = a.org_id AND om.user_id = $2 AND om.status = 'active'
                    AND om.role IN ('owner','admin'))
        OR (NOT a.is_devops AND EXISTS (SELECT 1 FROM project_members pm JOIN projects pp ON pp.id = pm.project_id
              WHERE pp.org_id = a.org_id AND pp.kind = 'project' AND pm.user_id = $2 AND pm.status='active'
                AND (a.allowed_project_ids IS NULL OR pm.project_id = ANY (a.allowed_project_ids)))))`,
    [agentId, user.id],
  );
  if (!a) throw notFound('agent not found');
  const role = await orgRoleOf(tx, user.id, a.org_id);
  if (!canManageAgentInOrg({ userId: user.id, orgRole: role, managerUserId: a.manager_user_id })) {
    throw forbidden('only the organization Owner and Admins or the hiring manager can do this');
  }
  return a;
}

/** Agents belong to the organization: their events are organization events. */
export const agentScope = (a: Row) => orgScope(a.org_id);

export async function patchAgent(
  ctx: Ctx,
  user: AuthSession['user'],
  agentId: string,
  changes: AgentChanges,
  acknowledgeUnsandboxed?: boolean,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (a.status === 'retired') throw conflict('agent_retired', 'agent is retired');
    if (a.is_devops) {
      // The built-in DevOps engineer is free, so it must not become a general-purpose agent (owner decision 15a):
      // only its model, effort and runtime can change. No other skills, permissions, role, seniority or capacity.
      const allowed = new Set(['model', 'effort', 'runtime']);
      const rejected = Object.keys(changes).filter((k) => !allowed.has(k));
      if (rejected.length)
        throw badRequest(
          'devops_fixed',
          `the DevOps engineer cannot be extended: only its model, effort and runtime can change (not ${rejected.join(', ')})`,
        );
    }
    const next: AgentChanges = { ...changes };
    const roleChanged = !!changes.roleKey && changes.roleKey !== a.role_key;
    const role = roleChanged
      ? await loadRole(tx, a.org_id, changes.roleKey as string)
      : await loadRole(tx, a.org_id, a.role_key, a.role_version);
    if (roleChanged) {
      if (!role) throw badRequest('unknown_role', `role '${changes.roleKey}' does not exist`);
      next.roleVersion = role.version;
      // A new role brings its own permissions; the old role's (a builder's commit right) must not carry over.
      if (!changes.permissions) next.permissions = role.definition.permissions;
    }
    if (changes.permissions && role) {
      // Permissions only ever narrow relative to the role definition; widening needs the organization owner and
      // never reaches past the role's hard limits (docs/ARCHITECTURE.md section on agent permissions).
      const check = checkPermissions(role.definition.permissions, changes.permissions);
      if (check.forbidden.length) throw badRequest('permissions_exceed_role', check.forbidden.join('; '));
      if (check.widened.length && !canWidenPermissions({ orgRole: await orgRoleOf(tx, user.id, a.org_id) }))
        throw forbidden(
          `only the organization Owner and Admins can widen permissions (${check.widened.join(', ')})`,
        );
    }
    if (changes.permissions) await assertMcpAdditions(tx, user, a, role, changes.permissions);
    // A model change alone can move the agent onto a backend credential (bedrock:, vertex:, gateway:) that some roles cannot take.
    if (next.model && !(next.runtime && next.runtime !== a.runtime)) {
      const runtime = next.runtime ?? a.runtime;
      // GWP-650: the workstation's report of the runtime (its version), when the agent has a workstation
      const ws = a.workstation_id
        ? await one(tx, 'SELECT runtimes FROM workstations WHERE id=$1', [a.workstation_id])
        : undefined;
      assertRuntimeFitsRole(
        runtime,
        { roleKey: next.roleKey ?? a.role_key, isDevops: a.is_devops === true, model: next.model },
        ws ? reportedEnv(ws.runtimes, runtime) : {},
      );
    }
    const unsandboxedAck =
      next.runtime && next.runtime !== a.runtime && a.workstation_id
        ? await sandboxGate(ctx, tx, user.id, a.workstation_id, next.runtime, acknowledgeUnsandboxed, {
            roleKey: next.roleKey ?? a.role_key,
            isDevops: a.is_devops === true,
            model: next.model ?? a.model,
            ...((next.permissions ?? role?.definition.permissions)
              ? { permissions: (next.permissions ?? role?.definition.permissions) as AgentPermissions }
              : {}),
          })
        : undefined;
    // A new role or new permissions on the same runtime: the agent stays where it is, so the write limit is checked here.
    if (
      (roleChanged || changes.permissions) &&
      !(next.runtime && next.runtime !== a.runtime) &&
      a.workstation_id
    ) {
      const perms = (next.permissions ?? role?.definition.permissions) as AgentPermissions | undefined;
      assertWriteLimit(
        await one(tx, 'SELECT name, runtimes FROM workstations WHERE id=$1', [a.workstation_id]),
        next.runtime ?? a.runtime,
        {
          roleKey: next.roleKey ?? a.role_key,
          isDevops: a.is_devops === true,
          ...(perms ? { permissions: perms } : {}),
        },
      );
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.agent(agentId),
          event: {
            type: 'AgentChanged',
            payload: { agentId, changes: next, ...(unsandboxedAck ? { unsandboxedAck } : {}) },
          },
          actor: userActor(user.id),
          scope: agentScope(a),
        },
        ...(await ceoModelsMove(tx, user.id, a, next)),
        ...(await devopsRuntimeReopen(tx, a, next)),
      ],
      { tx },
    );
  });
}

/** The DevOps engineer moved to another runtime: the requests closed for the old one that it can now do reopen once. */
async function devopsRuntimeReopen(tx: Tx, a: Row, next: AgentChanges): Promise<AppendInput[]> {
  if (!a.is_devops || !next.runtime || next.runtime === a.runtime) return [];
  const ws = a.workstation_id
    ? await one(tx, 'SELECT model_override FROM workstations WHERE id=$1', [a.workstation_id])
    : undefined;
  const eff = effectiveAgentRow({
    runtime: next.runtime,
    model: String(next.model ?? a.model ?? ''),
    ws_model_override: ws?.model_override,
  });
  return runtimeReopenEvents(tx, a.id as string, eff.runtime, eff.model);
}

/**
 * GWP-444: the CEO moved to another runtime, or onto another model family (a backend model): its settings' models follow, in
 * the same transaction, so its wakes, reviews and chats run on the new runtime instead of a model it cannot run.
 */
async function ceoModelsMove(tx: Tx, userId: string, a: Row, next: AgentChanges): Promise<AppendInput[]> {
  if (a.role_key !== 'ceo' || !next.model) return [];
  const runtimeMoved = !!next.runtime && next.runtime !== a.runtime;
  const familyMoved = splitBackendModel(next.model)?.backend !== splitBackendModel(a.model ?? '')?.backend;
  if (!runtimeMoved && !familyMoved) return [];
  const ceo = await loadCeo(tx, a.org_id);
  if (!ceo || ceo.agentId !== a.id) return [];
  return [
    {
      streamId: streamId.ceo(a.org_id),
      event: {
        type: 'CeoSettingsChanged',
        payload: {
          orgId: a.org_id,
          settings: { ...ceo.settings, models: ceoModelsOnAgentModel(ceo.settings.models, next.model) },
          by: userId,
        },
      },
      actor: userActor(userId),
      scope: orgScope(a.org_id),
    },
  ];
}

/**
 * Plugin MCP servers on an agent (`mcp:<server>` in its allowed tools): only the organization Owner may add one, and the
 * name must be a server the Owner's own workstations report. Entries the agent (or its role) already has are not
 * additions; removing is allowed for everyone who may change the agent.
 */
async function assertMcpAdditions(
  tx: Tx,
  user: AuthSession['user'],
  agent: Row,
  role: { definition: { permissions: { allowedTools: string[] } } } | null,
  proposed: { allowedTools: string[] },
): Promise<void> {
  const have = new Set<string>([
    ...((agent.permissions?.allowedTools ?? []) as string[]),
    ...(role?.definition.permissions.allowedTools ?? []),
  ]);
  const added = proposed.allowedTools.filter((t) => t.startsWith('mcp:') && !have.has(t));
  if (added.length === 0) return;
  if ((await orgRoleOf(tx, user.id, agent.org_id)) !== 'owner')
    throw forbidden('only the organization Owner can give an agent external tools (MCP servers)');
  const known = new Set((await mcpServerCandidates(tx, user.id, agent.org_id)).map((c) => c.name));
  const bad = added.map((t) => t.slice(4)).filter((n) => !known.has(n));
  if (bad.length > 0)
    throw badRequest(
      'invalid_mcp_server',
      'an MCP server must be one of the plugin servers reported by one of your own computers',
      { servers: bad },
    );
}

/** 400 unless every project exists in the organization (a deleted or foreign project cannot be allowed). */
async function assertProjectsOfOrg(tx: Tx, orgId: string, projectIds: string[]): Promise<void> {
  if (projectIds.length === 0) return;
  const found = await rows<{ id: string }>(
    tx,
    `SELECT id FROM projects WHERE org_id=$1 AND kind='project' AND id = ANY($2::uuid[]) `,
    [orgId, projectIds],
  );
  if (found.length !== new Set(projectIds).size)
    throw badRequest('invalid_project', 'every project must be one of this organization');
}

/** Is the user an active member of every one of the projects? (An empty list is not.) */
async function memberOfAll(tx: Tx, userId: string, projectIds: string[]): Promise<boolean> {
  if (projectIds.length === 0) return false;
  const r = await one<{ n: string }>(
    tx,
    `SELECT count(DISTINCT project_id)::text AS n FROM project_members
      WHERE user_id=$1 AND status='active' AND project_id = ANY($2::uuid[])`,
    [userId, projectIds],
  );
  return Number(r?.n ?? 0) === new Set(projectIds).size;
}

/** The focus is a preference inside the allow-list: 400 `focus_not_allowed` for a project outside it. */
function assertFocusInside(focus: string[], allowed: string[] | null): void {
  if (allowed === null) return;
  const bad = focus.filter((f) => !allowed.includes(f));
  if (bad.length)
    throw badRequest('focus_not_allowed', 'focus projects must be projects the agent is allowed to work on');
}

/**
 * The manager sets where an agent may work (docs/design/restructure.md section 4): a list of projects, an empty list
 * (the agent works nowhere, "benched") or null for any project of the organization. The Owner and Admins may set
 * anything; a Member or Guest manager only a list of projects they are on. Focus projects outside the new list drop
 * out. The DevOps engineer is not subject to allow-lists (it works DevOps requests and hygiene only).
 */
export async function setAgentAllowedProjects(
  ctx: Ctx,
  user: AuthSession['user'],
  agentId: string,
  projectIds: string[] | null,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (a.status === 'retired') throw conflict('agent_retired', 'agent is retired');
    if (a.is_devops)
      throw badRequest(
        'devops_fixed',
        'the DevOps engineer works DevOps requests only: allow-lists do not apply',
      );
    const list = projectIds === null ? null : [...new Set(projectIds)];
    if (list) await assertProjectsOfOrg(tx, a.org_id, list);
    const orgRole = await orgRoleOf(tx, user.id, a.org_id);
    const manager = isOrgManager({ orgRole });
    if (!manager && (list === null || (list.length > 0 && !(await memberOfAll(tx, user.id, list)))))
      throw forbidden('you can only allow an agent on projects you are on');
    const same = JSON.stringify(a.allowed_project_ids ?? null) === JSON.stringify(list);
    if (same) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.agent(agentId),
          event: { type: 'AgentAllowedSet', payload: { agentId, projectIds: list, by: user.id } },
          actor: userActor(user.id),
          scope: agentScope(a),
        },
      ],
      { tx },
    );
  });
}

/** The manager sets the agent's focus projects: a soft preference, only among projects the agent may work. */
export async function setAgentFocusProjects(
  ctx: Ctx,
  user: AuthSession['user'],
  agentId: string,
  projectIds: string[],
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (a.status === 'retired') throw conflict('agent_retired', 'agent is retired');
    if (a.is_devops)
      throw badRequest('devops_fixed', 'the DevOps engineer works DevOps requests only: it has no focus');
    const list = [...new Set(projectIds)];
    await assertProjectsOfOrg(tx, a.org_id, list);
    assertFocusInside(list, a.allowed_project_ids ?? null);
    if (JSON.stringify(a.focus_project_ids ?? []) === JSON.stringify(list)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.agent(agentId),
          event: { type: 'AgentFocusSet', payload: { agentId, projectIds: list, by: user.id } },
          actor: userActor(user.id),
          scope: agentScope(a),
        },
      ],
      { tx },
    );
  });
}

/** Releases claimed cards (last handoff attached), retires the agent and queues `agent.wipe` on its workstation. */
export async function fireAgent(
  ctx: Ctx,
  user: AuthSession['user'],
  agentId: string,
): Promise<{ releasedCardIds: string[] }> {
  return withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (a.status === 'retired') throw conflict('agent_retired', 'agent is already retired');
    if (a.is_devops)
      throw conflict('devops_cannot_be_fired', 'the DevOps engineer cannot be fired; reset it instead');
    if (a.role_key === 'ceo')
      throw conflict(
        'builtin_agent',
        `${a.name} is your built-in CEO and cannot be fired: pause ${a.name} on ${a.name}'s page`,
      );
    const released = await releaseClaimsOfAgentEvents(
      tx,
      { id: agentId },
      userActor(user.id),
      `${a.name} was let go; the card is back in the queue with the last handoff attached.`,
    );
    const cards = released.cardIds.map((id) => ({ id }));
    const events: AppendInput[] = [...released.events];
    events.push({
      streamId: streamId.agent(agentId),
      event: {
        type: 'AgentRetired',
        payload: { agentId, by: user.id, releasedCardIds: cards.map((c) => c.id) },
      },
      actor: userActor(user.id),
      scope: agentScope(a),
    });
    await ctx.store.append(events, { tx });
    if (a.workstation_id) await enqueueRunnerCommand(tx, a.workstation_id, 'agent.wipe', { agentId });
    return { releasedCardIds: cards.map((c) => c.id as string) };
  });
}

/** DevOps only: wipes the sandbox like a firing does, but the engineer stays (`AgentReset` + `agent.wipe`). */
export async function resetAgent(ctx: Ctx, user: AuthSession['user'], agentId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (!a.is_devops)
      throw conflict('not_devops', 'only the DevOps engineer can be reset; other agents are fired');
    if (a.status !== 'active') throw conflict('agent_inactive', 'agent is not active');
    await ctx.store.append(
      [
        {
          streamId: streamId.agent(agentId),
          event: { type: 'AgentReset', payload: { agentId } },
          actor: userActor(user.id),
          scope: agentScope(a),
        },
      ],
      { tx },
    );
    if (a.workstation_id) await enqueueRunnerCommand(tx, a.workstation_id, 'agent.wipe', { agentId });
  });
}

/** A manager pauses an agent: no new work (a running shift finishes). The CEO and the DevOps engineer are not paused this way. */
export async function setAgentPaused(
  ctx: Ctx,
  user: AuthSession['user'],
  agentId: string,
  paused: boolean,
  reason?: string,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const a = await manageableAgent(tx, user, agentId);
    if (a.status !== 'active') throw conflict('agent_inactive', 'agent is not active');
    if (a.is_devops) throw badRequest('devops_fixed', 'the DevOps engineer cannot be paused');
    if (a.role_key === 'ceo') throw badRequest('ceo_fixed', `pause ${a.name} on ${a.name}'s page`);
    if (paused === !!a.paused_at) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.agent(agentId),
          event: paused
            ? { type: 'AgentPaused', payload: { agentId, by: user.id, reason: reason ?? '', viaCeo: false } }
            : { type: 'AgentResumed', payload: { agentId, by: user.id, viaCeo: false } },
          actor: userActor(user.id),
          scope: agentScope(a),
        },
      ],
      { tx },
    );
  });
  if (!paused) ctx.services.dispatcher.trigger();
}
