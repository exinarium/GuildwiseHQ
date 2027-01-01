import { afterAll, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterAll(() => cleanupTmp());

/** GWP-934: the services' private space refusal names a fix that exists on the computer's OS. */
const mgr = (platform: NodeJS.Platform) =>
  new RunManager({
    paths: runnerPaths(tmp()),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: '/nonexistent-home',
    sandboxMode: () => ({ mode: 'required' as const, allowUnsandboxed: false }),
    // the private space cannot start here (no bubblewrap on this launcher)
    launcher: new ServiceLauncher({ platform: 'darwin', probeNetns: async () => false }),
    platform,
  } as ConstructorParameters<typeof RunManager>[0]);

const refusal = (platform: NodeJS.Platform) =>
  mgr(platform)
    .checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'] })
    .then(
      () => '',
      (e: Error) => e.message,
    );

describe('GWP-934: the services private space refusal', () => {
  it('on a Mac: Linux only, the settings way out, no apt and no bubblewrap', async () => {
    const why = await refusal('darwin');
    expect(why).toContain('runs on Linux (and WSL2) only');
    expect(why).toContain('allowUnsandboxed');
    expect(why).not.toMatch(/\bapt\b|bubblewrap/i);
  });

  it('on Linux: the same text as before, with the bubblewrap hint', async () => {
    expect(await refusal('linux')).toBe(
      'the private space for services (bubblewrap) is not available on this computer: install bubblewrap (`apt install bubblewrap`), or allow runs outside it in the settings of the Guildwise app (`"sandbox": "best_effort"` with `allowUnsandboxed`)',
    );
  });
});
