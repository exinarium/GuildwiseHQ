import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearStaleRecords,
  DARWIN_INNER_RELAY,
  DARWIN_INNER_TTY,
  DARWIN_RELAY,
  type LoginSpawnSpec,
  loginSpawnPlan,
  makeLoginSpawner,
  ptyWrap,
  type RunChild,
  type RunFn,
} from '../src/integrations/pty.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { until } from './integrations-helpers.ts';

cleanupTmp();

const spec = (over: Partial<LoginSpawnSpec> = {}): LoginSpawnSpec => ({
  cmd: 'claude',
  args: ['setup-token'],
  pty: true,
  timeoutMs: 60_000,
  ...over,
});

/** The argv linux used before this change, byte for byte. */
const LINUX_ARGV = ['-qfec', "stty cols 1000 rows 50 2>/dev/null; exec 'claude' 'setup-token'", '/dev/null'];

/** A fake `execa`: records the call and lets the test end the child. */
function fakeRun(onStart?: (cmd: string, args: string[]) => void) {
  const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
  let finish!: (r: { exitCode?: number; signal?: string }) => void;
  const killed: string[] = [];
  const run: RunFn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    onStart?.(cmd, args);
    const p = new Promise<{ exitCode?: number; signal?: string }>((r) => {
      finish = r;
    });
    const child: RunChild = {
      // biome-ignore lint/suspicious/noThenProperty: a promise-like child, as execa's
      then: (a, b) => p.then(a, b),
      pid: undefined,
      stdout: null,
      stderr: null,
      stdin: null,
      kill: (s) => {
        killed.push(s ?? 'SIGTERM');
        return true;
      },
    };
    return child;
  };
  return { run, calls, killed, end: (r: { exitCode?: number; signal?: string }) => finish(r) };
}

describe('loginSpawnPlan: how a login command is started, by platform', () => {
  it('darwin with a person at the terminal: /usr/bin/script on that terminal, recording to the given file', () => {
    const plan = loginSpawnPlan(spec({ terminal: true }), { platform: 'darwin', record: '/r/screen' });
    expect(plan).toEqual({
      via: 'script-tty',
      cmd: '/usr/bin/script',
      args: ['-q', '-t', '0', '/r/screen', '/bin/sh', '-c', DARWIN_INNER_TTY, 'claude', 'setup-token'],
      record: '/r/screen',
    });
  });

  it('darwin with nobody at the terminal: the relay feeds BSD script a real pipe, no GNU-only flags', () => {
    const plan = loginSpawnPlan(spec(), { platform: 'darwin' });
    expect(plan).toEqual({
      via: 'script-relay',
      cmd: '/bin/bash',
      args: ['-c', DARWIN_RELAY, 'guildwise-login', DARWIN_INNER_RELAY, 'claude', 'setup-token'],
    });
    expect(DARWIN_RELAY).toContain('< <(exec /bin/cat');
    expect(DARWIN_RELAY).toContain('/usr/bin/script -q /dev/null ');
    // the flags given to script are only -q: no -c, -e or -f (util-linux only)
    const scriptArgs = DARWIN_RELAY.split('/usr/bin/script ')[1]?.split(' /bin/sh')[0];
    expect(scriptArgs).toBe('-q /dev/null');
    expect(DARWIN_INNER_RELAY).toMatch(/^stty cols 1000 rows 50/);
  });

  it('linux keeps its argv, with or without a person at the terminal', () => {
    for (const terminal of [false, true])
      expect(loginSpawnPlan(spec({ terminal }), { platform: 'linux' })).toEqual({
        via: 'script-linux',
        cmd: 'script',
        args: LINUX_ARGV,
      });
    expect(ptyWrap('claude', ['setup-token'], 'linux')).toEqual({ cmd: 'script', args: LINUX_ARGV });
  });

  it('win32 has no script(1); a command without a pty runs as it is on every platform', () => {
    expect(loginSpawnPlan(spec({ terminal: true }), { platform: 'win32' })).toEqual({ via: 'none' });
    expect(ptyWrap('claude', [], 'win32')).toBeNull();
    for (const platform of ['linux', 'darwin', 'win32'] as const)
      expect(loginSpawnPlan(spec({ pty: false, terminal: true }), { platform })).toEqual({
        via: 'plain',
        cmd: 'claude',
        args: ['setup-token'],
      });
  });
});

