import type { CheckEvidence, CheckNotRun } from '@aom/shared';
import type { RunChecksResult } from '../checks/run.ts';
import type { SubmoduleFill } from '../git/submodule-fill.ts';
import type { PrepStep } from '../toolchain/prepare-worktree.ts';

/** The offline dependency install in the conflict pre-move check folder may take this long (a timeout is "could not run"). */
export const CONFLICT_PREP_BUDGET_MS = 5 * 60_000;
/** The offline submodule fill there (local clones only) may take this long. */
export const CONFLICT_SUBMODULE_TIMEOUT_MS = 2 * 60_000;

/** At most this many times per shift the runner returns format/lint findings to the DevOps shift; then it sets aside. */
export const CONFLICT_FAST_RETURNS_MAX = 3;

/** The safe fixes the runner committed on top of a resolution. */
export interface PreMoveAutoFix {
  sha: string;
  files: string[];
  fixes: number;
}

/** What the checks before a conflict move came to: a refusal (by whom), or the go-ahead with the checks that did not run. */
export type PreMoveResult =
  | {
      refused: string;
      by: 'guard' | 'check' | 'other';
      aborted?: undefined;
      autoFix?: PreMoveAutoFix;
      /** Set only when format or lint failed (no other check started): what the DevOps shift is told. */
      fast?: { text: string };
    }
  | {
      refused: null;
      aborted?: undefined;
      notRun: CheckNotRun[];
      /** The commit that lands when the runner applied safe fixes (absent: the resolution itself). */
      tip?: string;
      autoFix?: PreMoveAutoFix;
    }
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

const FAST_RETURN_MAX = 6000;

/**
 * What a DevOps shift reads when the format or lint checks fail on its resolution: the findings (file, line, message),
 * how to repair them and report again, and how many returns are left.
 */
export function fastReturnText(o: {
  branch: string;
  sha: string;
  target: 'card' | 'working';
  conflictBranch: string;
  failed: readonly Pick<
    CheckEvidence,
    'name' | 'command' | 'summary' | 'introduced' | 'elsewhere' | 'tail' | 'fix'
  >[];
  autoFix?: PreMoveAutoFix;
  returnNo: number;
}): string {
  const out: string[] = [
    `The runner did not move \`${o.branch}\`: format or lint fails on your resolution ${o.sha.slice(0, 10)}. No other check was started.`,
  ];
  if (o.autoFix)
    out.push(
      `The runner already applied Biome's safe fixes to ${o.autoFix.files.join(', ')} (${o.autoFix.fixes} fixes, commit ${o.autoFix.sha.slice(0, 10)}). The line numbers below are after those fixes.`,
    );
  for (const ev of o.failed) {
    out.push('', `${ev.name} (\`${ev.command}\`) fails: ${ev.summary}`);
    const lines = [...(ev.introduced ?? []), ...(ev.elsewhere ?? [])];
    if (lines.length) out.push(...lines.map((l) => `  ${l}`));
    else if (ev.tail?.length) out.push(...ev.tail.map((l) => `  ${l}`));
    if (ev.fix) out.push(`  Fix: \`${ev.fix}\``);
  }
  out.push(
    '',
    o.target === 'card'
      ? `Fix them in the scratch clone on \`${o.conflictBranch}\` (a new commit on top of your resolution).`
      : `Fix them in the scratch clone on \`${o.conflictBranch}\` and amend your merge commit (\`git commit --amend --no-edit\`, keep its two parents).`,
    'Then run `aom devops-done --summary "Resolved: ..."` again: the runner checks again, format and lint first. If you cannot fix them, report `aom devops-done --summary "Not resolved: <why>"`.',
    `Return ${o.returnNo} of ${CONFLICT_FAST_RETURNS_MAX}; after that the resolution is set aside.`,
  );
  const text = out.join('\n');
  return text.length > FAST_RETURN_MAX ? `${text.slice(0, FAST_RETURN_MAX - 1)}…` : text;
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
