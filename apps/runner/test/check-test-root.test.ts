import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import {
  bwrapArgs,
  CHECK_TEST_ROOT_NAME,
  checkTestRootInside,
  ServiceLauncher,
  TEST_ROOT_ENV,
} from '../src/runs/sandbox.ts';
import { CHECK_TMP_STALE_MS, removeStaleCheckTmps } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => vi.unstubAllEnvs());

const manager = (o: { root?: string; off?: boolean; warn?: (m: string) => void } = {}) =>
  new RunManager({
    paths: runnerPaths(o.root ?? tmp('ctr-root-')),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn: o.warn ?? (() => {}), error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: '/nonexistent-home',
    ...(o.off
      ? { launcher: new ServiceLauncher({ platform: 'darwin', probeNetns: async () => false }) }
      : {
          sandboxMode: () => ({ mode: 'required' as const, allowUnsandboxed: false }),
          launcher: new ServiceLauncher({
            platform: 'linux',
            probeBwrap: async () => true,
            probeNetns: async () => true,
          }),
        }),
  } as ConstructorParameters<typeof RunManager>[0]);

/** `--setenv K V` triples of the fd 3 block as a map. */
function setenvs(fd3: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fd3.length; i++)
    if (fd3[i] === '--setenv') {
      out[fd3[i + 1] as string] = fd3[i + 2] as string;
      i += 2;
    }
  return out;
}

/** `args` without the first occurrence of the three-element `--bind host inside`. */
function withoutBind(args: string[], host: string, inside: string): string[] {
  for (let i = 0; i + 2 < args.length; i++)
    if (args[i] === '--bind' && args[i + 1] === host && args[i + 2] === inside)
      return [...args.slice(0, i), ...args.slice(i + 3)];
  return args;
}

const binds = (args: string[]): string[][] =>
  args.flatMap((a, i) => (a === '--bind' ? [[args[i + 1] as string, args[i + 2] as string]] : []));

describe('unit runs get one private test root in the check sandbox', () => {
  it('a unit launch = the same launch without it plus exactly one bind; AOM_TEST_TMP goes over fd 3', async () => {
    const root = tmp('ctr-root-');
    const mgr = manager({ root });
    const wt = tmp('ctr-wt-');
    const base = {
      key: 'ctr-a',
      worktree: wt,
      argv: ['true'],
      network: 'none' as const,
      minimalHostEnv: true as const,
    };
    const plain = await mgr.checkLaunch(base);
    const unit = await mgr.checkLaunch({ ...base, testRoot: true });
    const host = join(unit.tmp, 'test-root');
    const inside = join(realpathSync(root), CHECK_TEST_ROOT_NAME);
    expect(unit.testRoot).toBe(inside);
    expect(plain.testRoot).toBeUndefined();
    expect(unit.args.length).toBe(plain.args.length + 3);
    expect(withoutBind(unit.args, host, inside)).toEqual(plain.args);
    expect(binds(unit.args).length).toBe(binds(plain.args).length + 1);
    // the folder lives in the check's own tmp (removed with it), private to the user
    const st = statSync(host);
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o777).toBe(0o700);
    expect(setenvs(unit.fdArgs)[TEST_ROOT_ENV]).toBe(inside);
    expect(setenvs(plain.fdArgs)).not.toHaveProperty(TEST_ROOT_ENV);
    // never in the host env or the command line's env
    expect(unit.env).not.toHaveProperty(TEST_ROOT_ENV);
  });

  it('without the (now redundant) minimalHostEnv flag the variable still goes over fd 3, not the host env', async () => {
    const l = await manager().checkLaunch({ key: 'ctr-b', worktree: tmp(), argv: ['true'], testRoot: true });
    expect(setenvs(l.fdArgs)[TEST_ROOT_ENV]).toBe(l.testRoot);
    expect(l.env).not.toHaveProperty(TEST_ROOT_ENV);
  });

  it('a reused key starts with an empty test root', async () => {
    const mgr = manager();
    const o = { key: 'ctr-same', worktree: tmp(), argv: ['true'], testRoot: true };
    const first = await mgr.checkLaunch(o);
    writeFileSync(join(first.tmp, 'test-root', 'left-over'), 'x');
    const second = await mgr.checkLaunch(o);
    expect(second.tmp).toBe(first.tmp);
    expect(existsSync(join(second.tmp, 'test-root', 'left-over'))).toBe(false);
  });

  it('a runner value of AOM_TEST_TMP never reaches a launch that has no test root', async () => {
    vi.stubEnv(TEST_ROOT_ENV, '/somewhere/else');
    const sandboxed = await manager().checkLaunch({ key: 'ctr-c', worktree: tmp(), argv: ['true'] });
    expect(sandboxed.env).not.toHaveProperty(TEST_ROOT_ENV);
    const off = await manager({ off: true }).checkLaunch({
      key: 'ctr-d',
      worktree: tmp(),
      argv: ['true'],
      testRoot: true,
    });
    expect(off.sandbox).toBe('off');
    expect(off.testRoot).toBeUndefined();
    expect(off.env).not.toHaveProperty(TEST_ROOT_ENV);
    expect(existsSync(join(off.tmp, 'test-root'))).toBe(false);
  });

  it('a symlinked runner data dir: no test root, one warning', async () => {
    const real = tmp('ctr-real-');
    const link = join(tmp('ctr-link-'), 'root');
    symlinkSync(real, link);
    const warn = vi.fn();
    const mgr = manager({ root: link, warn });
    for (let i = 0; i < 2; i++) {
      const l = await mgr.checkLaunch({ key: `ctr-e${i}`, worktree: tmp(), argv: ['true'], testRoot: true });
      expect(l.sandbox).toBe('sandboxed');
      expect(l.testRoot).toBeUndefined();
      expect(l.env).not.toHaveProperty(TEST_ROOT_ENV);
      expect(l.args.join('\0')).not.toContain(CHECK_TEST_ROOT_NAME);
    }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('test root'))).toHaveLength(1);
  });
});

