import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { IntegrationSuiteSchema } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegressionUnits } from '../src/checks/regression-units.ts';
import { capture, type LaunchOptions, runHandoffChecks, withExtraEnv } from '../src/checks/run.ts';
import { type CiJobsInput, runCiJobs } from '../src/ci/run-jobs.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher, sandboxHostEnv } from '../src/runs/sandbox.ts';
import { prepareWorktree } from '../src/toolchain/prepare-worktree.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => vi.unstubAllEnvs());

const GLIBC = ['GLIBC_TUNABLES', 'GCONV_PATH', 'LOCPATH', 'MALLOC_ARENA_MAX'];
const HOST_KEYS = ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR'];

/** A manager that believes bwrap works (no real bubblewrap in unit tests). */
const sandboxed = (pathDirs: string[] = []) =>
  new RunManager({
    paths: runnerPaths(tmp()),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: '/nonexistent-home',
    pathDirs: () => pathDirs,
    toolchainEnv: () => ({ DOTNET_ROOT: '/opt/dotnet' }),
    sandboxMode: () => ({ mode: 'required' as const, allowUnsandboxed: false }),
    launcher: new ServiceLauncher({
      platform: 'linux',
      probeBwrap: async () => true,
      probeNetns: async () => true,
    }),
  } as ConstructorParameters<typeof RunManager>[0]);

interface Spawned {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  fd3: string[];
}

/** A fake spawn that records the call and the bytes written to fd 3, then exits 0. */
function fakeSpawn(spawned: Spawned[]): typeof nodeSpawn {
  return ((cmd: string, args: string[], opts: { env: Record<string, string> }) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const fd3 = new PassThrough();
    const chunks: Buffer[] = [];
    fd3.on('data', (c: Buffer) => chunks.push(c));
    const rec: Spawned = { cmd, args, env: opts.env, fd3: [] };
    spawned.push(rec);
    fd3.on('end', () => {
      rec.fd3 = Buffer.concat(chunks).toString('utf8').split('\0').slice(0, -1);
    });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdio = [null, child.stdout, child.stderr, fd3];
    child.pid = undefined;
    child.kill = () => true;
    setImmediate(() => child.emit('close', 0, null));
    return child;
  }) as unknown as typeof nodeSpawn;
}

/** `--setenv K V` triples of the fd 3 block as a map. */
function setenvs(fd3: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fd3.length; i++)
    if (fd3[i] === '--setenv') {
      out[fd3[i + 1] as string] = fd3[i + 2] as string;
      i += 2;
    }
  return out;
}

const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mhe-'));
  const c = join(dir, 'checkout');
  mkdirSync(c);
  return { dir, c };
};