describe('makeLoginSpawner: the options each plan is started with', () => {
  it('linux: as before (stdin pipe, own process group, the hard time limit)', async () => {
    const f = fakeRun();
    const p = makeLoginSpawner({ platform: 'linux', run: f.run })(spec({ terminal: true }));
    expect(f.calls[0]?.cmd).toBe('script');
    expect(f.calls[0]?.args).toEqual(LINUX_ARGV);
    expect(f.calls[0]?.options).toMatchObject({
      stdin: 'pipe',
      detached: true,
      timeout: 60_000,
      reject: false,
    });
    f.end({ exitCode: 3 });
    expect(await p.done).toBe(3);
  });

  it('darwin relay: stdin pipe (cat makes it a real pipe for script), own process group, the signal kept', async () => {
    const f = fakeRun();
    const p = makeLoginSpawner({ platform: 'darwin', run: f.run })(spec());
    expect(f.calls[0]?.cmd).toBe('/bin/bash');
    expect(f.calls[0]?.options).toMatchObject({ stdin: 'pipe', detached: true, timeout: 60_000 });
    f.end({ signal: 'SIGTERM' });
    expect(await p.done).toBe(1);
    expect(p.signal?.()).toBe('SIGTERM');
  });

  it('darwin terminal: stdio inherited, not detached, screen read from the private file, folder gone after exit', async () => {
    const cwd = tmp('aom-pty-');
    let record = '';
    const f = fakeRun((_cmd, args) => {
      record = args[3] as string;
    });
    const modes: string[] = [];
    const p = makeLoginSpawner({
      platform: 'darwin',
      run: f.run,
      pollMs: 10,
      modes: { save: () => 'saved-modes', restore: (s) => void modes.push(s) },
    })(spec({ terminal: true, cwd }));
    const call = f.calls[0];
    expect(call?.cmd).toBe('/usr/bin/script');
    expect(call?.options.stdio).toBe('inherit');
    expect(call?.options).not.toHaveProperty('detached');
    expect(call?.options).not.toHaveProperty('stdin');
    expect(JSON.stringify(call?.options)).not.toContain('pipe');
    expect(dirname(record).startsWith(cwd)).toBe(true);
    expect(statSync(dirname(record)).mode & 0o777).toBe(0o700);
    let seen = 0;
    p.onOutput(() => {
      seen += 1;
    });
    writeFileSync(record, 'Paste code here if prompted > ');
    await until(() => p.output().includes('Paste code'), 'the screen read');
    // written right before the exit: the last read still sees it
    writeFileSync(record, 'Paste code here if prompted > \r\nsk-ant-oat01-xyz\r\n');
    p.write('ignored');
    f.end({ exitCode: 0 });
    expect(await p.done).toBe(0);
    expect(p.output()).toContain('sk-ant-oat01-xyz');
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(existsSync(dirname(record))).toBe(false);
    expect(modes).toEqual(['saved-modes']);
  });

  it('darwin terminal: script is ended at the hard time limit', async () => {
    const f = fakeRun();
    const p = makeLoginSpawner({
      platform: 'darwin',
      run: f.run,
      modes: { save: () => undefined, restore: () => undefined },
    })(spec({ terminal: true, cwd: tmp('aom-pty-'), timeoutMs: 20 }));
    await until(() => f.killed.length > 0, 'the time limit');
    expect(f.killed).toEqual(['SIGTERM']);
    f.end({ signal: 'SIGTERM' });
    await p.done;
  });

  it('record folders left by a killed runner are removed at the next start; a running one is kept', () => {
    const cwd = tmp('aom-pty-');
    const old = join(cwd, 'login-old');
    const live = join(cwd, 'login-live');
    const other = join(cwd, 'keep-me');
    for (const d of [old, live, other]) mkdirSync(d);
    writeFileSync(join(old, 'screen'), 'sk-ant-oat01-secret');
    const t = Date.now() - 120_000;
    utimesSync(old, t / 1000, t / 1000);
    utimesSync(other, t / 1000, t / 1000);
    clearStaleRecords(cwd, 60_000);
    expect(readdirSync(cwd).sort()).toEqual(['keep-me', 'login-live']);
    clearStaleRecords(join(cwd, 'missing'), 60_000);
  });

  it('darwin terminal: kill ends script, and the folder is removed when the start itself fails', async () => {
    const cwd = tmp('aom-pty-');
    const f = fakeRun();
    const p = makeLoginSpawner({
      platform: 'darwin',
      run: f.run,
      modes: { save: () => undefined, restore: () => undefined },
    })(spec({ terminal: true, cwd }));
    p.kill();
    expect(f.killed).toEqual(['SIGTERM']);
    f.end({ signal: 'SIGTERM' });
    await p.done;
    const bad = join(cwd, 'bad');
    mkdirSync(bad);
    expect(() =>
      makeLoginSpawner({
        platform: 'darwin',
        run: () => {
          throw new Error('no script');
        },
        modes: { save: () => undefined, restore: () => undefined },
      })(spec({ terminal: true, cwd: bad })),
    ).toThrow('no script');
    expect(readdirSync(bad)).toEqual([]);
  });
});

