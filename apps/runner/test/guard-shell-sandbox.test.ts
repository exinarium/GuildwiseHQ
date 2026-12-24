import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { launchInHarnessSandbox } from '../src/adapters/harness-session.ts';
import { GUARDED_MARKER } from '../src/box/guard-shell.ts';
import {
  GUARD_REAL_SHELL_IN_BOX,
  guardShellPaths,
  type HarnessSandboxInput,
  harnessBwrapArgs,
  REAL_SHELL_IN_BOX,
  realShellPath,
  wrapInHarnessSandbox,
} from '../src/sandbox/harness-sandbox.ts';
import { cleanupTmp, tmp, visibleMountAt } from './helpers.ts';

cleanupTmp();

/** Whether this environment may listen on a Unix socket (the launch starts the egress proxy on one; some sandboxes refuse). */
async function canListenOnUnixSocket(): Promise<boolean> {
  const srv = createServer();
  try {
    await new Promise<void>((res, rej) => {
      srv.once('error', rej);
      srv.listen(join(tmp('gs-sock-'), 'probe.sock'), () => res());
    });
    return true;
  } catch {
    return false;
  } finally {
    srv.close();
  }
}
const CAN_LISTEN = await canListenOnUnixSocket();

/** GWP-518 T-sandbox: the DevOps guard shell in the box's argv, and the launch's environment. */

const GUARD = { shim: '/srv/guard/bash', real: realShellPath() };

function input(over: Partial<HarnessSandboxInput> = {}): HarnessSandboxInput {
  const t = tmp('gs-box-');
  return {
    cwd: t,
    readOnlyCwd: true,
    home: t,
    scratch: t,
    tmp: t,
    writable: [],
    readonly: [],
    readDirs: [],
    gitDirs: [],
    mayCommit: false,
    proxySocket: `${t}/p.sock`,
    bridgePort: 3128,
    hiddenFromShell: [],
    devopsBox: true,
    guardShell: GUARD,
    ...over,
  };
}

const pairs = (args: string[], flag: string): Array<[string, string]> =>
  args.flatMap((a, i) =>
    a === flag ? [[args[i + 1] as string, args[i + 2] as string] as [string, string]] : [],
  );

