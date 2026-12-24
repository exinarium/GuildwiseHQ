import type { CheckLaunch } from '../../checks/run.ts';
import { type PrepareWorktreeInput, prepareWorktree } from '../../toolchain/prepare-worktree.ts';
import type { Platform } from '../../toolchain/types.ts';
import type { InstallRunner } from './types.ts';

/**
 * `reinstall-packages`' installer: each frozen step runs through the worktree preparation (the run-step sandbox, no
 * network, its offline and trust-lockfile environment, the restore of files an install changed), with a stacks hook that
 * gives exactly that one frozen step, never the preparation's own install verb.
 */
export function prepareInstallRunner(o: {
  /** The run-step sandbox launcher (`RunsManager.checkLaunch`, network none). */
  launch: (worktree: string, argv: string[], key: string) => Promise<CheckLaunch>;
  platform: Platform;
  trustLockfile: boolean;
  budgetMs: number;
  prepare?: (i: PrepareWorktreeInput) => ReturnType<typeof prepareWorktree>;
  now?: () => number;
}): InstallRunner {
  const prepare = o.prepare ?? prepareWorktree;
  const now = o.now ?? Date.now;
  return async ({ worktree, steps, online, signal }) => {
    const out: Array<{ label: string; ok: boolean; ms: number; output: string }> = [];
    for (const step of steps) {
      const label = `${step.dir === '.' || step.dir === '' ? '' : `${step.dir}: `}${step.tool} ${step.args.join(' ')}`;
      if (online) {
        // the run-step sandbox has no network: a registry install is not run from here
        out.push({
          label,
          ok: false,
          ms: 0,
          output:
            'an install from the registries cannot run in the repair sandbox; ask DevOps to run aom devops install',
        });
        break;
      }
      const t = now();
      const r = await prepare({
        worktree,
        ...(step.dir && step.dir !== '.' ? { projectPath: step.dir } : {}),
        launch: (argv, key) => o.launch(worktree, argv, key),
        platform: o.platform,
        signal,
        trustLockfile: o.trustLockfile,
        budgetMs: o.budgetMs,
        // the fill of submodules is not this action's: no submodule step is reported as a failure
        submodules: { name: 'submodules', status: 'skipped', detail: 'not part of a reinstall', ms: 0 },
        stacks: () => [{ id: step.tool, steps: [{ name: label, cmd: step.tool, args: step.args }] }],
      });
      const mine = r.steps.find((s) => s.name === label);
      const failed = r.steps.filter((s) => s.status === 'failed');
      const ok = mine?.status === 'done' && failed.length === 0;
      out.push({
        label,
        ok,
        ms: now() - t,
        output: ok
          ? ''
          : [
              mine?.status === 'skipped' ? mine.detail : undefined,
              ...failed.map((s) => `${s.name}: ${s.detail ?? s.status}`),
            ]
              .filter(Boolean)
              .join('\n') || 'the install did not run',
      });
      if (!ok) break;
    }
    return out;
  };
}
