import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MergeCheckConfigSchema, RunnerConfigSchema } from '../src/config.ts';
import { BOX_BIN, type BoxSpec, boxArgs, boxEnv, boxToolchains } from '../src/merge-check/box.ts';
import { resolveLimits } from '../src/merge-check/limits.ts';
import { mergeCheckToolchains } from '../src/merge-check/main.ts';
import { toolchainHash } from '../src/toolchain/registry.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const forbidden = (root: string) => ({
  realHome: join(root, 'home'),
  dataDir: join(root, 'data'),
  allowedInData: [join(root, 'data/merge-check/jobs/j'), join(root, 'data/cache')],
  extra: [join(root, 'data/merge-check/sock')],
});

const spec = (root: string, over: Partial<BoxSpec> = {}): BoxSpec => ({
  boxDir: join(root, 'data/merge-check/jobs/j/box'),
  checkout: join(root, 'data/merge-check/jobs/j/checkout'),
  gitEntries: [],
  toolchainDirs: [],
  cacheRoot: join(root, 'data/cache'),
  mode: 'suite',
  programs: [],
  tmpfsMb: 1024,
  cwd: '.',
  ...over,
});

describe('boxToolchains', () => {
  const all = () => true;

  it('binds the bin and read folders and puts the bin folders on PATH', () => {
    const tc = boxToolchains(
      {
        pathDirs: ['/opt/node/bin', '/r/home/.local/share/tools/pnpm/bin'],
        readDirs: ['/opt/node/bin', '/opt/node/lib', '/r/home/.local/share/tools/pnpm/bin'],
        env: { DOTNET_ROOT: '/opt/dotnet' },
      },
      forbidden('/r'),
      all,
    );
    expect(tc.toolchainDirs).toEqual([
      '/opt/node/bin',
      '/r/home/.local/share/tools/pnpm/bin',
      '/opt/node/lib',
    ]);
    expect(tc.pathDirs).toEqual(['/opt/node/bin', '/r/home/.local/share/tools/pnpm/bin']);
    expect(tc.env).toEqual({ DOTNET_ROOT: '/opt/dotnet' });
    expect(tc.refused).toEqual([]);
  });

  it('leaves out a folder the box may not show and a missing folder, and names the refused ones', () => {
    const tc = boxToolchains(
      {
        pathDirs: ['/opt/node/bin', '/r/home/.ssh', '/r/data/secrets', '/gone/bin'],
        readDirs: ['/r/home', '/r/data/merge-check/sock'],
        env: {},
      },
      forbidden('/r'),
      (p) => p !== '/gone/bin',
    );
    expect(tc.toolchainDirs).toEqual(['/opt/node/bin']);
    expect(tc.pathDirs).toEqual(['/opt/node/bin']);
    expect(tc.refused).toEqual(['/r/home/.ssh', '/r/data/secrets', '/r/home', '/r/data/merge-check/sock']);
  });

  it('the box binds the toolchain folders read-only and its PATH and env carry them', () => {
    const tc = boxToolchains(
      {
        pathDirs: ['/opt/node/bin'],
        readDirs: ['/opt/node/lib'],
        env: { DOTNET_ROOT: '/opt/dotnet', HOME: '/x' },
      },
      forbidden('/r'),
      all,
    );
    const a = boxArgs(spec('/r', { toolchainDirs: tc.toolchainDirs }), (() => ({
      isSymbolicLink: () => true,
    })) as never).join(' ');
    expect(a).toContain('--ro-bind /opt/node/bin /opt/node/bin');
    expect(a).toContain('--ro-bind /opt/node/lib /opt/node/lib');
    expect(a).not.toContain('--bind /opt/node');
    const env = boxEnv({
      pathDirs: tc.pathDirs,
      toolchainEnv: tc.env,
      cacheEnv: {},
      offline: {},
      host: {},
    });
    expect(env.PATH?.split(':').slice(0, 3)).toEqual([BOX_BIN, '/opt/node/bin', '/usr/local/bin']);
    expect(env.DOTNET_ROOT).toBe('/opt/dotnet');
    // a toolchain variable never replaces the box's own
    expect(env.HOME).toBe('/tmp/home');
  });
});

describe('mergeCheckToolchains', () => {
  const tool = (root: string, name: string) => {
    const bin = join(root, 'tools', name, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), '#!/bin/sh\n');
    chmodSync(join(bin, name), 0o755);
    return bin;
  };
  const config = (toolchainPaths: string[] = []) =>
    ({ runtimes: { 'claude-code': { toolchainPaths } } }) as never;

  it('gives the box a DevOps toolchain only once the owner pinned it', () => {
    const root = tmp();
    const data = join(root, 'data');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const bin = tool(root, 'gox');
    let pins: string[] = [];
    const reg = mergeCheckToolchains({
      dataDir: data,
      config: config(),
      home,
      policy: () => ({ toolchainPins: pins }),
    });
    const e = reg.add({ name: 'gox', bin: [bin] });
    expect(reg.resolve().pathDirs).not.toContain(bin);
    pins = [toolchainHash(e)];
    expect(reg.resolve().pathDirs).toContain(bin);
  });

  it('an unreadable policy pins nothing', () => {
    const root = tmp();
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const bin = tool(root, 'gox');
    const reg = mergeCheckToolchains({
      dataDir: join(root, 'data'),
      config: config(),
      home,
      policy: () => {
        throw new Error('broken');
      },
    });
    reg.add({ name: 'gox', bin: [bin] });
    expect(reg.resolve().pathDirs).not.toContain(bin);
  });

  it('never puts the DevOps tool prefix on PATH, and reads the configured toolchainPaths', () => {
    const root = tmp();
    const data = join(root, 'data');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const extra = join(root, 'sdk');
    mkdirSync(extra, { recursive: true });
    const reg = mergeCheckToolchains({
      dataDir: data,
      config: config([extra]),
      home,
      policy: () => ({ toolchainPins: [] }),
    });
    expect(reg.treeOk?.(join(data, 'devops-tools', 'bin'))).toBe(false);
    expect(reg.treeOk?.('/opt/node/bin')).toBe(true);
    expect(reg.resolve().readDirs).toContain(extra);
  });
});

describe('the mergeCheck config block', () => {
  const base = { serverUrl: 'http://x', workstationId: 'w', runnerToken: 'aomr_t' };

  it('is optional and typed, and its values reach the limits', () => {
    expect(RunnerConfigSchema.parse(base).mergeCheck).toBeUndefined();
    const c = RunnerConfigSchema.parse({
      ...base,
      mergeCheck: { cpus: 2, memoryMb: 4096, jobMinutes: 30, pids: 1000, tmpfsMb: 256, concurrency: 2 },
    });
    expect(resolveLimits(c.mergeCheck, { cpus: 4, memoryMb: 8192 })).toEqual({
      cpus: 2,
      memoryMb: 4096,
      jobMinutes: 30,
      pids: 1000,
      tmpfsMb: 256,
      concurrency: 2,
    });
  });

  it('refuses bad values', () => {
    for (const bad of [
      { cpus: 0 },
      { cpus: 1.5 },
      { memoryMb: -1 },
      { jobMinutes: 24 * 60 + 1 },
      { concurrency: 3 },
      { pids: 'many' },
    ])
      expect(MergeCheckConfigSchema.safeParse(bad).success).toBe(false);
  });
});
