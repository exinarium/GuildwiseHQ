import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ROOT_ENV as RUNNER_TEST_ROOT_ENV } from '../src/runs/sandbox.ts';
import {
  ensureHomeTestRoot,
  HOME_TEST_DIR,
  homeTestRoot,
  legacyCacheRoot,
  makeHomeTemp,
  OWNER_FILE,
  removeHomeTempsOwnedBy,
  runOwnerPid,
  sandboxTestRoot,
  sweepLegacyCacheRoot,
  sweepStaleHomeTemps,
  sweepTestRoots,
  TEST_ROOT_ENV,
} from './tmp-root.ts';

const H = 3600_000;
let base = '';
let root = '';

const child = (name: string, owner?: string, ageH = 7): string => {
  const d = join(root, name);
  mkdirSync(d);
  writeFileSync(join(d, 'f.txt'), 'x');
  if (owner !== undefined) writeFileSync(join(d, OWNER_FILE), owner);
  const t = new Date(Date.now() - ageH * H);
  lutimesSync(d, t, t);
  return d;
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'hts'));
  root = join(base, 'root');
  mkdirSync(root, { mode: 0o700 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('sweepStaleHomeTemps', () => {
  it('removes old folders with no owner file, a dead owner or a garbage owner file', () => {
    const dead = spawnSync('true').pid as number;
    const a = child('a');
    const b = child('b', `${dead}\n`);
    const c = child('c', 'not a pid');
    sweepStaleHomeTemps(root);
    for (const d of [a, b, c]) expect(existsSync(d)).toBe(false);
  });

  it('keeps an old folder with a live owner and a young folder with no owner', () => {
    const live = child('live', `${process.pid}\n`);
    const young = child('young', undefined, 1);
    sweepStaleHomeTemps(root);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(young)).toBe(true);
  });

  it('does not follow a symlink or remove a file', () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const link = join(root, 'link');
    symlinkSync(outside, link);
    const t = new Date(Date.now() - 7 * H);
    lutimesSync(link, t, t);
    const file = join(root, 'plain.txt');
    writeFileSync(file, 'x');
    lutimesSync(file, t, t);
    sweepStaleHomeTemps(root);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(link)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it('does nothing when the root is a symlink', () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const old = join(real, 'old');
    mkdirSync(old);
    const t = new Date(Date.now() - 7 * H);
    lutimesSync(old, t, t);
    const link = join(base, 'rootlink');
    symlinkSync(real, link);
    sweepStaleHomeTemps(link);
    expect(existsSync(old)).toBe(true);
    expect(() => ensureHomeTestRoot(link)).toThrow();
  });

  it('does nothing when the root is missing', () => {
    expect(() => sweepStaleHomeTemps(join(base, 'missing'))).not.toThrow();
  });
});

describe('ensureHomeTestRoot and makeHomeTemp', () => {
  it('forces an existing folder to 0700', () => {
    chmodSync(root, 0o755);
    ensureHomeTestRoot(root);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  it('makes a 0700 folder with the owner pid file', () => {
    const d = makeHomeTemp('x-', root);
    expect(d.startsWith(join(root, 'x-'))).toBe(true);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(Number(readFileSync(join(d, OWNER_FILE), 'utf8'))).toBeGreaterThan(0);
  });
});

describe('removeHomeTempsOwnedBy', () => {
  it('removes only the folders owned by the given pid', () => {
    const mine = child('mine', '4242\n', 0);
    const other = child('other', '4243\n', 0);
    const none = child('none', undefined, 0);
    removeHomeTempsOwnedBy(4242, root);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(none)).toBe(true);
  });
});

describe('sweepLegacyCacheRoot', () => {
  const age = (p: string, hours: number) => {
    const t = new Date(Date.now() - hours * H);
    lutimesSync(p, t, t);
  };

  it('removes old folders with no or a dead owner and keeps young or live ones', () => {
    const dead = spawnSync('true').pid as number;
    const old = child('old');
    const gone = child('gone', `${dead}\n`);
    const young = child('young', undefined, 1);
    const live = child('live', `${process.pid}\n`);
    age(root, 7);
    sweepLegacyCacheRoot(root);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it('removes the root when it ends up empty and was idle for 6 h', () => {
    child('old');
    child('older', undefined, 30);
    age(root, 7);
    sweepLegacyCacheRoot(root);
    expect(existsSync(root)).toBe(false);
  });

  it('keeps an empty root that changed recently', () => {
    child('old');
    sweepLegacyCacheRoot(root);
    expect(existsSync(join(root, 'old'))).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  it('does nothing when the root is a symlink, and never touches what is beside the root', () => {
    const beside = join(base, 'beside');
    mkdirSync(beside);
    age(beside, 30);
    const old = child('old');
    age(root, 7);
    const link = join(base, 'rootlink');
    symlinkSync(root, link);
    sweepLegacyCacheRoot(link);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(link)).toBe(true);
    sweepLegacyCacheRoot(root);
    expect(existsSync(beside)).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  it('does nothing when the root is missing or a file', () => {
    expect(() => sweepLegacyCacheRoot(join(base, 'missing'))).not.toThrow();
    const file = join(base, 'file');
    writeFileSync(file, 'x');
    age(file, 7);
    sweepLegacyCacheRoot(file);
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  // spelled in parts so that this file does not name the old folder itself
  const OLD = ['aom', 'runner', 'tests'].join('-');

  it('points at the old folder under ~/.cache of the account home', () => {
    expect(legacyCacheRoot()).toBe(join(userInfo().homedir, '.cache', OLD));
  });

  it('no test file makes folders in the old cache root any more (only tmp-root.ts names it, to sweep it)', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.[cm]?[jt]s$/.test(f));
    const naming = files.filter((f) => readFileSync(join(dir, f), 'utf8').includes(OLD));
    expect(naming).toEqual(['tmp-root.ts']);
  });
});

describe('the test root: $AOM_TEST_TMP, else the home default', () => {
  // spelled in parts so that this file does not name the home default itself
  const HOME_DIR = ['.aom', 'test'].join('-');
  const homeDefault = () => join(userInfo().homedir, HOME_DIR);

  afterEach(() => vi.unstubAllEnvs());

  it('an absolute value is the root (trailing slashes dropped); unset, empty and relative values give the default', () => {
    expect(homeTestRoot({ [TEST_ROOT_ENV]: '/x/y/' })).toBe('/x/y');
    expect(sandboxTestRoot({ [TEST_ROOT_ENV]: '/x/y' })).toBe('/x/y');
    for (const env of [
      {},
      { [TEST_ROOT_ENV]: '' },
      { [TEST_ROOT_ENV]: 'rel/dir' },
      { [TEST_ROOT_ENV]: '/' },
    ]) {
      expect(sandboxTestRoot(env)).toBeUndefined();
      expect(homeTestRoot(env)).toBe(homeDefault());
    }
    expect(HOME_TEST_DIR).toBe(HOME_DIR);
  });

  it('the variable is the one the runner sets in the check sandbox', () => {
    expect(TEST_ROOT_ENV).toBe(RUNNER_TEST_ROOT_ENV);
  });

  it('with the variable set, makeHomeTemp, the owner sweep and the stale sweep act under it, never in the home', () => {
    const sandboxRoot = join(base, 'sandbox-root');
    vi.stubEnv(TEST_ROOT_ENV, sandboxRoot);
    expect(homeTestRoot()).toBe(sandboxRoot);
    const d = makeHomeTemp('x-');
    expect(d.startsWith(join(sandboxRoot, 'x-'))).toBe(true);
    expect(statSync(sandboxRoot).mode & 0o777).toBe(0o700);
    expect(Number(readFileSync(join(d, OWNER_FILE), 'utf8'))).toBe(runOwnerPid());
    removeHomeTempsOwnedBy(runOwnerPid());
    expect(existsSync(d)).toBe(false);
    const stale = join(sandboxRoot, 'stale');
    mkdirSync(stale);
    const t = new Date(Date.now() - 7 * H);
    lutimesSync(stale, t, t);
    sweepStaleHomeTemps();
    expect(existsSync(stale)).toBe(false);
  });

  it('sweepTestRoots: the legacy folder is swept only when the variable is unset', () => {
    const legacy = join(base, 'legacy');
    mkdirSync(legacy);
    const oldLegacy = join(legacy, 'old');
    mkdirSync(oldLegacy);
    const t = new Date(Date.now() - 7 * H);
    lutimesSync(oldLegacy, t, t);
    const oldRoot = child('old-root');

    sweepTestRoots({ [TEST_ROOT_ENV]: root }, legacy);
    expect(existsSync(oldRoot)).toBe(false);
    expect(existsSync(oldLegacy)).toBe(true);

    // unset: the legacy folder goes through the same sweep (root given, so the real home is never touched)
    sweepTestRoots({}, legacy, root);
    expect(existsSync(oldLegacy)).toBe(false);
  });

  it('no test file names the home default (only tmp-root.ts chooses the root)', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.[cm]?[jt]s$/.test(f));
    const naming = files.filter((f) => readFileSync(join(dir, f), 'utf8').includes(HOME_DIR));
    expect(naming).toEqual(['tmp-root.ts']);
  });
});
