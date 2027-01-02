import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { holdWorktree } from '../src/adapters/sandbox-placeholders.ts';
import { sweepWorktrees } from '../src/git/sweep.ts';
import {
  ensureReadOnlyCheckout,
  isReadOnlyCheckoutPath,
  removeLeftoverReadOnlyCheckouts,
  removeReadOnlyCheckout,
} from '../src/git/worktrees.ts';
import { readOnlyCheckoutPath } from '../src/shifts/supervisor.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// GWP-725: one read-only checkout per shift; a crashed shift's leftover (old and new names) is cleaned up, never a
// checkout another shift still uses.

afterEach(() => cleanupTmp());

const TAG1 = '019e3f6a7b1c7a2d8c3e0123456789a1';
const TAG2 = '019e3f6a7b1c7a2d8c3e0123456789a2';

const paths = (root: string) => ({
  worktrees: root,
  worktreePath: (key: string, ref: string, projectId?: string) =>
    join(root, `${key}-${(projectId ?? '').slice(0, 8)}`, ref),
});
const msgOf = (shiftId: string, consultationId?: string) =>
  ({
    shiftId,
    brief: { project: { key: 'TOY', id: '019e0000-aaaa-7bbb-8ccc-000000000001' }, card: { ref: 'TOY-1' } },
    ...(consultationId ? { consultation: { id: consultationId } } : {}),
  }) as unknown as Parameters<typeof readOnlyCheckoutPath>[1];

function setup() {
  const repo = makeRepo();
  const root = tmp('wt-root-');
  const proj = join(root, 'TOY-019e0000');
  mkdirSync(proj, { recursive: true });
  const co = (path: string) =>
    ensureReadOnlyCheckout({ repoPath: repo.clone, baseBranch: 'main', path, roots: [root] });
  const listed = () => sh(repo.clone, 'git', ['worktree', 'list', '--porcelain']);
  return { repo, root, proj, co, listed };
}

describe('readOnlyCheckoutPath', () => {
  it('gives two shifts of one card, and two consult shifts of one consultation, different paths', () => {
    const p = paths('/w');
    const a = readOnlyCheckoutPath(p, msgOf('019e3f6a-7b1c-7a2d-8c3e-0123456789a1'));
    const b = readOnlyCheckoutPath(p, msgOf('019e3f6a-7b1c-7a2d-8c3e-0123456789a2'));
    expect(a).toBe(`/w/TOY-019e0000/TOY-1-design-${TAG1}`);
    expect(b).toBe(`/w/TOY-019e0000/TOY-1-design-${TAG2}`);
    const c1 = readOnlyCheckoutPath(p, msgOf('019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'abcdef12-0000'));
    const c2 = readOnlyCheckoutPath(p, msgOf('019e3f6a-7b1c-7a2d-8c3e-0123456789a2', 'abcdef12-0000'));
    expect(c1).toBe(`/w/consult-abcdef12-${TAG1}`);
    expect(c2).not.toBe(c1);
    expect(isReadOnlyCheckoutPath('/w', a ?? '')).toBe(true);
    expect(isReadOnlyCheckoutPath('/w', c1 ?? '')).toBe(true);
  });

  it('refuses a shift id that cannot name a folder', () => {
    expect(readOnlyCheckoutPath(paths('/w'), msgOf('../..'))).toBeNull();
    expect(readOnlyCheckoutPath(paths('/w'), msgOf('x'.repeat(80)))).toBeNull();
  });

  it('recognises old and new read-only names inside the root only', () => {
    expect(isReadOnlyCheckoutPath('/w', '/w/TOY-019e0000/TOY-1-design')).toBe(true);
    expect(isReadOnlyCheckoutPath('/w', '/w/consult-abcdef12')).toBe(true);
    expect(isReadOnlyCheckoutPath('/w', '/w/TOY-019e0000/TOY-1')).toBe(false);
    expect(isReadOnlyCheckoutPath('/w', '/elsewhere/TOY-019e0000/TOY-1-design')).toBe(false);
    expect(isReadOnlyCheckoutPath('/w', '/w/TOY-1-design')).toBe(false);
    expect(isReadOnlyCheckoutPath('/w', '/w/a/b/TOY-1-design')).toBe(false);
  });
});

describe('removeLeftoverReadOnlyCheckouts', () => {
  it('removes old and new leftovers, keeps a busy one, a held one and a card worktree', async () => {
    const t = setup();
    const oldDesign = join(t.proj, 'TOY-1-design');
    const newDesign = join(t.proj, `TOY-1-design-${TAG1}`);
    const consult = join(t.root, 'consult-abcdef12');
    const busy = join(t.proj, `TOY-1-design-${TAG2}`);
    const held = join(t.proj, 'TOY-2-design');
    for (const p of [oldDesign, newDesign, consult, busy, held]) await t.co(p);
    const card = join(t.proj, 'TOY-3');
    sh(t.repo.clone, 'git', ['worktree', 'add', '-b', 'aom/toy-3', card, 'main']);
    const release = holdWorktree(held, 'some-shift');
    try {
      const removed = await removeLeftoverReadOnlyCheckouts({
        repoPath: t.repo.clone,
        worktreesRoot: t.root,
        busy: () => [busy],
      });
      expect(removed.sort()).toEqual([consult, newDesign, oldDesign].sort());
    } finally {
      release();
    }
    for (const p of [oldDesign, newDesign, consult]) {
      expect(existsSync(p)).toBe(false);
      expect(t.listed()).not.toContain(`worktree ${p}\n`);
    }
    for (const p of [busy, held, card]) {
      expect(existsSync(join(p, 'README.md'))).toBe(true);
      expect(t.listed()).toContain(p);
    }
  });

  it('removes nothing while the busy list is unknown', async () => {
    const t = setup();
    const left = join(t.proj, 'TOY-1-design');
    await t.co(left);
    expect(
      await removeLeftoverReadOnlyCheckouts({
        repoPath: t.repo.clone,
        worktreesRoot: t.root,
        busy: () => null,
      }),
    ).toEqual([]);
    expect(existsSync(join(left, 'README.md'))).toBe(true);
  });

  it('ending one shift removes only its own checkout', async () => {
    const t = setup();
    const a = join(t.proj, `TOY-1-design-${TAG1}`);
    const b = join(t.proj, `TOY-1-design-${TAG2}`);
    await t.co(a);
    await t.co(b);
    await removeReadOnlyCheckout(t.repo.clone, a);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(join(b, 'README.md'))).toBe(true);
    expect(sh(b, 'git', ['status', '--porcelain'])).toBe('');
    await removeReadOnlyCheckout(t.repo.clone, b);
    expect(t.listed()).not.toContain('-design');
  });
});

describe('the stale-worktree sweep at runner start', () => {
  it('removes old and new design leftovers and keeps a busy one', async () => {
    const t = setup();
    const oldDesign = join(t.proj, 'TOY-1-design');
    const newDesign = join(t.proj, `TOY-1-design-${TAG1}`);
    const busy = join(t.proj, `TOY-1-design-${TAG2}`);
    for (const p of [oldDesign, newDesign, busy]) await t.co(p);
    await sweepWorktrees({
      worktreesDir: t.root,
      liveOf: async () => new Set<string>(),
      busyPaths: [busy],
      repoPaths: [t.repo.clone],
    });
    expect(existsSync(oldDesign)).toBe(false);
    expect(existsSync(newDesign)).toBe(false);
    expect(existsSync(join(busy, 'README.md'))).toBe(true);
  });
});
