import type { CheckEvidence } from '@aom/shared';
import { type CheckLaunch, type RunChecksInput, runHandoffChecks } from '../../checks/run.ts';
import { git } from '../../git/git.ts';
import type { RepairCheckRun, ShiftControl } from './types.ts';

type RunInput = Parameters<NonNullable<ShiftControl['runRepairCheck']>>[0];

/** The paths the card changed against its base (local refs only: `origin/<base>`, else `<base>`); empty when unknown. */
export async function localChangedPaths(worktree: string, baseBranch: string | undefined): Promise<string[]> {
  if (!baseBranch) return [];
  for (const base of [`origin/${baseBranch}`, baseBranch]) {
    const r = await git(worktree, ['diff', '--name-only', '-z', `${base}...HEAD`]);
    if (r.exitCode === 0) return r.stdout.split('\0').filter(Boolean);
  }
  return [];
}

/** What a restarted suite that only runs at regression reports: it did not run, so it never reads as a pass. */
export const REGRESSION_ONLY_SUMMARY = 'not run: this suite runs only at regression';

/**
 * One evidence row's status as the repair report names it. Only a real pass is `passed`: a suite that runs only at
 * regression did not run here (`skipped`), and `deferred` still has findings (in files the role may not edit), so it
 * is `failed` for a restart, which shows the true verdict.
 */
export function statusOf(e: CheckEvidence): RepairCheckRun['status'] {
  switch (e.status) {
    case 'passed':
      return 'passed';
    case 'regression_only':
      return 'skipped';
    case 'timeout':
      return 'timeout';
    case 'error':
      return 'error';
    default:
      return 'failed';
  }
}

/**
 * Runs one restartable check of a card the way a handoff runs it (the run-step sandbox, no network), but with no cache and
 * no scope, so the true verdict is shown. The result is information only: nothing is written as build evidence.
 */
export async function runRepairCheckWith(
  input: RunInput & { baseBranch?: string },
  o: {
    launch: (worktree: string, argv: string[], key: string) => Promise<CheckLaunch>;
    run?: (i: RunChecksInput) => ReturnType<typeof runHandoffChecks>;
    now?: () => number;
  },
): Promise<RepairCheckRun> {
  const now = o.now ?? Date.now;
  const t = now();
  const { check } = input;
  if (check.kind !== 'pack' && !check.suite)
    return { status: 'error', summary: `the server sent no command for ${check.name}`, durationMs: 0 };
  const changedPaths = await localChangedPaths(input.worktree, input.baseBranch);
  const r = await (o.run ?? runHandoffChecks)({
    suites: check.kind === 'check' && check.suite ? [check.suite] : [],
    ...(check.kind === 'unit' && check.suite ? { units: [check.suite] } : {}),
    worktree: input.worktree,
    changedPaths,
    headSha: input.headSha,
    logDir: input.logDir,
    launch: (argv, key) => o.launch(input.worktree, argv, key),
    signal: input.signal,
  });
  const durationMs = now() - t;
  if (r.aborted) return { status: 'timeout', summary: 'stopped: the repair ran out of its time', durationMs };
  // only the named check's row (the pack check runs by itself when it applies; guard rows are not this check)
  const want = check.name.toLowerCase();
  const rows = r.evidence.filter((e) => e.name.toLowerCase() === want);
  const row = rows[0];
  if (!row)
    return {
      status: 'skipped',
      summary:
        check.kind === 'pack'
          ? 'the assistant pack check does not apply to this card'
          : `${check.name} did not run: ${r.summary || 'nothing ran'}`,
      durationMs,
      logPath: input.logDir,
    };
  const statuses = rows.map(statusOf);
  const status =
    statuses.find((s) => s !== 'passed' && s !== 'skipped') ??
    (statuses.includes('skipped') ? 'skipped' : 'passed');
  return {
    status,
    summary: rows
      .map((e) =>
        e.status === 'regression_only'
          ? `${e.name}: ${REGRESSION_ONLY_SUMMARY}`
          : `${e.name}: ${e.status}${e.summary ? `: ${e.summary}` : ''}`,
      )
      .join('; ')
      .slice(0, 1500),
    durationMs,
    logPath: input.logDir,
  };
}
