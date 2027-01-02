import { BranchRestoreParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { statusLinesWithoutStubs } from '../../../adapters/sandbox-placeholders.ts';
import { git } from '../../../git/git.ts';
import { notCardCommit, resolveCommit } from '../anchors.ts';
import type { RepairAction, RepairContext, RepairPlan } from '../types.ts';
import { refusal } from '../words.ts';

type P = z.infer<typeof BranchRestoreParamsSchema>;

const onBranch = async (ctx: RepairContext): Promise<boolean> =>
  (await git(ctx.target.worktree, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim() === ctx.target.branchRef;

/** Puts the card branch back at the runner's recorded tip, or moves it to a named commit of the card. */
export const branchRestore: RepairAction<P> = {
  name: 'branch-restore',
  params: BranchRestoreParamsSchema,
  summary:
    "branch-restore [--to <sha>]: put the card branch back at the runner's recorded tip, or at a named commit of the card",
  async plan(ctx, p) {
    const { target, deps } = ctx;
    let to: string | null;
    if (p.to) {
      to = await resolveCommit(target.worktree, p.to);
      if (!to) return { refused: refusal('not_card_commit', `${p.to} is not a commit here`) };
      const why = await notCardCommit(ctx, to);
      if (why) return { refused: refusal('not_card_commit', why) };
    } else {
      const rec = deps.tips?.latest(target.repoKey, target.branchRef);
      if (!rec) return { refused: refusal('no_record') };
      to = rec.sha;
    }
    const old = await resolveCommit(target.worktree, target.branchRef);
    if (old === to) return { nothing: `${target.card.branch} is already at ${to.slice(0, 8)}` };
    const checkedOut = await onBranch(ctx);
    if (checkedOut) {
      const st = await statusLinesWithoutStubs(target.worktree);
      if (!st.ok || st.lines.length > 0)
        return { refused: refusal('dirty', `${st.lines.length} changed paths`) };
    }
    return {
      touches: {
        refs: [target.branchRef],
        head: checkedOut,
        index: checkedOut,
        worktreeFiles: checkedOut,
        files: [],
      },
      describe: `move ${target.card.branch} from ${old?.slice(0, 8) ?? 'missing'} to ${to.slice(0, 8)}`,
      data: { to, old, checkedOut },
    };
  },
  async apply(ctx, plan: RepairPlan) {
    const { to, old, checkedOut } = plan.data as { to: string; old: string | null; checkedOut: boolean };
    const wt = ctx.target.worktree;
    const r = await git(wt, ['update-ref', '-m', `repair ${ctx.id}`, ctx.target.branchRef, to, old ?? '']);
    if (r.exitCode !== 0) throw new Error(`update-ref: ${r.stderr.trim()}`);
    if (checkedOut) {
      const s = await git(wt, ['reset', '--hard', '-q', to]);
      if (s.exitCode !== 0) throw new Error(`reset: ${s.stderr.trim()}`);
    }
  },
  async verify(ctx, plan) {
    const { to, checkedOut } = plan.data as { to: string; checkedOut: boolean };
    if ((await resolveCommit(ctx.target.worktree, ctx.target.branchRef)) !== to)
      return 'the branch is not at the commit';
    if (checkedOut) {
      if (!(await onBranch(ctx))) return 'HEAD is not on the branch';
      const st = await statusLinesWithoutStubs(ctx.target.worktree);
      if (!st.ok || st.lines.length > 0) return 'the worktree is not clean';
    }
    return null;
  },
};