describe('minimal host environment of the bwrap process', () => {
  it('checkLaunch: host env is exactly the five variables; the sandbox env goes over fd 3, not argv', async () => {
    vi.stubEnv('GLIBC_TUNABLES', 'glibc.malloc.check=3');
    vi.stubEnv('RUNNER_ONLY', 'x');
    const bin = tmp('mhe-bin-');
    const l = await sandboxed([bin]).checkLaunch({
      key: 'k',
      worktree: tmp(),
      argv: ['true'],
      extraEnv: { FOO: 'bar-value' },
      minimalHostEnv: true,
    });
    expect(Object.keys(l.env).sort()).toEqual(HOST_KEYS);
    expect(l.env.LANG).toBe('C.UTF-8');
    expect(l.env.LC_ALL).toBe('C.UTF-8');
    expect(l.env.PATH?.split(':')).toContain(bin);
    expect(l.env.TMPDIR).toBe(l.tmp);
    expect(l.args.slice(0, 2)).toEqual(['--args', '3']);
    expect(l.args).not.toContain('bar-value');
    expect(l.fdArgs?.[0]).toBe('--clearenv');
    expect(setenvs(l.fdArgs ?? [])).toMatchObject({ FOO: 'bar-value', HOME: '/tmp/home', NO_COLOR: '1' });
  });

  it('checkLaunch refuses a NUL byte in a value, and a NUL or "=" in a name (no bwrap option injection over fd 3)', async () => {
    const mgr = sandboxed();
    const cases: Record<string, string>[] = [
      { FOO: 'x\x00--bind\x00/home\x00/h\x00--chmod\x00777\x00/h' },
      { 'A\x00--bind': 'v' },
      { 'A=B': 'v' },
    ];
    for (const extraEnv of cases)
      await expect(
        mgr.checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'], extraEnv, minimalHostEnv: true }),
      ).rejects.toThrow(/cannot be passed to the sandbox/);
  });

  it('a CI job whose variable carries a NUL and --bind errors and spawns nothing', async () => {
    const mgr = sandboxed();
    const { dir, c } = checkout();
    const spawned: Spawned[] = [];
    const r = await runCiJobs({
      runId: '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11',
      checkout: c,
      definition: {
        version: 1,
        repo: 'acme/web',
        jobs: [
          {
            name: 'j',
            services: [],
            secrets: [],
            env: { FOO: 'x\x00--bind\x00/home\x00/h' },
            steps: [{ name: 's', run: 'true' }],
          },
        ],
      },
      env: () => ({ CI: 'true' }),
      secretsFor: () => ({ env: {}, report: [] }),
      services: { up: async () => ({ env: {}, forwards: [], report: [], down: async () => {} }) },
      launch: (argv: string[], key: string, o: Parameters<CiJobsInput['launch']>[2]) =>
        mgr.checkLaunch({
          key,
          worktree: c,
          argv,
          network: 'none',
          extraEnv: o.extraEnv,
          services: o.services,
          requireSandbox: true,
          minimalHostEnv: true,
        }),
      logDir: join(dir, 'logs'),
      spawnImpl: fakeSpawn(spawned),
    } as unknown as Parameters<typeof runCiJobs>[0]);
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.logTail.join('\n')).toContain('could not run here');
    expect(spawned).toHaveLength(0);
  });

  it('checkLaunch without the flag is minimal too (the default)', async () => {
    vi.stubEnv('RUNNER_ONLY', 'x');
    const l = await sandboxed().checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'] });
    expect(l.fdArgs?.[0]).toBe('--clearenv');
    expect(l.args.slice(0, 2)).toEqual(['--args', '3']);
    expect(Object.keys(l.env).sort()).toEqual(HOST_KEYS);
    expect(l.env).not.toHaveProperty('RUNNER_ONLY');
    // inside the box only named variables come from the runner's environment: an unknown one does not
    expect(setenvs(l.fdArgs ?? [])).not.toHaveProperty('RUNNER_ONLY');
  });

  it('a CI job: glibc variables never reach the host env or the sandbox; ordinary ones do, inside only', async () => {
    // the runner's own environment must not add the names under test (the inner env is an allow-list, so none of them can come from here)
    for (const k of GLIBC) vi.stubEnv(k, undefined);
    vi.stubEnv('RUNNER_ONLY', 'x');
    const mgr = sandboxed();
    const { dir, c } = checkout();
    const spawned: Spawned[] = [];
    const r = await runCiJobs({
      runId: '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11',
      checkout: c,
      definition: {
        version: 1,
        repo: 'acme/web',
        jobs: [
          {
            name: 'j',
            services: [],
            secrets: ['API_TOKEN'],
            env: { FOO: 'bar', GLIBC_TUNABLES: 'x', GCONV_PATH: '/x' },
            steps: [{ name: 's', run: 'true', env: { STEP_VAR: 's', LOCPATH: '/x', MALLOC_ARENA_MAX: '1' } }],
          },
        ],
      },
      env: () => ({ CI: 'true' }),
      secretsFor: () => ({ env: { API_TOKEN: 'sek-ret-value' }, report: [] }),
      services: { up: async () => ({ env: {}, forwards: [], report: [], down: async () => {} }) },
      launch: (argv: string[], key: string, o: Parameters<CiJobsInput['launch']>[2]) =>
        mgr.checkLaunch({
          key,
          worktree: c,
          argv,
          network: 'none',
          extraEnv: o.extraEnv,
          services: o.services,
          requireSandbox: true,
          minimalHostEnv: true,
        }),
      logDir: join(dir, 'logs'),
      spawnImpl: fakeSpawn(spawned),
    } as unknown as Parameters<typeof runCiJobs>[0]);
    expect(r[0]?.status).toBe('passed');
    const s = spawned.find((x) => x.cmd !== undefined) as Spawned;
    const inner = setenvs(s.fd3);
    for (const k of GLIBC) {
      expect(s.env).not.toHaveProperty(k);
      expect(inner).not.toHaveProperty(k);
      expect(s.args).not.toContain(k);
    }
    expect(r[0]?.logTail.join('\n')).toContain('GLIBC_TUNABLES');
    expect(Object.keys(s.env).sort()).toEqual(HOST_KEYS);
    expect(s.env.LANG).toBe('C.UTF-8');
    expect(s.env.LC_ALL).toBe('C.UTF-8');
    expect(s.args.slice(0, 2)).toEqual(['--args', '3']);
    expect(inner).toMatchObject({ FOO: 'bar', STEP_VAR: 's', CI: 'true', API_TOKEN: 'sek-ret-value' });
    for (const v of ['bar', 'sek-ret-value', 'RUNNER_ONLY']) expect(s.args.join('\0')).not.toContain(v);
    for (const k of ['FOO', 'STEP_VAR', 'API_TOKEN', 'RUNNER_ONLY']) expect(s.env).not.toHaveProperty(k);
  });

  it('a handoff check and a unit run: same minimal host env; AOM_TEST_RUN_ID moves into fd 3', async () => {
    vi.stubEnv('GLIBC_TUNABLES', 'glibc.malloc.check=3');
    vi.stubEnv('RUNNER_ONLY', 'x');
    const mgr = sandboxed();
    const wt = tmp('mhe-wt-');
    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src/a.ts'), 'x\n');
    const spawned: Spawned[] = [];
    const suite = (kind: 'check' | 'unit') =>
      IntegrationSuiteSchema.parse({
        name: kind === 'check' ? 'lint' : 'units',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        kind,
        cmd: ['sh', '-c', 'exit 0'],
        ...(kind === 'unit' ? { cwd: '.', handoffCmd: ['sh', '-c', 'exit 0 #', '{files}'] } : {}),
      });
    await runHandoffChecks({
      worktree: wt,
      logDir: join(tmp('mhe-log-'), 'checks'),
      changedPaths: ['src/a.ts'],
      headSha: 'abcdef1234567890',
      suites: [suite('check')],
      units: [suite('unit')],
      launch: (argv: string[], key: string, o: LaunchOptions) =>
        mgr.checkLaunch({
          key,
          worktree: wt,
          argv,
          network: 'none',
          minimalHostEnv: true,
          ...(o.unit ? { runId: 'run-1' } : {}),
        }),
      spawnImpl: fakeSpawn(spawned),
    } as unknown as Parameters<typeof runHandoffChecks>[0]);
    expect(spawned.length).toBeGreaterThan(0);
    for (const s of spawned) {
      expect(Object.keys(s.env).sort()).toEqual(HOST_KEYS);
      expect(s.args.slice(0, 2)).toEqual(['--args', '3']);
      const inner = setenvs(s.fd3);
      expect(inner).toMatchObject({ NO_COLOR: '1', pnpm_config_offline: 'true', HOME: '/tmp/home' });
    }
    expect(spawned.some((s) => setenvs(s.fd3).AOM_TEST_RUN_ID === 'run-1')).toBe(true);
  });

  it('capture without fdArgs spawns with three stdio entries (other callers unchanged)', async () => {
    let stdio: unknown;
    const spy = ((_c: string, _a: string[], o: { stdio: unknown }) => {
      stdio = o.stdio;
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => child.emit('close', 0, null));
      return child;
    }) as unknown as typeof nodeSpawn;
    await capture({ cmd: 'x', args: [], env: {} }, tmp(), 5000, undefined, spy);
    expect(stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('capture survives an EPIPE on fd 3 (bwrap exited early)', async () => {
    const fd3 = new PassThrough();
    const spy = (() => {
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdio = [null, child.stdout, child.stderr, fd3];
      child.kill = () => true;
      setImmediate(() => {
        fd3.emit('error', new Error('write EPIPE'));
        child.emit('close', 1, null);
      });
      return child;
    }) as unknown as typeof nodeSpawn;
    const r = await capture(
      { cmd: 'x', args: [], env: {}, fdArgs: ['--clearenv'] },
      tmp(),
      5000,
      undefined,
      spy,
    );
    expect(r.exitCode).toBe(1);
  });
});

const GLIBC_UNSECURE = ['NLSPATH', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'TZDIR', 'GETCONF_DIR'];
const MARKERS = [
  'FOO_SECRET',
  'GWP_FAKE_API_TOKEN',
  'RUNNER_ONLY',
  'LD_PRELOAD',
  'NODE_OPTIONS',
  'GLIBC_TUNABLES',
  'MALLOC_ARENA_MAX',
  ...GLIBC_UNSECURE,
];
function stubMarkers(): void {
  vi.stubEnv('FOO_SECRET', '1');
  vi.stubEnv('GWP_FAKE_API_TOKEN', 'fake-marker');
  vi.stubEnv('RUNNER_ONLY', 'x');
  vi.stubEnv('LD_PRELOAD', 'libnone-test.so');
  vi.stubEnv('NODE_OPTIONS', '--require=/x.js');
  vi.stubEnv('GLIBC_TUNABLES', 'glibc.malloc.check=0');
  vi.stubEnv('MALLOC_ARENA_MAX', '2');
  for (const k of GLIBC_UNSECURE) vi.stubEnv(k, '/x');
  // what a sandboxed launch really takes from the host, by name
  vi.stubEnv('LANG', 'en_US.UTF-8');
  vi.stubEnv('HTTPS_PROXY', 'http://proxy.test:3128');
  vi.stubEnv('JAVA_HOME', '/opt/jdk');
}
function expectMinimal(s: Spawned): void {
  expect(Object.keys(s.env).sort()).toEqual(HOST_KEYS);
  for (const k of MARKERS) expect(s.env).not.toHaveProperty(k);
  expect(s.args.slice(0, 2)).toEqual(['--args', '3']);
  expect(s.args.join('\0')).not.toContain('fake-marker');
  // inside the box too: an allow-list, not a copy of the runner's environment
  const inner = setenvs(s.fd3);
  for (const k of MARKERS) expect(inner).not.toHaveProperty(k);
  expect(inner).toMatchObject({
    LANG: 'en_US.UTF-8',
    HTTPS_PROXY: 'http://proxy.test:3128',
    JAVA_HOME: '/opt/jdk',
    DOTNET_ROOT: '/opt/dotnet',
  });
  expect(inner.PATH).toBeTruthy();
}

describe('every sandboxed launch has the minimal host env (GWP-107)', () => {
  it('withExtraEnv: unsandboxed merges into env, sandboxed appends to fd 3', () => {
    const plain = withExtraEnv({ cmd: 'x', args: [], env: { A: '1' } }, { B: '2' });
    expect(plain.env).toEqual({ A: '1', B: '2' });
    const box = withExtraEnv({ cmd: 'x', args: [], env: { H: '1' }, fdArgs: ['--clearenv'] }, { B: '2' });
    expect(box.env).toEqual({ H: '1' });
    expect(box.fdArgs).toEqual(['--clearenv', '--setenv', 'B', '2']);
    expect(() => withExtraEnv({ cmd: 'x', args: [], env: {}, fdArgs: [] }, { B: 'a\0b' })).toThrow(
      /cannot be passed to the sandbox/,
    );
  });

  it('worktree preparation installs: host env minimal; CI and trust-lockfile variables are inside the box', async () => {
    stubMarkers();
    const mgr = sandboxed([tmp('mhe-bin-')]);
    const wt = tmp('mhe-prep-');
    const spawned: Spawned[] = [];
    const run = (trustLockfile?: boolean) =>
      prepareWorktree({
        worktree: wt,
        launch: (argv: string[], key: string) =>
          mgr.checkLaunch({ key, worktree: wt, argv, network: 'none' }),
        stacks: () => [{ id: 'node', steps: [{ name: 'pnpm install', cmd: 'pnpm', args: ['install'] }] }],
        spawnImpl: fakeSpawn(spawned),
        platform: 'linux',
        ...(trustLockfile === undefined ? {} : { trustLockfile }),
      } as never);
    await run();
    await run(false);
    expect(spawned).toHaveLength(2);
    for (const s of spawned) {
      expectMinimal(s);
      expect(setenvs(s.fd3)).toMatchObject({ CI: 'true', pnpm_config_offline: 'true', HOME: '/tmp/home' });
    }
    expect(setenvs(spawned[0]?.fd3 ?? []).pnpm_config_trust_lockfile).toBe('true');
    expect(setenvs(spawned[1]?.fd3 ?? [])).not.toHaveProperty('pnpm_config_trust_lockfile');
  });

  it('regression units: host env minimal; the check env is inside the box', async () => {
    stubMarkers();
    const mgr = sandboxed();
    const wt = tmp('mhe-reg-');
    const spawned: Spawned[] = [];
    const reg = new RegressionUnits({
      suites: [
        IntegrationSuiteSchema.parse({
          name: 'units',
          repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
          kind: 'unit',
          cmd: ['sh', '-c', 'exit 0'],
          cwd: '.',
        }),
      ],
      worktree: wt,
      logDir: tmp('mhe-reglog-'),
      launch: (argv: string[], key: string) => mgr.checkLaunch({ key, worktree: wt, argv, network: 'host' }),
      report: async () => {},
      spawnImpl: fakeSpawn(spawned),
    } as never);
    await reg.start();
    expect(spawned.length).toBeGreaterThan(0);
    for (const s of spawned) {
      expectMinimal(s);
      expect(setenvs(s.fd3)).toMatchObject({ NO_COLOR: '1', pnpm_config_offline: 'true', HOME: '/tmp/home' });
    }
  });

  const runEnv = () => ({ envId: 'abcdef0123456789', sources: [{ path: tmp('mhe-src-') }] });
  const launchOf = (mgr: RunManager, extra: Record<string, string>, service?: string) =>
    (
      mgr as unknown as {
        launch: (
          e: unknown,
          a: string[],
          x: Record<string, string>,
          o: unknown,
        ) => Promise<{
          cmd: string;
          args: string[];
          env: Record<string, string>;
          fdArgs?: string[];
        }>;
      }
    ).launch(runEnv(), ['node', 'x.js'], extra, { docker: false, ...(service ? { service } : {}) });

  it('run step and service launch: host env minimal, the own variables only in fd 3', async () => {
    stubMarkers();
    const mgr = sandboxed([tmp('mhe-bin-')]);
    (mgr as unknown as { launcher: ServiceLauncher }).launcher = new ServiceLauncher({
      platform: 'linux',
      probeBwrap: async () => true,
      probeNetns: async () => true,
      probeScope: async () => false,
    });
    const l = await launchOf(mgr, { MY_VAR: '1', SVC_SECRET: 'fake-marker', PORT: '43001' });
    expect(Object.keys(l.env).sort()).toEqual(HOST_KEYS);
    for (const k of [...MARKERS, 'MY_VAR', 'SVC_SECRET', 'PORT']) expect(l.env).not.toHaveProperty(k);
    expect(l.args.slice(0, 2)).toEqual(['--args', '3']);
    expect(l.args.join('\0')).not.toContain('fake-marker');
    expect(l.fdArgs?.[0]).toBe('--clearenv');
    expect(setenvs(l.fdArgs ?? [])).toMatchObject({
      MY_VAR: '1',
      SVC_SECRET: 'fake-marker',
      PORT: '43001',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      HTTPS_PROXY: 'http://proxy.test:3128',
      JAVA_HOME: '/opt/jdk',
      DOTNET_ROOT: '/opt/dotnet',
    });
    for (const k of MARKERS) expect(setenvs(l.fdArgs ?? [])).not.toHaveProperty(k);
  });

  it('scoped service: bus variables go to systemd-run only, bwrap still reads fd 3', async () => {
    stubMarkers();
    vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1');
    const mgr = sandboxed();
    (mgr as unknown as { launcher: ServiceLauncher }).launcher = new ServiceLauncher({
      platform: 'linux',
      probeBwrap: async () => true,
      probeNetns: async () => true,
      probeScope: async () => true,
    });
    const l = await launchOf(mgr, { PORT: '43001' }, 'web');
    expect(l.cmd).toBe('systemd-run');
    const joined = l.args.join(' ');
    expect(joined).toContain('env -u XDG_RUNTIME_DIR');
    expect(joined).toContain('bwrap --args 3');
    for (const k of MARKERS) expect(l.env).not.toHaveProperty(k);
    expect(l.env.XDG_RUNTIME_DIR).toBe('/run/user/1');
    expect(l.fdArgs?.[0]).toBe('--clearenv');
    expect(setenvs(l.fdArgs ?? [])).not.toHaveProperty('XDG_RUNTIME_DIR');
  });
});

describe('sandboxHostEnv', () => {
  it('passes named variables only; a secret-looking toolchain root is left out; the toolchain env wins', () => {
    const env = sandboxHostEnv(
      {
        PATH: '/usr/bin',
        LANG: 'C',
        HTTP_PROXY: 'http://p:1',
        USER: 'u',
        JAVA_HOME: '/opt/jdk',
        GOPATH: 'ghp_0123456789abcdef0123456789abcdef0123',
        DOTNET_ROOT: '/host/dotnet',
        LD_PRELOAD: 'x.so',
        NODE_OPTIONS: '--require=/x.js',
        FOO_SECRET: '1',
        UNKNOWN_VAR: 'y',
      },
      { DOTNET_ROOT: '/reg/dotnet' },
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      LANG: 'C',
      HTTP_PROXY: 'http://p:1',
      USER: 'u',
      JAVA_HOME: '/opt/jdk',
      DOTNET_ROOT: '/reg/dotnet',
    });
  });
});
