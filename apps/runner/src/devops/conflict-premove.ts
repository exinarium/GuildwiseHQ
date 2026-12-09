import type { CheckNotRun } from '@aom/shared';
import type { RunChecksResult } from '../checks/run.ts';
import type { SubmoduleFill } from '../git/submodule-fill.ts';
import type { PrepStep } from '../toolchain/prepare-worktree.ts';

/** The offline dependency install in the conflict pre-move check folder may take this long (a timeout is "could not run"). */
export const CONFLICT_PREP_BUDGET_MS = 5 * 60_000;
/** The offline submodule fill there (local clones only) may take this long. */
export const CONFLICT_SUBMODULE_TIMEOUT_MS = 2 * 60_000;

/** What the checks before a conflict move came to: a refusal (by whom), or the go-ahead with the checks that did not run. */
export type PreMoveResult =
  | { refused: string; by: 'guard' | 'check' | 'other'; aborted?: undefined }
  | { refused: null; aborted?: undefined; notRun: CheckNotRun[] }
  /** The shift was stopped during the checks: nothing is moved, reported or classified. */
  | { refused: null; aborted: true; notRun?: undefined };

const REFUSAL_MAX = 1500;

/**
 * Splits the blocking checks of a conflict pre-move run into those that ran and failed (they refuse the move) and those
 * that could not run (they do not). When the offline install did not finish (`prepProblem` set), every blocking check
 * counts as could-not-run: without its dependencies its failure says nothing about the resolution.
 */
export function classifyPreMove(
  r: Pick<RunChecksResult, 'blocking' | 'couldNotRun'>,
  prepProblem: string,
): { failed: Array<{ name: string; summary: string }>; notRun: CheckNotRun[]; refusal: string } {
  const notRun: CheckNotRun[] = [];
  const failed: Array<{ name: string; summary: string }> = [];
  const why = new Map(r.couldNotRun.map((c) => [`${c.name}\0${c.command}`, c.reason]));
  for (const b of r.blocking) {
    const reason = why.get(`${b.name}\0${b.command}`);
    const entry = { name: b.name.slice(0, 200), command: b.command.slice(0, 1000) };
    if (reason !== undefined) notRun.push({ ...entry, reason: reason.slice(0, 600) });
    else if (prepProblem)
      notRun.push({
        ...entry,
        reason: `${b.summary}; the dependencies could not be installed offline (${prepProblem})`.slice(
          0,
          600,
        ),
      });
    else failed.push({ name: b.name, summary: b.summary });
  }
  const refusal = failed.length
    ? `the checks refused the resolution: ${failed.map((f) => `${f.name}: ${f.summary}`).join('; ')}`.slice(
        0,
        REFUSAL_MAX,
      )
    : '';
  return { failed, notRun: notRun.slice(0, 20), refusal };
}

/** A submodule fill as the `submodules` step of a worktree preparation (failed > all skipped > done with a note). */
export function submodulesStepOf(fills: SubmoduleFill[], ms: number): PrepStep {
  const describe = (f: SubmoduleFill) => `${f.path || f.name || 'submodules'}: ${f.detail ?? f.status}`;
  const failed = fills.filter((f) => f.status === 'failed');
  if (failed.length)
    return {
      name: 'submodules',
      status: 'failed',
      detail: failed.map(describe).join('; ').slice(0, 400),
      ms,
    };
  if (fills.every((f) => f.status === 'skipped'))
    return {
      name: 'submodules',
      status: 'skipped',
      detail: fills.map(describe).join('; ').slice(0, 400),
      ms,
    };
  const skipped = fills.filter((f) => f.status === 'skipped');
  return {
    name: 'submodules',
    status: 'done',
    ...(skipped.length ? { detail: `not filled: ${skipped.map(describe).join('; ')}`.slice(0, 400) } : {}),
    ms,
  };
}
