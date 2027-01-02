import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NoParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { statusLinesWithoutStubs } from '../../../adapters/sandbox-placeholders.ts';
import { git } from '../../../git/git.ts';
import { cardAnchors, isAncestor, resolveCommit } from '../anchors.ts';
import type { RepairAction, RepairContext } from '../types.ts';
import { refusal } from '../words.ts';

type P = z.infer<typeof NoParamsSchema>;
type Mode = 'create' | 'forward' | 'attach' | 'reset';

const IN_PROGRESS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_LOG'];

const status = async (ctx: RepairContext): Promise<string[] | null> => {
  const st = await statusLinesWithoutStubs(ctx.target.worktree);
  return st.ok ? st.lines : null;
};

/** Puts a detached worktree back on its card branch without losing a commit. */
export const worktreeReattach: RepairAction<P> = {
  name: 'worktree-reattach',
  params: NoParamsSchema,
  summary: 'worktree-reattach: put a detached card worktree back on its card branch, keeping every commit',
  async plan(ctx) {
    const { target } = ctx;
    const wt = target.worktree;
    const busy = IN_PROGRESS.filter((n) => existsSync(join(target.admin, n)));
    if (busy.length > 0) return { refused: refusal('in_progress', busy.join(', ')) };
    const sym = await git(wt, ['symbolic-ref', '-q', 'HEAD']);
    if (sym.exitCode === 0) {
      const on = sym.stdout.trim();
      if (on === target.branchRef) return { nothing: `the worktree is already on ${target.card.branch}` };
      return { refused: refusal('other_project', `HEAD is on ${on}`) };
    }
    const h = await resolveCommit(wt, 'HEAD');
    if (!h) return { refused: refusal('not_found', 'HEAD names no commit') };
    const b = await resolveCommit(wt, target.branchRef);
    let mode: Mode;
    let touchesFiles = false;
    if (!b) {
      const anchors = (await cardAnchors(ctx)).filter((a) => a !== h);
      let ok = false;
      for (const a of anchors) if (await isAncestor(wt, a, h)) ok = true;
      if (!ok)
        return {
          refused: refusal('not_card_commit', `${h.slice(0, 8)} descends from no recorded card commit`),
        };
      mode = 'create';
    } else if (b === h) mode = 'attach';
    else if (await isAncestor(wt, b, h)) mode = 'forward';
    else if (await isAncestor(wt, h, b)) {
      const lines = await status(ctx);
      if (lines === null || lines.length > 0)
        return { refused: refusal('dirty', 'the branch is ahead of HEAD') };
      mode = 'reset';
      touchesFiles = true;
    } else {
      const base = (await git(wt, ['merge-base', h, b])).stdout.trim();
      return {
        refused: refusal(
          'diverged',
          `HEAD ${h.slice(0, 8)}, ${target.card.branch} ${b.slice(0, 8)}, merge base ${base.slice(0, 8) || 'none'}; ` +
            `run \`aom repair branch-restore --to ${h.slice(0, 12)}\` and then \`aom repair worktree-reattach\``,
        ),
      };
    }
    const kept =
      b && mode === 'forward' ? (await git(wt, ['rev-list', '--count', `${b}..${h}`])).stdout.trim() : '0';
    return {
      touches: {
        refs: [target.branchRef],
        head: true,
        index: touchesFiles,
        worktreeFiles: touchesFiles,
        files: [],
      },
      describe:
        mode === 'create'
          ? `create ${target.card.branch} at ${h.slice(0, 8)} and put the worktree on it`
          : mode === 'forward'
            ? `move ${target.card.branch} forward from ${b?.slice(0, 8)} to ${h.slice(0, 8)} (${kept} commits kept) and put the worktree on it`
            : mode === 'attach'
              ? `put the worktree on ${target.card.branch} at ${h.slice(0, 8)}`
              : `put the worktree on ${target.card.branch} at ${b?.slice(0, 8)} (HEAD ${h.slice(0, 8)} is part of it)`,
      data: { mode, h, b, status: mode === 'reset' ? [] : await status(ctx) },
    };
  },
  async apply(ctx, plan) {
    const { mode, h, b } = plan.data as { mode: Mode; h: string; b: string | null };
    const wt = ctx.target.worktree;
    const run = async (args: string[]) => {
      const r = await git(wt, args);
      if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
    };
    if (mode === 'create') await run(['update-ref', '-m', `repair ${ctx.id}`, ctx.target.branchRef, h, '']);
    if (mode === 'forward')
      await run(['update-ref', '-m', `repair ${ctx.id}`, ctx.target.branchRef, h, b as string]);
    await run(['symbolic-ref', '-m', `repair ${ctx.id}`, 'HEAD', ctx.target.branchRef]);
    if (mode === 'reset') await run(['reset', '--hard', '-q', b as string]);
  },
  async verify(ctx, plan) {
    const {
      mode,
      h,
      b,
      status: before,
    } = plan.data as {
      mode: Mode;
      h: string;
      b: string | null;
      status: string[] | null;
    };
    const wt = ctx.target.worktree;
    if ((await git(wt, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim() !== ctx.target.branchRef)
      return 'HEAD is not on the card branch';
    const want = mode === 'reset' ? b : h;
    if ((await resolveCommit(wt, ctx.target.branchRef)) !== want)
      return 'the branch is not at the expected commit';
    const now = await status(ctx);
    if (JSON.stringify(now) !== JSON.stringify(before)) return 'the worktree status changed';
    return null;
  },
};
