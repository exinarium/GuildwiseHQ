import { existsSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { CleanStrayParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { statusLinesWithoutStubs } from '../../../adapters/sandbox-placeholders.ts';
import { git } from '../../../git/git.ts';
import { latestMark, pathHash, statusPath } from '../marks.ts';
import type { RepairAction } from '../types.ts';
import { refusal } from '../words.ts';

type P = z.infer<typeof CleanStrayParamsSchema>;

const MAX_FILES = 5000;
const MAX_BYTES = 200 * 1024 * 1024;

interface Stray {
  rel: string;
  tracked: boolean;
}

/** Removes leftover or uncommitted files no agent session made (the worktree-mark rule). */
export const cleanStrayFiles: RepairAction<P> = {
  name: 'clean-stray-files',
  params: CleanStrayParamsSchema,
  summary:
    'clean-stray-files [--path <p>]...: remove uncommitted files no agent session left in the card worktree',
  async plan(ctx, p) {
    const wt = ctx.target.worktree;
    const st = await statusLinesWithoutStubs(wt);
    if (!st.ok) return { refused: refusal('not_found', 'git status failed') };
    if (st.lines.length === 0) return { nothing: 'the worktree is clean' };
    const mark = latestMark(ctx.deps.dataDir, wt);
    if (!mark || mark.overflow)
      return { nothing: 'no session record for this worktree yet; nothing removed' };
    const stray: Stray[] = [];
    const kept: string[] = [];
    for (const l of st.lines) {
      const rel = statusPath(l);
      if (mark.dirty[rel] !== undefined && mark.dirty[rel] === pathHash(wt, rel)) kept.push(rel);
      else stray.push({ rel, tracked: !l.startsWith('??') });
    }
    let chosen = stray;
    if (p.paths) {
      const names = new Set(stray.map((s) => s.rel));
      const notStray = p.paths.filter((x) => !names.has(x));
      if (notStray.length) return { refused: refusal('not_stray', notStray.join(', ')) };
      chosen = stray.filter((s) => p.paths?.includes(s.rel));
    }
    if (chosen.length === 0) return { nothing: `no stray file (${kept.length} kept as agent-made)` };
    let bytes = 0;
    for (const s of chosen) {
      if (s.rel.split('/').includes('.git') || existsSync(join(wt, s.rel, '.git')))
        return { refused: refusal('nested_repo', s.rel) };
      try {
        const ls = lstatSync(join(wt, s.rel));
        if (ls.isDirectory()) return { refused: refusal('nested_repo', s.rel) };
        bytes += ls.size;
      } catch {}
    }
    if (chosen.length > MAX_FILES || bytes > MAX_BYTES) return { refused: refusal('too_large') };
    return {
      touches: {
        refs: [],
        head: false,
        index: chosen.some((s) => s.tracked),
        worktreeFiles: false,
        files: chosen.map((s) => join(wt, s.rel)),
      },
      describe: `remove ${chosen.length} stray path(s): ${chosen
        .map((s) => s.rel)
        .slice(0, 20)
        .join(', ')}; kept ${kept.length} agent-made`,
      data: { chosen, kept: kept.map((k) => ({ rel: k, hash: pathHash(wt, k) })) },
    };
  },
  async apply(ctx, plan) {
    const wt = ctx.target.worktree;
    const { chosen } = plan.data as { chosen: Stray[] };
    for (const s of chosen) {
      if (!s.tracked) {
        try {
          unlinkSync(join(wt, s.rel));
        } catch {}
        continue;
      }
      const r = await git(wt, [
        'restore',
        '--source=HEAD',
        '--staged',
        '--worktree',
        '--',
        `:(literal)${s.rel}`,
      ]);
      if (r.exitCode !== 0) {
        // added in the index only: drop it from the index and the disk
        await git(wt, ['rm', '-q', '--cached', '--force', '--', `:(literal)${s.rel}`]);
        try {
          unlinkSync(join(wt, s.rel));
        } catch {}
      }
    }
  },
  async verify(ctx, plan) {
    const wt = ctx.target.worktree;
    const { chosen, kept } = plan.data as { chosen: Stray[]; kept: { rel: string; hash: string }[] };
    const st = await statusLinesWithoutStubs(wt);
    const now = new Set(st.lines.map(statusPath));
    const left = chosen.filter((s) => now.has(s.rel)).map((s) => s.rel);
    if (left.length) return `still listed: ${left.join(', ')}`;
    const changed = kept.filter((k) => pathHash(wt, k.rel) !== k.hash).map((k) => k.rel);
    return changed.length ? `agent-made paths changed: ${changed.join(', ')}` : null;
  },
};
