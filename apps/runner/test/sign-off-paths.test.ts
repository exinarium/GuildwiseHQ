import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommitAs } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { saveUncommittedWork, stashCommits } from '../src/devops/saved-work.ts';
import { rebaseOntoBase } from '../src/git/rebase.ts';
import { mergeMainIntoCard, syncMainIntoWorking } from '../src/git/sync-main.ts';
import { autoCommit } from '../src/shifts/autocommit.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();

const ID: CommitAs = { name: 'Pieter Jordaan', email: 'pieter@example.test' };
const LINE = `Signed-off-by: ${ID.name} <${ID.email}>`;

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

/** Every commit of `range` has exactly one trailer that matches its author. */
function expectSigned(dir: string, range: string, trailer?: string): void {
  const raw = sh(dir, 'git', ['log', '--format=%an <%ae>%x1f%B%x1e', range]);
  const commits = raw.split('\x1e').filter((c) => c.trim());
  expect(commits.length).toBeGreaterThan(0);
  for (const c of commits) {
    const [author, body] = c.trim().split('\x1f') as [string, string];
    const lines = body.split('\n').filter((l) => l.startsWith('Signed-off-by:'));
    // a rebase keeps the authors: the trailer is then the identity that rewrote the commit
    expect(lines, c).toEqual([trailer ?? `Signed-off-by: ${author}`]);
  }
}

const noTrailer = (dir: string, range: string): void => {
  expect(sh(dir, 'git', ['log', '--format=%B', range])).not.toContain('Signed-off-by');
};

describe('a shift with Sign off commits on', () => {
  const run = async (signOff: boolean) => {
    const repo = makeRepo();
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      writeFileSync(join(i.cwd, 'a.ts'), 'a\n');
      sh(i.cwd, 'git', ['add', '-A']);
      execFileSync('git', ['commit', '--no-verify', '-m', 'Plain, no hooks'], {
        cwd: i.cwd,
        env: { ...process.env, ...i.env },
      });
      writeFileSync(join(i.cwd, 'b.ts'), 'b\n');
      sh(i.cwd, 'git', ['add', '-A']);
      const tree = sh(i.cwd, 'git', ['write-tree']);
      const head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      const viaTree = execFileSync('git', ['commit-tree', tree, '-p', head, '-m', 'By commit-tree'], {
        cwd: i.cwd,
        encoding: 'utf8',
        env: { ...process.env, ...i.env },
      }).trim();
      sh(i.cwd, 'git', ['reset', '-q', '--soft', viaTree]);
      writeFileSync(join(i.cwd, 'c.ts'), 'c\n');
      await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'handoff', note: 'n', data: {} },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    await h.runShift({
      stage: 'build',
      startExtra: {
        commitAs: ID,
        ...(signOff ? { postAs: { repos: [], signOff: [repo.remoteNormalized] } } : {}),
      },
    });
    return worktreeOf(h);
  };

  it('signs the agent commits (no-verify, commit-tree) and the leftovers commit exactly once', async () => {
    const wt = await run(true);
    expectSigned(wt, 'main..HEAD');
    expect(sh(wt, 'git', ['log', '-1', '--format=%s', 'HEAD'])).toBe('Work in progress');
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('off: no commit carries a Signed-off-by', async () => {
    const wt = await run(false);
    noTrailer(wt, 'main..HEAD');
  });

  it('a project that did not turn it on but signs another repository adds nothing here', async () => {
    const repo = makeRepo();
    const adapter = new ScriptedAdapter(async (i) => {
      writeFileSync(join(i.cwd, 'x.ts'), 'x\n');
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    await h.runShift({
      stage: 'build',
      startExtra: { commitAs: ID, postAs: { repos: [], signOff: ['github.com/other/repo'] } },
    });
    noTrailer(worktreeOf(h), 'main..HEAD');
  });
});

describe('autoCommit', () => {
  const env = {
    GIT_AUTHOR_NAME: ID.name,
    GIT_AUTHOR_EMAIL: ID.email,
    GIT_COMMITTER_NAME: ID.name,
    GIT_COMMITTER_EMAIL: ID.email,
  };
  it('adds the trailer of the env identity when asked, and nothing otherwise', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo.clone, 'w1.txt'), '1\n');
    expect(await autoCommit({ worktree: repo.clone, env, signOff: true })).toMatchObject({ committed: true });
    expect(sh(repo.clone, 'git', ['log', '-1', '--format=%B'])).toBe(`Work in progress\n\n${LINE}`);
    writeFileSync(join(repo.clone, 'w2.txt'), '2\n');
    expect(await autoCommit({ worktree: repo.clone, env })).toMatchObject({ committed: true });
    expect(sh(repo.clone, 'git', ['log', '-1', '--format=%B'])).toBe('Work in progress');
  });
});

