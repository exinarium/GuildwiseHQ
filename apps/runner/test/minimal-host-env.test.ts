import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { IntegrationSuiteSchema } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capture, type LaunchOptions, runHandoffChecks } from '../src/checks/run.ts';
import { type CiJobsInput, runCiJobs } from '../src/ci/run-jobs.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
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

  it('checkLaunch without the flag is unchanged: full scrubbed env, no fdArgs', async () => {
    vi.stubEnv('RUNNER_ONLY', 'x');
    const l = await sandboxed().checkLaunch({ key: 'k', worktree: tmp(), argv: ['true'] });
    expect(l.fdArgs).toBeUndefined();
    expect(l.args[0]).not.toBe('--args');
    expect(l.env.RUNNER_ONLY).toBe('x');
  });

  it('a CI job: glibc variables never reach the host env or the sandbox; ordinary ones do, inside only', async () => {
    // the runner's own environment must not add the names under test (the inner env keeps it as today)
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
