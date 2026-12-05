import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureHomeTestRoot,
  makeHomeTemp,
  OWNER_FILE,
  removeHomeTempsOwnedBy,
  sweepStaleHomeTemps,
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
