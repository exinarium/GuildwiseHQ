import { type CeoActionName, type Recipe, streamId } from '@aom/shared';
import { z } from 'zod';
import { agentActor, userActor } from '../commands/common.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { ciBlockedKey } from '../delivery/ci-gate.ts';
import { createCiFixCardIn } from '../delivery/ci-manual.ts';
import { envRepo } from '../delivery/runs.ts';
import { requestSubmodulePin } from '../delivery/submodule-pin.ts';
import { ceoName } from '../push/ceo-name.ts';
import { appendLocked, ceoBy, itemScope, refuse, truncate } from './actions.ts';
import type { ActionDef } from './types.ts';

/**
 * The operator loop's own actions (GWP-420): the two section 3 remedies the CEO had no action for. Both are decided by the
 * policy classes `ci.fix_card` and `delivery.pin_bump`, which the involvement overlay sets to `decide` below Hands-on.
 */

const CiFixP = z.object({ project: z.string().min(1).max(60), env: z.string().min(1).max(60) });

/** `ci-fix-card`: the one fix card of a failing CI streak. A second call returns the same card (one card per streak). */
const ciFixCard: ActionDef<z.infer<typeof CiFixP>> = {
  cls: 'ci.fix_card',
  schema: CiFixP,
  describe: (p, pr) => `File the fix card for the failing CI of ${pr.subjectLabel} (${p.env})`,
  async prepare(env, p) {
    const project = await one(
      env.ctx.pool,
      `SELECT * FROM projects WHERE org_id=$1 AND kind='project' AND (id::text=$2 OR key=$2)`,
      [env.orgId, p.project],
    );
    if (!project) return refuse(`project ${p.project} not found in this organization`);
    const base = {
      subjectKind: 'project',
      subjectId: project.id as string,
      subjectLabel: String(project.key),
    };
    if (project.status !== 'active') return { ...base, refuse: `${project.key} is archived` };
    const streak = await one(
      env.ctx.pool,
      `SELECT streak_id FROM ci_streaks WHERE project_id=$1 AND env=$2 AND closed_at IS NULL`,
      [project.id, p.env],
    );
    if (!streak) return { ...base, refuse: `CI is not failing for ${p.env}: there is nothing to fix` };
    // The streak id is not part of the key: each red run opens a new streak, the situation is the project's environment.
    return {
      ...base,
      situation: `ci_red:${project.id}:${p.env}`,
      data: { project, streakId: streak.streak_id },
    };
  },
  async execute(env, p, pr) {
    const project = pr.data?.project;
    const res = await withAppendTx(env.ctx.pool, (tx) =>
      createCiFixCardIn(env.ctx, tx, env.owner, project, p.env, 'one', { actor: agentActor(env.agentId) }),
    );
    const refs = res.cards.map((c) => c.ref).join(', ');
    // The "CI is blocked" alert the owner's level held for Ada is answered by the fix card: it must not reach the Desk later.
    const alert = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE org_id=$1 AND status='open' AND subject_key=$2 AND held_for IS NOT NULL AND triage='pending'`,
      [env.orgId, ciBlockedKey(project.id as string, p.env)],
    );
    if (alert)
      await appendLocked(
        env,
        [
          {
            streamId: streamId.desk(alert.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: alert.id,
                resolution: 'acknowledged',
                note: `Fix card ${refs} filed by ${await ceoName(env.ctx.pool, env.orgId)}`,
                by: ceoBy(env),
              },
            },
            actor: userActor(env.owner.id),
            scope: itemScope(alert),
          },
        ],
        alert.id,
      );
    return {
      message: res.created ? `Filed ${refs} for the failing CI of ${p.env}.` : `${refs} already exists.`,
      result: { created: res.created, cards: res.cards, streakId: pr.data?.streakId },
    };
  },
};

const PinP = z.object({ item: z.uuid() });

/** `pin-bump`: asks for a deploy repository's submodule pin to move to the latest merge of the repository it pins. */
const pinBump: ActionDef<z.infer<typeof PinP>> = {
  cls: 'delivery.pin_bump',
  schema: PinP,
  describe: (_p, pr) => `Move the submodule pin: ${pr.subjectLabel}`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND subkind='submodule_pin'`,
      [p.item, env.orgId],
    );
    if (!item) return refuse('that submodule pin notice does not exist');
    const base = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(String(item.title), 120),
    };
    if (item.status !== 'open') return { ...base, refuse: `this notice is already ${item.status}` };
    const d = (item.data ?? {}) as { projectId?: string; repoId?: string; sourceRepoId?: string };
    if (!d.projectId || !d.repoId || !d.sourceRepoId)
      return { ...base, refuse: 'the notice does not say which pin to move' };
    const rec = await one(env.ctx.pool, `SELECT approved_parsed FROM delivery_recipes WHERE project_id=$1`, [
      d.projectId,
    ]);
    const recipe = (rec?.approved_parsed ?? null) as Recipe | null;
    const deployRepo = await one(
      env.ctx.pool,
      `SELECT name FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL`,
      [d.repoId, d.projectId],
    );
    if (!recipe || !deployRepo) return { ...base, refuse: 'the deploy repository is gone or has no recipe' };
    // An environment that names no repository deploys the first repository by name (as the deploy itself resolves it).
    const defaultRepo = await envRepo(env.ctx.pool, d.projectId, null);
    const envs = recipe.environments
      .filter(
        (e) =>
          e.triggers.includes('after_merge') &&
          (e.repo ? e.repo.toLowerCase() === deployRepo.name.toLowerCase() : defaultRepo?.id === d.repoId),
      )
      .map((e) => e.name);
    if (!envs.length)
      return { ...base, refuse: 'no environment of the recipe deploys this repository after a merge' };
    // A new notice for the same pin is a new desk item: the situation is the pin itself.
    return {
      ...base,
      situation: `pin:${d.projectId}:${d.repoId}:${d.sourceRepoId}`,
      data: { item, d, envs },
    };
  },
  async execute(env, _p, pr) {
    const { item, d, envs } = pr.data as {
      item: { id: string };
      d: { projectId: string; repoId: string; sourceRepoId: string };
      envs: string[];
    };
    const repo = await one(env.ctx.pool, `SELECT name FROM project_repos WHERE id=$1 AND project_id=$2`, [
      d.repoId,
      d.projectId,
    ]);
    const deployRepo = await envRepo(env.ctx.pool, d.projectId, repo?.name);
    if (!deployRepo) throw new Error('the deploy repository is gone');
    const sent = await requestSubmodulePin(env.ctx, {
      projectId: d.projectId,
      deployRepo,
      sourceRepoId: d.sourceRepoId,
      envs,
      trigger: 'after_merge',
    });
    if (sent === 'sent') {
      const name = await ceoName(env.ctx.pool, env.orgId);
      await appendLocked(
        env,
        [
          {
            streamId: streamId.desk(item.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: item.id,
                resolution: 'acknowledged',
                note: `${name} asked the computer to move the pin`,
                by: ceoBy(env),
              },
            },
            actor: userActor(env.owner.id),
            scope: itemScope(pr.data?.item),
          },
        ],
        item.id,
      );
      return { message: 'Asked the computer to move the pin.', result: { sent: true } };
    }
    return {
      message:
        sent === 'skipped'
          ? 'Nothing merged to pin: nothing was asked.'
          : 'No computer can move the pin: the notice stays with its reason.',
      result: { sent: false, outcome: sent },
    };
  },
};

export const ACTIONS11: Partial<Record<CeoActionName, ActionDef>> = {
  'ci-fix-card': ciFixCard,
  'pin-bump': pinBump,
};
