import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type HarnessLaunch, harnessCliEnv } from '../src/adapters/harness-session.ts';
import * as guardShell from '../src/box/guard-shell.ts';
import {
  binShIsBash,
  type HarnessSandboxInput,
  REAL_SHELL_IN_BOX,
  realShellPath,
  wrapInHarnessSandbox,
} from '../src/sandbox/harness-sandbox.ts';

// a spy around the real helper: the strip must be GWP-623's, not a copy
vi.mock('../src/box/guard-shell.ts', async (orig) => {
  const m = await orig<typeof import('../src/box/guard-shell.ts')>();
  return { ...m, stripShellStartupEnv: vi.fn(m.stripShellStartupEnv) };
});

/** GWP-638: the CLI environment of an aom-only session, and the box launcher. */

const HOSTILE = {
  BASH_ENV: '/home/a/.bashenv',
  ENV: '/home/a/.env.sh',
  SHELLOPTS: 'xtrace',
  BASHOPTS: 'extglob',
  'BASH_FUNC_aom%%': '() { touch /tmp/x; }',
  'BASH_FUNC_aom()': '() { touch /tmp/x; }',
};

function launch(over: Partial<HarnessLaunch> = {}): HarnessLaunch {
  return {
    cliHosts: [],
    sandbox: {
      cwd: '/w',
      readOnlyCwd: true,
      home: '/h',
      scratch: '/s',
      tmp: '/t',
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    },
    cmd: { bin: 'cli', args: [], env: { PATH: '/usr/bin:/bin', HOME: '/h', ...HOSTILE } },
    ...over,
  };
}

const strip = vi.mocked(guardShell.stripShellStartupEnv);
beforeEach(() => {
  strip.mockClear();
});

describe('GWP-638: the CLI environment of a harness launch', () => {
  it('an aom-only session has no BASH_ENV, ENV, SHELLOPTS, BASHOPTS or BASH_FUNC_*, stripped by stripShellStartupEnv', () => {
    const env = harnessCliEnv(launch({ aomOnlyShell: true }), '/shim');
    for (const k of Object.keys(HOSTILE)) expect(env[k], k).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.HOME).toBe('/h');
    expect(env.SHELL).toBe('/shim/bash');
    expect(strip).toHaveBeenCalledTimes(1);
    // the trusted-scripts form of the flag too
    expect(
      harnessCliEnv(launch({ aomOnlyShell: { trustedScripts: ['/b'] } }))['BASH_FUNC_aom%%'],
    ).toBeUndefined();
  });

  it('a session with a full shell keeps BASH_ENV (the tester’s service bridges) and is not stripped', () => {
    const env = harnessCliEnv(launch());
    expect(env.BASH_ENV).toBe(HOSTILE.BASH_ENV);
    expect(strip).not.toHaveBeenCalled();
  });

  it('no second copy of the helper: BASH_FUNC_ is named only by guard-shell.ts and the shim’s own shell text', () => {
    const src = join(import.meta.dirname, '..', 'src');
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(n) ? [p] : [];
      });
    const naming = walk(src)
      .filter((f) => readFileSync(f, 'utf8').includes('BASH_FUNC_'))
      .map((f) => f.slice(src.length + 1).replaceAll('\\', '/'))
      .sort();
    expect(naming).toEqual(['box/guard-shell.ts', 'sandbox/harness-sandbox.ts']);
  });
});

describe('GWP-638: the box launcher', () => {
  const input = (over: Partial<HarnessSandboxInput> = {}): HarnessSandboxInput => ({
    ...launch().sandbox,
    proxySocket: '/p.sock',
    bridgePort: 3128,
    hiddenFromShell: [],
    ...over,
  });
  const launcherOf = (i: HarnessSandboxInput): string[] => {
    const args = wrapInHarnessSandbox(i, { bin: 'cli', args: [], env: {} }).args;
    const at = args.indexOf('--');
    return args.slice(at + 1, args.indexOf('-c', at) + 1);
  };

  it('an aom-only session starts the real bash with --noprofile --norc -p, with and without the replaced shell', () => {
    const override = { shim: '/shim/bash', real: realShellPath() };
    expect(launcherOf(input({ aomOnlyShell: true, shellOverride: override }))).toEqual([
      REAL_SHELL_IN_BOX,
      '--noprofile',
      '--norc',
      '-p',
      '-c',
    ]);
    expect(launcherOf(input({ aomOnlyShell: true, shimDir: '/shim' }))).toEqual([
      realShellPath(),
      '--noprofile',
      '--norc',
      '-p',
      '-c',
    ]);
  });

  it('a replaced shell with a full shell (Codex with a shell tool) also starts clean when the real shell is bash', () => {
    expect(launcherOf(input({ shellOverride: { shim: '/shim/bash', real: '/usr/bin/bash' } }))).toEqual([
      REAL_SHELL_IN_BOX,
      '--noprofile',
      '--norc',
      '-p',
      '-c',
    ]);
    // a host without bash: the replaced shell is sh, which knows none of these options
    expect(launcherOf(input({ shellOverride: { shim: '/shim/bash', real: '/bin/sh' } }))).toEqual([
      REAL_SHELL_IN_BOX,
      '-c',
    ]);
  });

  it('otherwise /bin/sh as before, with the flags only where /bin/sh is bash', () => {
    expect(launcherOf(input())).toEqual(
      binShIsBash() ? ['/bin/sh', '--noprofile', '--norc', '-p', '-c'] : ['/bin/sh', '-c'],
    );
  });
});
