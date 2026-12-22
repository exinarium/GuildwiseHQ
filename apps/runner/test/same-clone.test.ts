import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sameClonePath } from '../src/shifts/quarantine.ts';
import { cleanupTmp, tmp } from './helpers.ts';

// GWP-511: a clone quarantine record holds a resolved path; the clone is found through the repository roots as written.

cleanupTmp();

function clones() {
  const root = realpathSync(tmp('same-clone-'));
  const r = join(root, 'r');
  const r2 = join(root, 'r2');
  mkdirSync(join(r, '.git'), { recursive: true });
  mkdirSync(join(r2, '.git'), { recursive: true });
  const l = join(root, 'l');
  const l2 = join(root, 'l2');
  const lr2 = join(root, 'lr2');
  symlinkSync(r, l);
  symlinkSync(r, l2);
  symlinkSync(r2, lr2);
  return { root, r, r2, l, l2, lr2 };
}

describe('sameClonePath', () => {
  it('matches as written (the git dir or the clone itself)', () => {
    const { r } = clones();
    expect(sameClonePath(join(r, '.git'), r)).toBe(true);
    expect(sameClonePath(r, r)).toBe(true);
  });

  it('matches a clone reached through a symlink, on either side or both', () => {
    const { r, l, l2 } = clones();
    expect(sameClonePath(join(r, '.git'), l)).toBe(true);
    expect(sameClonePath(join(l, '.git'), r)).toBe(true);
    expect(sameClonePath(join(l, '.git'), l2)).toBe(true);
    expect(sameClonePath(r, l)).toBe(true);
  });

  it('does not match a different clone, also through a symlink', () => {
    const { r, r2, lr2 } = clones();
    expect(sameClonePath(join(r, '.git'), r2)).toBe(false);
    expect(sameClonePath(join(r, '.git'), lr2)).toBe(false);
    expect(sameClonePath(join(lr2, '.git'), r)).toBe(false);
  });

  it('never throws on a path that is gone; it then compares the paths as written', () => {
    const { root, r } = clones();
    const gone = join(root, 'gone');
    expect(() => sameClonePath(join(gone, '.git'), r)).not.toThrow();
    expect(sameClonePath(join(gone, '.git'), r)).toBe(false);
    expect(sameClonePath(join(r, '.git'), gone)).toBe(false);
    expect(sameClonePath(join(gone, '.git'), gone)).toBe(true);
    expect(sameClonePath(join(gone, 'x', '..', '.git'), gone)).toBe(true);
  });
});
