import { describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { CI_SANDBOX_REQUIRED, RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const mgr = (o: { mode?: 'off' | 'best_effort'; bwrap?: boolean } = {}) =>
  new RunManager({
    paths: runnerPaths(tmp()),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: '/nonexistent-home',
    ...(o.mode
      ? {
          sandboxMode: () =>
            ({ mode: o.mode, allowUnsandboxed: true }) as unknown as {
              mode: 'off';
              allowUnsandboxed: boolean;
            },
        }
      : {}),
    launcher: new ServiceLauncher({ platform: 'darwin', probeNetns: async () => false }),
  } as ConstructorParameters<typeof RunManager>[0]);

describe('checkLaunch requireSandbox', () => {
  it('by default a check still runs unsandboxed where the sandbox is off (handoff checks unchanged)', async () => {
    const l = await mgr().checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'] });
    expect(l.sandbox).toBe('off');
  });

  it('with requireSandbox it refuses instead of running on the host (sandbox off)', async () => {
    await expect(
      mgr().checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'], requireSandbox: true }),
    ).rejects.toThrow(CI_SANDBOX_REQUIRED);
  });

  it('with requireSandbox it refuses where bubblewrap is missing and unsandboxed runs are allowed', async () => {
    const m = mgr({ mode: 'best_effort' });
    expect((await m.checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'] })).sandbox).toBe('off');
    await expect(
      m.checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'], requireSandbox: true }),
    ).rejects.toThrow(CI_SANDBOX_REQUIRED);
  });
});