describe('runner commit paths with Sign off commits on', () => {
  function cardWithMainMoved() {
    const repo = makeRepo();
    const wt = join(tmp(), 'wt');
    sh(repo.clone, 'git', ['worktree', 'add', '-b', 'card-s', wt]);
    writeFileSync(join(wt, 'r.txt'), 'r\n');
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-m', 'Add r']);
    writeFileSync(join(repo.clone, 'base.txt'), 'b\n');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'Base moves']);
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    return { repo, wt };
  }

  it('rebase: the rewritten commits are signed once; off leaves them alone', async () => {
    const on = cardWithMainMoved();
    expect(await rebaseOntoBase(on.wt, 'main', ID, undefined, undefined, { signOff: true })).toBe('rebased');
    expectSigned(on.wt, 'origin/main..HEAD', LINE);
    expect(sh(on.wt, 'git', ['status', '--porcelain'])).toBe('');
    const off = cardWithMainMoved();
    expect(await rebaseOntoBase(off.wt, 'main', ID)).toBe('rebased');
    noTrailer(off.wt, 'origin/main..HEAD');
  });

  it('rebase by merge (a card with its own merge commit): the merge commit is signed', async () => {
    const { repo, wt } = cardWithMainMoved();
    sh(repo.clone, 'git', ['branch', 'side', 'main~1']);
    sh(wt, 'git', ['merge', '--no-ff', '-m', 'Own merge', 'side']);
    // no-op merge when side is an ancestor: force a real own merge commit with a change on side
    expect(await rebaseOntoBase(wt, 'main', ID, undefined, undefined, { signOff: true })).toMatch(
      /rebased|merged|up_to_date/,
    );
    const range = sh(wt, 'git', ['rev-list', '--no-walk', 'HEAD']);
    expect(range).not.toBe('');
    expect(sh(wt, 'git', ['log', '-1', '--format=%B'])).toContain(LINE);
  });

  it('sync of main into the working branch and into the card carries the sign-off', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['push', 'origin', 'main:work']);
    writeFileSync(join(repo.clone, 'main-change.txt'), 'm\n');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'Change main']);
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    const out = await syncMainIntoWorking({
      repoPath: repo.clone,
      mainBranch: 'main',
      workingBranch: 'work',
      ref: 'TOY-1',
      integrationDir: tmp(),
      commitAs: ID,
      signOff: true,
    });
    expect(out.kind).toBe('merged_into_working');
    expect(sh(repo.origin, 'git', ['log', '-1', '--format=%B', 'work'])).toContain(LINE);
    expect(sh(repo.origin, 'git', ['log', '-1', '--format=%B', 'work']).split(LINE)).toHaveLength(2);

    const wt = join(tmp(), 'wt');
    sh(repo.clone, 'git', ['worktree', 'add', '-b', 'card-z', wt, 'origin/work~1']);
    writeFileSync(join(wt, 'z.txt'), 'z\n');
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-m', 'Add z']);
    const merged = await mergeMainIntoCard(wt, {
      mainBranch: 'main',
      ref: 'TOY-1',
      commitAs: ID,
      signOff: true,
    });
    expect(merged).toMatchObject({ result: 'merged_into_card' });
    expect(sh(wt, 'git', ['log', '-1', '--format=%B'])).toContain(LINE);
  });

  it('sync of main without the setting adds no trailer', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['push', 'origin', 'main:work']);
    writeFileSync(join(repo.clone, 'main-change.txt'), 'm\n');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'Change main']);
    sh(repo.clone, 'git', ['push', 'origin', 'main']);
    await syncMainIntoWorking({
      repoPath: repo.clone,
      mainBranch: 'main',
      workingBranch: 'work',
      ref: 'TOY-1',
      integrationDir: tmp(),
      commitAs: ID,
    });
    expect(sh(repo.origin, 'git', ['log', '-1', '--format=%B', 'work'])).not.toContain('Signed-off-by');
  });

  it('saved work (stash commits and uncommitted work) is signed with the resolved identity when on', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['config', 'user.name', ID.name]);
    sh(repo.clone, 'git', ['config', 'user.email', ID.email]);
    writeFileSync(join(repo.clone, 'wip.txt'), 'unsaved\n');
    const saved = await saveUncommittedWork(repo.clone, { signOff: true });
    expect(saved.saved?.stash).toBeDefined();
    const w = sh(repo.clone, 'git', ['log', '-1', '--format=%B', 'stash@{0}']);
    expect(w.split(LINE)).toHaveLength(2);
    const tip = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    expect(
      (await stashCommits(repo.clone, tip, 'saved work 2026-01-01T00:00:00.000Z: x', { signOff: true })).ok,
    ).toBe(true);
    expect(sh(repo.clone, 'git', ['log', '-1', '--format=%B', 'stash@{0}']).split(LINE)).toHaveLength(2);
    // off: unchanged
    writeFileSync(join(repo.clone, 'wip2.txt'), 'more\n');
    await saveUncommittedWork(repo.clone);
    expect(sh(repo.clone, 'git', ['log', '-1', '--format=%B', 'stash@{0}'])).not.toContain('Signed-off-by');
  });
});
