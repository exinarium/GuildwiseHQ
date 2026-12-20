import {
  DeployRunParamsSchema,
  DeployStatusParamsSchema,
  DeployTrialParamsSchema,
  RecipeSaveParamsSchema,
} from '@aom/shared';
import { runAction } from '../ceo/engine.ts';
import { ceoCallContext } from '../ceo/gateway.ts';
import { workstationMaintenanceOn } from '../commands/runner-telemetry.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { gateAction } from '../governance/gates.ts';
import { ciGuardReason } from './ci-checks.ts';
import { applyProbeResult } from './probes.ts';
import { loadRecipeRow, NO_PROJECT_VAULT, observeRecipe, projectVault } from './recipes.ts';
import { requestDeployRun } from './runs.ts';

type Reply = [boolean, unknown?, string?];

/** The project a call is about: its key, else the only project of the organization. */
async function projectOf(ctx: Ctx, orgId: string, key: string | undefined): Promise<Row | string> {
  if (key) {
    const p = await one(
      ctx.pool,
      `SELECT * FROM projects WHERE org_id=$1 AND key=upper($2) AND kind='project'`,
      [orgId, key],
    );
    return p ?? `project ${key.toUpperCase()} not found`;
  }
  const all = await rows(
    ctx.pool,
    `SELECT * FROM projects WHERE org_id=$1 AND kind='project' AND status='active' LIMIT 2`,
    [orgId],
  );
  return all.length === 1 ? (all[0] as Row) : 'name the project with --project KEY';
}

const bad = (e: { error: { issues: Array<{ path: PropertyKey[]; message: string }> } }): Reply => [
  false,
  undefined,
  `invalid request: ${e.error.issues.map((i) => `${i.path.join('.') || 'request'} ${i.message}`).join('; ')}`,
];

/**
 * `aom deploy run|trial|status` and `aom recipe save` (docs/design/ceo-front-door.md 9.5, 9.6 and 10). The model's only
 * deploy action is to ASK: the CEO goes through its verb (policy, audit, who releases); DevOps may request an automatic
 * environment and, in a recipe conversation the Owner started, trial a recipe and save it into the vault.
 */
