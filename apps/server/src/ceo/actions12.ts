import {
  type ApproveDefinitionParams,
  ApproveDefinitionParamsSchema,
  type ApproveRecipeParams,
  ApproveRecipeParamsSchema,
  type CeoActionName,
  type DefinitionKind,
  type InvolvementKind,
  involvementRoute,
  type ReleaseTestParams,
  ReleaseTestParamsSchema,
  switchBasis,
} from '@aom/shared';
import { definitionOwnerOnly, resolveDefinitionIn } from '../commands/designer.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { closeDeskNotice } from '../delivery/notices.ts';
import { recipeFloorWorld, recipeOwnerOnly } from '../delivery/recipe-floor.ts';
import { approveRecipeCore, loadRecipeRow, rejectRecipeCore } from '../delivery/recipes.ts';
import { listDeployRuns, requestDeployRun } from '../delivery/runs.ts';
import { closeDeskItemIn } from '../desk-port.ts';
import { refuse, truncate } from './actions.ts';
import type { ActionDef, Prepared } from './types.ts';

/**
 * Ada decides three approvals the owner handed to her with the switches "Recipe approval", "Release to test" and "Hiring
 * and new roles" (GW2-07). The owner-only floor is checked on the server three times: when the item is raised
 * (`data.ownerOnly`), when the routing holds it for her, and here, again, against what is true now (and a last time inside
 * the function that does the work). Production, who may release, gates and secrets never reach her.
 */

/** The shared answer of the three `prepare`s: Ada decides when the stored switch says so and nothing keeps it with the owner. */
function routed(
  env: Parameters<NonNullable<ActionDef['prepare']>>[0],
  kind: InvolvementKind,
  deskKind: string,
  subkind: string,
  floor: readonly string[],
  base: Prepared,
  keptKey: 'production_deploy' | 'definition_approval' | null,
): Prepared {
  const stored = env.ceo.storedPolicy ?? env.ceo.policy;
  const route = involvementRoute(stored, deskKind, subkind, {
    data: { ownerOnly: floor.length > 0 },
    addresseeIsOwner: true,
  });
  const ada = route === 'ada';
  return {
    ...base,
    deskMode: ada ? 'decide' : 'recommend',
    ...(ada ? {} : { ownerKeeps: kind }),
    reservedKey: ada ? null : floor.length > 0 ? keptKey : null,
    involvement: { matter: kind, basis: switchBasis(stored, kind) },
  };
}

/** `approve-recipe`: approve or reject the delivery recipe change that waits for the owner, when it is Ada's to decide. */
const approveRecipe: ActionDef<ApproveRecipeParams> = {
  cls: 'delivery.approve_recipe',
  schema: ApproveRecipeParamsSchema,
  auditRefusals: true,
  describe: (p, pr) =>
    `${p.decision === 'approve' ? 'Approve' : 'Reject'} the delivery recipe of ${pr.subjectLabel}`,
  async prepare(env, p) {
    const project = await one(
      env.ctx.pool,
      `SELECT * FROM projects WHERE org_id=$1 AND kind='project' AND key=upper($2)`,
      [env.orgId, p.project],
    );
    if (!project) return refuse(`project ${p.project.toUpperCase()} not found`);
    const base: Prepared = {
      subjectKind: 'project',
      subjectId: project.id as string,
      subjectLabel: truncate(String(project.key), 80),
    };
    const row = await loadRecipeRow(env.ctx.pool, project.id as string);
    if (!row || !row.present || !row.observed_hash)
      return { ...base, refuse: 'this project has no delivery recipe waiting for approval' };
    if (row.observed_hash !== p.hash)
      return {
        ...base,
        refuse: 'the recipe changed since you looked at it: read it again and use its new hash',
      };
    if (row.status === 'approved' && row.approved_hash === p.hash)
      return { ...base, refuse: 'this recipe is already approved' };
    const floor = recipeOwnerOnly(row, await recipeFloorWorld(env.ctx.pool, project.id as string));
    const out = routed(env, 'recipe_approval', 'alert', 'recipe_approval', floor, base, 'production_deploy');
    return { ...out, data: { project, floor } };
  },
  async execute(env, p, pr) {
    const project = pr.data?.project as { id: string };
    // The owner who accepted Ada's recommendation decides as the owner; Ada's own decision is checked against the floor again.
    const by = env.acceptedFrom
      ? { userId: env.owner.id }
      : { userId: env.owner.id, ceoAgentId: env.agentId };
    if (p.decision === 'approve') await approveRecipeCore(env.ctx, project, project.id, p.hash, by);
    else await rejectRecipeCore(env.ctx, project.id, p.hash, by, p.note);
    return {
      message: `${p.decision === 'approve' ? 'Approved' : 'Rejected'} the delivery recipe of ${pr.subjectLabel}.`,
      result: { project: pr.subjectLabel, decision: p.decision },
    };
  },
};