describe('makeLoginSpawner: the shell script gives the command (SHELL under sudo is nologin)', () => {
  const NOLOGIN = '/usr/sbin/nologin';

  it('linux: script always gets SHELL=/bin/sh, the rest of the environment unchanged', async () => {
    const envs: Array<Record<string, string>> = [];
    for (const shell of [NOLOGIN, '/bin/bash', undefined]) {
      const f = fakeRun();
      const p = makeLoginSpawner({ platform: 'linux', run: f.run })(
        spec({ env: { KEEP_ME: 'yes', ...(shell ? { SHELL: shell } : {}) } }),
      );
      expect(f.calls[0]?.args).toEqual(LINUX_ARGV);
      envs.push(f.calls[0]?.options.env as Record<string, string>);
      f.end({ exitCode: 0 });
      await p.done;
    }
    for (const env of envs) {
      expect(env.SHELL).toBe('/bin/sh');
      expect(env.KEEP_ME).toBe('yes');
    }
    const { SHELL: _a, ...first } = envs[0] as Record<string, string>;
    const { SHELL: _b, ...second } = envs[1] as Record<string, string>;
    expect(first).toEqual(second);
  });

  it('darwin: the shell variable is passed on as it is', async () => {
    const f = fakeRun();
    const p = makeLoginSpawner({ platform: 'darwin', run: f.run })(spec({ env: { SHELL: NOLOGIN } }));
    const env = f.calls[0]?.options.env as Record<string, string>;
    expect(env.SHELL).toBe(NOLOGIN);
    f.end({ exitCode: 0 });
    await p.done;
  });

  const hasScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
  it.skipIf(!hasScript)(
    'linux, real spawner (skipped where script is missing): the command runs with SHELL=/usr/sbin/nologin',
    async () => {
      const p = makeLoginSpawner({ platform: 'linux' })({
        cmd: '/bin/echo',
        args: ['gw-login-marker'],
        pty: true,
        timeoutMs: 20_000,
        env: { SHELL: NOLOGIN },
      });
      expect(await p.done).toBe(0);
      expect(p.output()).toContain('gw-login-marker');
      expect(p.output()).not.toContain('This account is currently not available');
    },
  );
});
