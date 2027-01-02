import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ASSISTANT_PACK_CHECK_NAME, type RepairCheck, RestartCheckParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { statusLinesWithoutStubs } from '../../../adapters/sandbox-placeholders.ts';
import { git } from '../../../git/git.ts';
import { statusPath } from '../marks.ts';
import type { RepairAction, RepairCheckRun, RepairDeps } from '../types.ts';
import { refusal } from '../words.ts';
import { saveReport } from './reinstall-packages.ts';

type P = z.infer<typeof RestartCheckParamsSchema>;

export const RESTART_NOT_UNDOABLE =
  'restart-check changed nothing that needs undoing: the files a check wrote are restored before the report, and no cache, gate or branch changes.';
/** The longest a restarted check may run. */
export const RESTART_BUDGET_MS = 60 * 60 * 1000;

/** The check of the card with this name (case-insensitive, exact); `assistant-pack` also names the pack check. */
export function findRepairCheck(checks: RepairCheck[] | undefined, name: string): RepairCheck | null {
  const want = name.trim().toLowerCase();
  const alias = want === 'assistant-pack' ? ASSISTANT_PACK_CHECK_NAME : want;
  return (checks ?? []).find((c) => c.name.toLowerCase() === alias) ?? null;
}

interface Data {
  check: RepairCheck;
  headSha: string;
  status: string[];
  run?: RepairCheckRun;
  restored?: string[];
}

const statusOf = async (wt: string): Promise<string[]> => {
  const st = await statusLinesWithoutStubs(wt);
  return st.ok ? st.lines : [];
};

/** Re-runs one named check of the card (from the server's list, never a command), reports the verdict, restores its writes. */
export const restartCheck: RepairAction<P> = {
  name: 'restart-check',
  params: RestartCheckParamsSchema,
  summary:
    "restart-check --check <name>: re-run one of the card's checks (a confirmed check, a unit suite or the assistant pack check) and report the result",
  undoable: { reason: RESTART_NOT_UNDOABLE },
  long: { budgetMs: RESTART_BUDGET_MS },
  async plan(ctx, p) {
    const checks = ctx.target.card.repairChecks;
    const valid = (checks ?? []).map((c) => c.name).join(', ');
    if (!checks?.length)
      return { refused: refusal('unknown_check', 'the server sent no restartable checks for this card') };
    const check = findRepairCheck(checks, p.check);
    if (!check) return { refused: refusal('unknown_check', `${p.check}; valid: ${valid}`) };
    if (!ctx.deps.shifts?.runRepairCheck) return { refused: refusal('unsupported', 'no check runner') };
    const wt = ctx.target.worktree;
    const head = await git(wt, ['rev-parse', 'HEAD']);
    if (head.exitCode !== 0) return { refused: refusal('not_found', 'the worktree has no HEAD') };
    const data: Data = { check, headSha: head.stdout.trim(), status: await statusOf(wt) };
    return {
      touches: { refs: [], head: false, index: false, worktreeFiles: false, files: [] },
      describe: `re-run ${check.name} at ${data.headSha.slice(0, 8)}`,
      data: data as unknown as Record<string, unknown>,
    };
  },
  async backupExtra(_ctx, plan) {
    const d = plan.data as unknown as Data;
    return { head: d.headSha, status: d.status };
  },
  async apply(ctx, plan) {
    const d = plan.data as unknown as Data;
    const wt = ctx.target.worktree;
    const run = (ctx.deps.shifts as NonNullable<RepairDeps['shifts']>).runRepairCheck as NonNullable<
      NonNullable<RepairDeps['shifts']>['runRepairCheck']
    >;
    try {
      d.run = await run({
        check: d.check,
        worktree: wt,
        headSha: d.headSha,
        logDir: join(ctx.deps.dataDir, 'repairs', ctx.id, 'logs'),
        signal: ctx.signal ?? new AbortController().signal,
        ...(ctx.target.card.workingBranch ? { baseBranch: ctx.target.card.workingBranch } : {}),
      });
    } finally {
      d.restored = await restoreWrites(wt, d.status);
    }
  },
  async verify(ctx, plan) {
    const d = plan.data as unknown as Data;
    const wt = ctx.target.worktree;
    // a failing check is still a done repair: the verdict is the result; only a changed tree or HEAD fails
    const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    if (head !== d.headSha) return `HEAD moved from ${d.headSha.slice(0, 8)} to ${head.slice(0, 8)}`;
    const now = await statusOf(wt);
    if (now.join('\n') !== d.status.join('\n')) return 'the check left changes in the worktree';
    return null;
  },
  async after(ctx, plan) {
    const d = plan.data as unknown as Data;
    const r = d.run as RepairCheckRun;
    plan.describe = `re-ran ${d.check.name} at ${d.headSha.slice(0, 8)}: ${r.status} (${Math.round(
      r.durationMs / 1000,
    )} s)${r.status === 'passed' ? '' : `: ${r.summary.slice(0, 600)}`}${
      d.restored?.length ? `; restored what it wrote: ${d.restored.join(', ')}` : ''
    }. This result is for information only: it is not build evidence`;
    await saveReport(ctx, {
      check: d.check.name,
      kind: d.check.kind,
      headSha: d.headSha,
      status: r.status,
      summary: r.summary,
      durationMs: r.durationMs,
      ...(r.logPath ? { logPath: r.logPath } : {}),
      restored: d.restored ?? [],
    });
  },
};

/** Puts back what a check wrote: tracked files from HEAD, new unignored files removed. Returns the paths. */
export async function restoreWrites(wt: string, before: string[]): Promise<string[]> {
  const had = new Set(before);
  const restored: string[] = [];
  for (const line of await statusOf(wt)) {
    if (had.has(line)) continue;
    const rel = statusPath(line);
    if (line.startsWith('??')) {
      const p = join(wt, rel);
      if (existsSync(p) || isLink(p)) rmSync(p, { recursive: true, force: true });
    } else await git(wt, ['checkout', 'HEAD', '--', `:(literal)${rel}`]);
    restored.push(rel);
  }
  return restored;
}

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