export async function deployRpc(
  ctx: Ctx,
  shift: Row,
  method: string,
  params: Record<string, unknown>,
): Promise<Reply> {
  const agent = await one(ctx.pool, 'SELECT id, name, org_id, role_key, is_devops FROM agents WHERE id=$1', [
    shift.agent_id,
  ]);
  if (!agent) return [false, undefined, 'unknown agent'];
  const orgId = agent.org_id as string;
  const isCeo = agent.role_key === 'ceo' && (shift.kind === 'ceo' || shift.kind === 'chat');
  const isDevops = shift.kind === 'devops' && !!agent.is_devops;
  if (!isCeo && !isDevops) return [false, undefined, `${method} is for the CEO and the DevOps engineer`];

  if (method === 'deploy.status') {
    const p = DeployStatusParamsSchema.safeParse(params);
    if (!p.success) return bad(p);
    const project = await projectOf(ctx, orgId, p.data.project);
    if (typeof project === 'string') return [false, undefined, project];
    const recipe = await loadRecipeRow(ctx.pool, project.id);
    const runs = await rows(
      ctx.pool,
      `SELECT id, env, target_name, status, trial, dry_run, commit, hash, summary, refusal, refusal_detail, missing, health, smoke, waiting_for, created_at
         FROM deploy_runs WHERE project_id=$1 AND ($2::uuid IS NULL OR id=$2) AND ($3::text IS NULL OR env=$3)
        ORDER BY created_at DESC, id DESC LIMIT 10`,
      [project.id, p.data.run ?? null, p.data.env ?? null],
    );
    return [
      true,
      {
        project: project.key,
        mode: project.delivery_mode,
        recipe: recipe
          ? {
              status: recipe.status,
              hash: recipe.observed_hash,
              approvedHash: recipe.approved_hash,
              commit: recipe.observed_commit,
              lint: recipe.lint,
            }
          : null,
        runs,
      },
    ];
  }

  if (method === 'deploy.run') {
    const p = DeployRunParamsSchema.safeParse(params);
    if (!p.success) return bad(p);
    const project = await projectOf(ctx, orgId, p.data.project);
    if (typeof project === 'string') return [false, undefined, project];
    if (isCeo) {
      // Through the CEO's verb: the policy, the audit row, and (from an owner turn) the inline confirmation all apply.
      const call = await ceoCallContext(ctx, shift, { writes: true });
      if (typeof call === 'string') return [false, undefined, call];
      const r = await runAction(
        call.env,
        {
          op: 'act',
          action: 'deploy',
          params: {
            project: project.key,
            env: p.data.env,
            ...(p.data.commit ? { commit: p.data.commit } : {}),
            ...(p.data.target ? { target: p.data.target } : {}),
          },
          reason: p.data.reason ?? `deploy ${project.key} ${p.data.env}`,
          confidence: 0.9,
          evidence: [],
          dryRun: false,
        },
        call.origin,
      );
      return [true, r];
    }
    // S-B1: a DevOps engineer set to ask before it deploys waits for an approval of this project and environment
    const gate = await gateAction(ctx, {
      agent: (await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [agent.id])) as Row,
      actionClass: 'deploy',
      fingerprint: `deploy:${project.id}:${p.data.env}:${p.data.commit ?? ''}:${p.data.target ?? ''}`,
      summary: `deploy ${project.key} to ${p.data.env}${p.data.commit ? ` (${String(p.data.commit).slice(0, 10)})` : ''}`,
      projectId: project.id,
    });
    if (!gate.ok) return [false, undefined, gate.message];
    const r = await requestDeployRun(ctx, {
      projectId: project.id,
      env: p.data.env,
      commit: p.data.commit,
      targets: p.data.target ? [p.data.target] : undefined,
      trigger: 'request',
      requester: { kind: 'devops', id: agent.id, name: agent.name, provenance: 'session' },
    });
    return [true, r];
  }

  // What a scan's probe saw becomes a stored fact, like the wizard's own probe (so the review shows it too).
  if (method === 'deploy.probe.record') {
    const req = await one(
      ctx.pool,
      `SELECT id, context FROM devops_requests WHERE shift_id=$1 AND status IN ('running','needs_approval')`,
      [shift.id],
    );
    const c = (req?.context ?? {}) as { requestKind?: string; projectKey?: string; projectId?: string };
    if (
      !isDevops ||
      (c.requestKind !== 'run_scan' && c.requestKind !== 'deploy_scan') ||
      !shift.workstation_id
    )
      return [true, { recorded: false }];
    const project = await projectOf(ctx, orgId, c.projectKey);
    if (typeof project === 'string') return [true, { recorded: false }];
    const scope = String(params.scope ?? '');
    if (scope !== 'local' && scope !== 'ssh_hosts' && scope !== 'ssh_target')
      return [true, { recorded: false }];
    const host = typeof params.host === 'string' ? params.host : null;
    const target =
      scope === 'ssh_target' && host
        ? await one(
            ctx.pool,
            `SELECT id FROM deploy_targets WHERE project_id=$1 AND host=$2 AND removed_at IS NULL LIMIT 1`,
            [project.id, host],
          )
        : undefined;
    const r = params.result as { ok?: boolean; error?: string } | undefined;
    await applyProbeResult(
      ctx,
      shift.workstation_id as string,
      { projectId: project.id, scope, ...(host ? { host } : {}), ...(target ? { targetId: target.id } : {}) },
      true,
      r,
      r && r.ok === false ? r.error : undefined,
    );
    return [true, { recorded: true }];
  }

  // Trials and saving a recipe: DevOps, inside a recipe request the CEO filed from the Owner's own turn.
  if (!isDevops)
    return [
      false,
      undefined,
      `${method} is DevOps work: ask DevOps through \`aom ceo devops --kind recipe\``,
    ];
  const req = await one(
    ctx.pool,
    `SELECT id, context FROM devops_requests WHERE shift_id=$1 AND status IN ('running','needs_approval')`,
    [shift.id],
  );
  const c = (req?.context ?? {}) as { requestKind?: string; ownerTurn?: boolean; projectKey?: string };
  // The maintenance permission (GW2-07): a recipe save outside a recipe request, only when the runner says this
  // computer has it on and the computer's own reported state agrees. Trials never.
  const viaMaintenance =
    method === 'recipe.save' &&
    params.maintenance === true &&
    !!shift.workstation_id &&
    (await workstationMaintenanceOn(ctx.pool, shift.workstation_id as string, orgId));
  if (!viaMaintenance && (c.requestKind !== 'recipe' || c.ownerTurn !== true))
    return [
      false,
      undefined,
      'trials and recipe saves belong to a recipe request the CEO filed from a conversation with the Owner',
    ];

  if (method === 'deploy.trial') {
    const p = DeployTrialParamsSchema.safeParse(params);
    if (!p.success) return bad(p);
    const project = await projectOf(ctx, orgId, p.data.project ?? c.projectKey);
    if (typeof project === 'string') return [false, undefined, project];
    if (c.projectKey && project.key !== c.projectKey)
      return [false, undefined, `this request is for ${c.projectKey}`];
    const r = await requestDeployRun(ctx, {
      projectId: project.id,
      env: p.data.env,
      commit: p.data.commit,
      targets: p.data.target ? [p.data.target] : undefined,
      trigger: 'request',
      trial: true,
      requester: { kind: 'devops', id: agent.id, name: agent.name, provenance: 'owner' },
    });
    return [true, r];
  }

  if (method === 'recipe.save') {
    const p = RecipeSaveParamsSchema.safeParse(params);
    if (!p.success) return bad(p);
    const project = await projectOf(ctx, orgId, p.data.project);
    if (typeof project === 'string') return [false, undefined, project];
    if (c.projectKey && project.key !== c.projectKey)
      return [false, undefined, `this request is for ${c.projectKey}`];
    const vault = await projectVault(ctx.pool, project.id);
    if (!vault) return [false, undefined, NO_PROJECT_VAULT];
    if (p.data.phase === 'begin') {
      // An older runner replaces the whole delivery/ folder and would delete the CI checks in delivery/ci/.
      const ciOutdated = shift.workstation_id
        ? await ciGuardReason(ctx.pool, project.id, shift.workstation_id)
        : null;
      if (ciOutdated) return [false, undefined, ciOutdated];
      return [
        true,
        {
          projectId: project.id,
          vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
        },
      ];
    }
    const r = await observeRecipe(ctx, project.id, p.data.inspected, shift.workstation_id ?? null);
    const row = await loadRecipeRow(ctx.pool, project.id);
    return [
      true,
      {
        recorded: r.recorded,
        status: row?.status ?? null,
        hash: row?.observed_hash ?? null,
        lint: row?.lint ?? [],
      },
    ];
  }
  return [false, undefined, `${method} is not available`];
}
