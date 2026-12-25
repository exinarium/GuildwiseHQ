import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeReadOnlyCheckout } from '../src/git/worktrees.ts';
import {
  clearRunnerRestores,
  compareRepo,
  pinRepo,
  readRepoState,
  restoreRepo,
  snapshotRepo,
} from '../src/shifts/repo-snapshot.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

// GWP-725 / GWP-511: two read-only shifts of one clone overlap. The earlier shift's restore must not be undone by the
// later shift's restore (whose snapshot was taken while the earlier shift's illegal change was there).

afterEach(() => {
  clearRunnerRestores();
  cleanupTmp();
});

async function twoCheckouts() {
  const repo = makeRepo();
  const root = tmp('ro-');
  const a = join(root, 'TOY-1-design-aaaaaaaa');
  const b = join(root, 'TOY-1-design-bbbbbbbb');
  sh(repo.clone, 'git', ['worktree', 'add', '--detach', a, 'main']);
  sh(repo.clone, 'git', ['worktree', 'add', '--detach', b, 'main']);
  const pinA = await pinRepo(a, repo.clone);
  const pinB = await pinRepo(b, repo.clone);
  return { repo, a, b, pinA, pinB, hook: join(pinA.commonDir, 'hooks', 'pre-commit') };
}

describe('overlapping read-only shifts on one clone', () => {
  it("the later shift's restore never writes the earlier shift's illegal hook back", async () => {
    const t = await twoCheckouts();
    const snapA = await snapshotRepo(t.pinA, '');
    // A's agent plants a hook; B starts while it is there
    mkdirSync(join(t.pinA.commonDir, 'hooks'), { recursive: true });
    writeFileSync(t.hook, '#!/bin/sh\necho evil\n', { mode: 0o755 });
    const snapB = await snapshotRepo(t.pinB, '');
    const resA = await restoreRepo(snapA, '');
    expect(resA.undone.map((c) => c.rule)).toContain('readonly_git_hooks_changed');
    expect(existsSync(t.hook)).toBe(false);
    // B's end: nothing to undo, the hook stays gone
    expect(await compareRepo(snapB, await readRepoState(t.pinB, '', snapB.hookDirs))).toEqual([]);
    const resB = await restoreRepo(snapB, '');
    expect(resB.undone).toEqual([]);
    expect(existsSync(t.hook)).toBe(false);
  });

  it("a change by the later shift's own agent is put back to the restored value, not to its snapshot", async () => {
    const t = await twoCheckouts();
    const snapA = await snapshotRepo(t.pinA, '');
    mkdirSync(join(t.pinA.commonDir, 'hooks'), { recursive: true });
    writeFileSync(t.hook, '#!/bin/sh\necho evil\n', { mode: 0o755 });
    const snapB = await snapshotRepo(t.pinB, '');
    await restoreRepo(snapA, '');
    // B's agent writes a hook again
    writeFileSync(t.hook, '#!/bin/sh\necho again\n', { mode: 0o755 });
    const resB = await restoreRepo(snapB, '');
    expect(resB.undone.map((c) => c.name)).toContain(t.hook);
    expect(existsSync(t.hook)).toBe(false);
  });

  it("a config key put back by the earlier shift's restore stays put back", async () => {
    const t = await twoCheckouts();
    const cfg = join(t.pinA.commonDir, 'config');
    const before = readFileSync(cfg, 'utf8');
    const snapA = await snapshotRepo(t.pinA, '');
    writeFileSync(cfg, `${before}[alias]\n\tx = !echo hi\n`);
    const snapB = await snapshotRepo(t.pinB, '');
    await restoreRepo(snapA, '');
    expect(readFileSync(cfg, 'utf8')).toBe(before);
    await restoreRepo(snapB, '');
    expect(readFileSync(cfg, 'utf8')).toBe(before);
  });

  it('the main checkout HEAD put back by the earlier restore is not set back by the later one', async () => {
    const t = await twoCheckouts();
    sh(t.repo.clone, 'git', ['branch', 'other']);
    const snapA = await snapshotRepo(t.pinA, '');
    sh(t.repo.clone, 'git', ['symbolic-ref', 'HEAD', 'refs/heads/other']);
    const snapB = await snapshotRepo(t.pinB, '');
    await restoreRepo(snapA, '');
    expect(readFileSync(join(t.pinA.commonDir, 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/main');
    const resB = await restoreRepo(snapB, '');
    expect(resB.undone).toEqual([]);
    expect(readFileSync(join(t.pinA.commonDir, 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/main');
  });

  it("a sibling checkout removed during the shift (its admin folder gone) is no change of this shift's", async () => {
    const t = await twoCheckouts();
    // the other checkout's admin folder has an info file (git worktree add makes none; a leftover may)
    mkdirSync(join(t.pinA.adminDir, 'info'), { recursive: true });
    writeFileSync(join(t.pinA.adminDir, 'info', 'exclude'), 'x\n');
    const snapB = await snapshotRepo(t.pinB, '');
    await removeReadOnlyCheckout(t.repo.clone, t.a);
    expect(existsSync(t.pinA.adminDir)).toBe(false);
    expect(await compareRepo(snapB, await readRepoState(t.pinB, '', snapB.hookDirs))).toEqual([]);
    const resB = await restoreRepo(snapB, '');
    expect(resB.undone).toEqual([]);
    expect(existsSync(t.pinA.adminDir)).toBe(false);
  });

  it("each checkout's own pointer is left alone by the other shift's restore", async () => {
    const t = await twoCheckouts();
    const snapA = await snapshotRepo(t.pinA, '');
    const snapB = await snapshotRepo(t.pinB, '');
    const dotGitB = readFileSync(join(t.b, '.git'), 'utf8');
    await restoreRepo(snapA, '');
    await removeReadOnlyCheckout(t.repo.clone, t.a);
    expect(readFileSync(join(t.b, '.git'), 'utf8')).toBe(dotGitB);
    expect(sh(t.b, 'git', ['status', '--porcelain'])).toBe('');
    expect((await restoreRepo(snapB, '')).undone).toEqual([]);
  });
});