describe('GWP-518 T-sandbox: the guard shell in a DevOps box', () => {
  it('is refused outside a DevOps box and next to another shell shim', () => {
    expect(() => harnessBwrapArgs(input({ devopsBox: false }))).toThrow(/DevOps box only/);
    expect(() =>
      harnessBwrapArgs(input({ devopsBox: false, shellOverride: { shim: '/s', real: realShellPath() } })),
    ).toThrow();
    // a DevOps box already refuses a nested-sandbox shim, with or without the guard shell
    expect(() => harnessBwrapArgs(input({ shellOverride: { shim: '/s', real: realShellPath() } }))).toThrow();
  });

  it('binds the real bash at /run/aom-guard/bash and the guard shell over every bash, read-only; the root stays read-only last', () => {
    const covered = guardShellPaths();
    expect(covered.length).toBeGreaterThan(0);
    const args = harnessBwrapArgs(input());
    const ro = pairs(args, '--ro-bind');
    expect(ro).toContainEqual([GUARD.real, GUARD_REAL_SHELL_IN_BOX]);
    for (const p of covered) expect(ro).toContainEqual([GUARD.shim, p]);
    // the shim is never writable and the old masking shell path is not used
    expect(pairs(args, '--bind').some(([s]) => s === GUARD.shim)).toBe(false);
    expect(args).not.toContain(REAL_SHELL_IN_BOX);
    expect(args.slice(-2)).toEqual(['--remount-ro', '/']);
    // the real bash's base name is `bash`, so the guard judges a direct call to it as a shell
    expect(GUARD_REAL_SHELL_IN_BOX.split('/').pop()).toBe('bash');
  });

  it('a read-only bind of the folder holding bash (a CLI or toolchain folder) never shows the unguarded bash again', () => {
    const covered = guardShellPaths();
    const bashDir = dirname(realShellPath());
    const ancestors = [...new Set([bashDir, ...covered.map((p) => dirname(p)), '/usr', '/run'])];
    for (const over of [
      { readonly: ancestors },
      { writable: [], readonly: [bashDir], fdFence: [bashDir] },
      { fdBinds: [{ fdIndex: 9, real: bashDir, writable: false }] },
    ] as Array<Partial<HarnessSandboxInput>>) {
      const args = harnessBwrapArgs(input(over));
      for (const p of covered) expect(visibleMountAt(args, p)).toEqual(['--ro-bind', GUARD.shim, p]);
      expect(visibleMountAt(args, GUARD_REAL_SHELL_IN_BOX)).toEqual([
        '--ro-bind',
        GUARD.real,
        GUARD_REAL_SHELL_IN_BOX,
      ]);
      expect(args.slice(-2)).toEqual(['--remount-ro', '/']);
    }
  });

  it('the launcher is the real bash (never the guard shell), and without the guard shell it is /bin/sh as before', () => {
    const w = wrapInHarnessSandbox(input(), { bin: 'opencode', args: ['run'], env: {} });
    const at = w.args.indexOf('--');
    expect(w.args[at + 1]).toBe(GUARD_REAL_SHELL_IN_BOX);
    // GWP-623: the launcher reads no ~/.bashrc, BASH_ENV or imported function before the bridge runs
    expect(w.args.slice(at + 2, at + 6)).toEqual(['--noprofile', '--norc', '-p', '-c']);
    const plain = wrapInHarnessSandbox(input({ guardShell: undefined }), {
      bin: 'opencode',
      args: [],
      env: {},
    });
    expect(plain.args[plain.args.indexOf('--') + 1]).toBe('/bin/sh');
    expect(plain.args[plain.args.indexOf('--') + 2]).toBe('-c');
  });

  it.skipIf(!CAN_LISTEN)(
    'the launch sets SHELL=/bin/bash and never hands the CLI the nested marker',
    async () => {
      const t = tmp('gs-launch-');
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        sandbox: {
          cwd: t,
          readOnlyCwd: true,
          home: t,
          scratch: t,
          tmp: t,
          writable: [],
          readonly: [],
          readDirs: [],
          gitDirs: [],
          mayCommit: false,
          devopsBox: true,
          guardShell: GUARD,
        },
        cmd: {
          bin: 'opencode',
          args: [],
          env: {
            SHELL: '/usr/bin/zsh',
            [GUARDED_MARKER]: '1',
            PATH: '/usr/bin',
            BASH_ENV: '/tmp/x.sh',
            ENV: '/tmp/y.sh',
            SHELLOPTS: 'xtrace',
            BASHOPTS: 'extdebug',
            'BASH_FUNC_echo%%': '() { :; }',
          },
        },
      });
      try {
        expect(launched.command.env.SHELL).toBe('/bin/bash');
        expect(launched.command.env[GUARDED_MARKER]).toBeUndefined();
        expect(launched.command.env.PATH).toBe('/usr/bin');
        // GWP-623: nothing that makes a guarded bash run a startup file or an imported function reaches the CLI
        for (const k of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'BASH_FUNC_echo%%'])
          expect(launched.command.env[k], k).toBeUndefined();
      } finally {
        await launched.cleanup();
      }
    },
  );

  it.skipIf(!CAN_LISTEN)(
    'a launch without the guard shell keeps the CLI`s environment as it was',
    async () => {
      const t = tmp('gs-launch-');
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        sandbox: {
          cwd: t,
          readOnlyCwd: true,
          home: t,
          scratch: t,
          tmp: t,
          writable: [],
          readonly: [],
          readDirs: [],
          gitDirs: [],
          mayCommit: false,
        },
        cmd: { bin: 'opencode', args: [], env: { SHELL: '/usr/bin/zsh' } },
      });
      try {
        expect(launched.command.env.SHELL).toBe('/usr/bin/zsh');
      } finally {
        await launched.cleanup();
      }
    },
  );
});