/** `release-test`: release the waiting deploys of a test environment, when the owner handed test releases to Ada. */
const releaseTest: ActionDef<ReleaseTestParams> = {
  cls: 'deploy.release_test',
  schema: ReleaseTestParamsSchema,
  auditRefusals: true,
  describe: (_p, pr) => `Release ${pr.subjectLabel} to its test environment`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND kind='alert' AND subkind='deploy_release'`,
      [p.item, env.orgId],
    );
    if (!item) return refuse(`release notice ${p.item} not found in this organization`);
    const base: Prepared = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(String(item.title), 80),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    const ids = (((item.data ?? {}) as { runIds?: string[] }).runIds ?? []).filter(
      (x) => typeof x === 'string',
    );
    const runs = ids.length
      ? await listDeployRuns(env.ctx.pool, { orgId: env.orgId, ids, status: ['waiting_release'] })
      : [];
    if (runs.length === 0) return { ...base, refuse: 'nothing waits to be released' };
    // Production, or an environment in the live role, is never Ada's (the notice flag is checked again on current facts).
    const production = runs.some((r) => r.target_production === true);
    const floor =
      production || (item.data as { ownerOnly?: unknown } | null)?.ownerOnly !== false ? ['production'] : [];
    const out = routed(env, 'release_test', 'alert', 'deploy_release', floor, base, 'production_deploy');
    return {
      ...out,
      ...(out.deskMode === 'recommend' && production ? { ownerKeeps: 'release_production' } : {}),
      data: { item, runs },
    };
  },
  async execute(env, _p, pr) {
    const runs = pr.data?.runs as Array<{
      id: string;
      project_id: string;
      env: string;
      target_name: string;
      commit: string | null;
    }>;
    const requester = env.acceptedFrom
      ? ({ kind: 'owner', id: env.owner.id, name: env.owner.displayName, provenance: 'session' } as const)
      : ({
          kind: 'ceo',
          id: env.agentId,
          name: env.agentName,
          provenance: env.originKind ?? 'wake',
          untrusted: env.untrusted === true,
          involvement: 'release_test',
          ...(env.turnId ? { turnId: env.turnId } : {}),
          ...(env.batchId ? { wakeBatchId: env.batchId } : {}),
        } as const);
    const outcomes: unknown[] = [];
    for (const run of runs) {
      const r = await requestDeployRun(env.ctx, {
        projectId: run.project_id,
        env: run.env,
        commit: run.commit,
        targets: [run.target_name],
        trigger: 'request',
        requester,
      });
      outcomes.push(...r.runs);
    }
    const first = runs[0];
    if (first) {
      const left = await one(
        env.ctx.pool,
        `SELECT 1 AS x FROM deploy_runs WHERE project_id=$1 AND env=$2 AND status='waiting_release'`,
        [first.project_id, first.env],
      );
      if (!left)
        await closeDeskNotice(env.ctx, `deploy_release:${first.project_id}:${first.env}`, env.owner.id);
    }
    return {
      message: `Released ${pr.subjectLabel}.`,
      result: { runs: outcomes },
    };
  },
};

/** `approve-definition`: approve or reject a new role that waits for the owner, when the owner handed new roles to Ada. */
const approveDefinition: ActionDef<ApproveDefinitionParams> = {
  cls: 'definition.approve',
  schema: ApproveDefinitionParamsSchema,
  auditRefusals: true,
  describe: (p, pr) => `${p.decision === 'approve' ? 'Approve' : 'Reject'} ${pr.subjectLabel}`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND kind='approval' AND subkind='definition'`,
      [p.item, env.orgId],
    );
    if (!item) return refuse(`definition approval ${p.item} not found in this organization`);
    const base: Prepared = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(String(item.title), 80),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    const role = await one(env.ctx.pool, 'SELECT * FROM role_definitions WHERE desk_item_id=$1', [item.id]);
    const wf = role
      ? undefined
      : await one(env.ctx.pool, 'SELECT * FROM workflow_versions WHERE desk_item_id=$1', [item.id]);
    const row = role ?? wf;
    if (!row) return { ...base, refuse: 'the definition of this approval was not found' };
    const kind: DefinitionKind = role ? 'role' : 'workflow';
    const floor = definitionOwnerOnly(kind, row.definition);
    const out = routed(env, 'hiring', 'approval', 'definition', floor, base, 'definition_approval');
    return { ...out, data: { item, floor } };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as { id: string; org_id: string };
    const resolution = p.decision === 'approve' ? 'approved' : 'rejected';
    await withAppendTx(env.ctx.pool, async (tx) => {
      const locked = await one(tx, `SELECT * FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [
        item.id,
      ]);
      if (!locked) return;
      await resolveDefinitionIn(env.ctx, tx, env.owner, locked, resolution, p.note, !env.acceptedFrom);
      await closeDeskItemIn(env.ctx, tx, item.id, { userId: env.owner.id }, resolution, p.note);
    });
    return {
      message: `${p.decision === 'approve' ? 'Approved' : 'Rejected'} ${pr.subjectLabel}.`,
      result: { item: item.id, decision: p.decision },
    };
  },
};

export const ACTIONS12: Partial<Record<CeoActionName, ActionDef>> = {
  'approve-recipe': approveRecipe,
  'release-test': releaseTest,
  'approve-definition': approveDefinition,
};