describe('checkTestRootInside and the bwrap args', () => {
  it('names a mount point inside the masked runner root, only when it is a real masked directory', () => {
    const root = tmp('ctr-root-');
    expect(checkTestRootInside({ runnerRoot: root, realHome: '/nonexistent-home', systemMasks: [] })).toBe(
      join(realpathSync(root), CHECK_TEST_ROOT_NAME),
    );
    expect(
      checkTestRootInside({
        runnerRoot: join(root, 'missing'),
        realHome: '/nonexistent-home',
        systemMasks: [],
      }),
    ).toBeUndefined();
    const file = join(root, 'file');
    writeFileSync(file, '');
    expect(
      checkTestRootInside({ runnerRoot: file, realHome: '/nonexistent-home', systemMasks: [] }),
    ).toBeUndefined();
    const link = join(tmp(), 'link');
    symlinkSync(root, link);
    expect(
      checkTestRootInside({ runnerRoot: link, realHome: '/nonexistent-home', systemMasks: [] }),
    ).toBeUndefined();
  });

  it('testRoot adds exactly one --bind, after the worktree and cache binds; nothing else changes', () => {
    const root = tmp('ctr-root-');
    const spec = {
      runnerRoot: root,
      realHome: '/nonexistent-home',
      worktrees: [tmp('ctr-wt-')],
      cacheRoot: join(root, 'cache'),
      runTmp: tmp('ctr-run-'),
      systemMasks: [],
      network: 'none' as const,
    };
    const inside = join(realpathSync(root), CHECK_TEST_ROOT_NAME);
    const host = join(spec.runTmp, 'test-root');
    const without = bwrapArgs(spec);
    const withRoot = bwrapArgs({ ...spec, testRoot: { host, inside } });
    expect(withoutBind(withRoot, host, inside)).toEqual(without);
    const b = binds(withRoot);
    expect(b.length).toBe(binds(without).length + 1);
    const at = b.findIndex(([h]) => h === host);
    expect(b.findIndex(([h]) => h === spec.cacheRoot)).toBeLessThan(at);
    // the bind lies inside the tmpfs that masks the runner root
    const tmpfs = withRoot.indexOf('--tmpfs');
    expect(withRoot[tmpfs + 1]).toBe(realpathSync(root));
  });
});

describe('removeStaleCheckTmps', () => {
  const age = (p: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    utimesSync(p, t, t);
  };

  it('removes old check tmp dirs of ours; keeps young ones, links, files and other names', async () => {
    const root = tmp('ctr-agent-');
    const old = join(root, 'aom-check-abcd1234-u-ef');
    mkdirSync(join(old, 'test-root', 'bin-x'), { recursive: true });
    age(old, CHECK_TMP_STALE_MS + 60_000);
    const young = join(root, 'aom-check-young');
    mkdirSync(young);
    const other = join(root, 'aom-checkX');
    mkdirSync(other);
    age(other, CHECK_TMP_STALE_MS + 60_000);
    const agent = join(root, 'aom-0123456789');
    mkdirSync(agent);
    age(agent, CHECK_TMP_STALE_MS + 60_000);
    const file = join(root, 'aom-check-file');
    writeFileSync(file, '');
    age(file, CHECK_TMP_STALE_MS + 60_000);
    const target = tmp('ctr-target-');
    age(target, CHECK_TMP_STALE_MS + 60_000);
    const link = join(root, 'aom-check-link');
    symlinkSync(target, link);

    expect(await removeStaleCheckTmps(root)).toBe(1);
    expect(existsSync(old)).toBe(false);
    for (const p of [young, other, agent, file, target]) expect(existsSync(p)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('a missing root removes nothing and does not throw', async () => {
    expect(await removeStaleCheckTmps(join(tmp(), 'missing'))).toBe(0);
  });
});
