import type { CeoActionName } from '@aom/shared';
import { z } from 'zod';
import { one, type Queryable } from '../db/sql.ts';
import { environmentRoles } from '../delivery/environments.ts';
import { envProductionCheck, requestDeployRun } from '../delivery/runs.ts';
import { HttpError } from '../errors.ts';
import { refuse, truncate } from './actions.ts';
import type { ActionDef } from './types.ts';

/**
 * `aom ceo act deploy --project KEY --env NAME [--commit SHA] [--target NAME]` (docs/design/ceo-front-door.md 9.6 and 14.2).
 * The model's only deploy action: a local call that asks Guildwise. It carries no credential and runs no deploy command; the
 * server checks the approved recipe and the gate, and the RECIPE decides who releases. The CEO releases only when the
 * recipe names it; otherwise the release waits in the queue for the Owner or an Admin. An Owner who accepted a
 * recommendation to deploy is the releaser himself.
 */
const DeployP = z.object({
  project: z.string().min(2).max(10),
  env: z.string().min(1).max(40),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  target: z.string().max(80).optional(),
});

/**
 * Whether a deploy reaches production or a live environment. Fails closed: an environment or target the recipe does not
 * know, or a lookup that fails, counts as production.
 */
export async function deploysToProduction(
  db: Queryable,
  projectId: string,
  envName: string,
  target: string | undefined,
): Promise<boolean> {
  try {
    const check = await envProductionCheck(db, projectId, envName);
    if (check.known !== true || check.production) return true;
    const role = (await environmentRoles(db, projectId)).find((e) => e.name === envName);
    if (!role || role.role === 'live' || role.production) return true;
    if (target) {
      const t = await one(
        db,
        'SELECT production FROM deploy_targets WHERE project_id=$1 AND lower(name)=lower($2) LIMIT 1',
        [projectId, target],
      );
      if (!t || t.production) return true;
    }
    return false;
  } catch {
    return true;
  }
}

const deploy: ActionDef<z.infer<typeof DeployP>> = {
  cls: 'deploy.run',
  schema: DeployP,
  describe: (p) => `Deploy ${p.project.toUpperCase()} ${p.env}${p.target ? ` to ${p.target}` : ''}`,
  async prepare(env, p) {
    const project = await one(
      env.ctx.pool,
      'SELECT id, key, delivery_mode FROM projects WHERE org_id=$1 AND key=upper($2)',
      [env.orgId, p.project],
    );
    if (!project) return refuse(`project ${p.project.toUpperCase()} not found`);
    return {
      subjectKind: 'project',
      subjectId: project.id as string,
      subjectLabel: truncate(`${project.key} ${p.env}`, 120),
      // The recipe, approved by the Owner's button, is the delegation: no separate owner-reserved key applies.
      data: { project },
      // A production or live release is always the owner's for a woken CEO (the owner-only floor in the engine).
      production: await deploysToProduction(env.ctx.pool, project.id as string, p.env, p.target),
    };
  },
  async execute(env, p, pr) {
    const project = pr.data?.project as { id: string };
    const requester = env.acceptedFrom
      ? ({ kind: 'owner', id: env.owner.id, name: env.owner.displayName, provenance: 'session' } as const)
      : ({
          kind: 'ceo',
          id: env.agentId,
          name: env.agentName,
          provenance: env.originKind ?? 'wake',
          untrusted: env.untrusted === true,
          ...(env.turnId ? { turnId: env.turnId } : {}),
          ...(env.batchId ? { wakeBatchId: env.batchId } : {}),
        } as const);
    let r: Awaited<ReturnType<typeof requestDeployRun>>;
    try {
      r = await requestDeployRun(env.ctx, {
        projectId: project.id,
        env: p.env,
        commit: p.commit,
        targets: p.target ? [p.target] : undefined,
        trigger: 'request',
        requester,
      });
    } catch (err) {
      // an owner who accepted this action named a commit that is not in the repository: a refusal, not a crash
      if (err instanceof HttpError && err.status < 500)
        return { message: `Refused (${err.code}): ${err.message}`, result: { refused: true } };
      throw err;
    }
    const refused = r.runs.every((x) => x.status === 'refused');
    return {
      message: r.message,
      result: { runs: r.runs, ...(refused ? { refused: true } : {}) },
    };
  },
};

export const ACTIONS4: Partial<Record<CeoActionName, ActionDef>> = { deploy };
