import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_ERROR_TEXT,
  type CommitAs,
  type HygieneRepoSpec,
  NO_COMMIT_IDENTITY_MESSAGE,
  type PostAsRepo,
} from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hygieneRepo, runHygiene } from '../src/devops/hygiene.ts';
import {
  type AppTokenProbe,
  bindPostAs,
  resolveCommitIdentity,
  setGitHubIdentity,
} from '../src/git/identity.ts';
import { noteOriginTips } from '../src/git/origin-seen.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

/*
 * The nightly check saves unsaved files and kept commits as stash entries. They carry the project's "Commit as" (and an
 * app's bot) by the rules of git/identity.ts, also on a computer with no git identity of its own. setup-git.ts gives
 * every test file a global "Workstation Owner"; these tests take it away.
 */
const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const PROJECT: CommitAs = { name: 'Pieter Jordaan', email: 'pieter@example.test' };
const NOBODY = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

const keep: Record<string, string | undefined> = {};
function noIdentity(): void {
  for (const k of [...NOBODY, 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) keep[k] = process.env[k];
  for (const k of NOBODY) delete process.env[k];
  const f = join(mkdtempSync(join(tmpdir(), 'aom-noid-')), 'gitconfig');
  writeFileSync(f, '');
  process.env.GIT_CONFIG_GLOBAL = f;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  setGitHubIdentity(null);
}
beforeEach(noIdentity);
afterEach(() => {
  for (const [k, v] of Object.entries(keep)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setGitHubIdentity(null);
});

const spec = (repo: TestRepo, over: Partial<HygieneRepoSpec> = {}): HygieneRepoSpec => ({
  repoId: U,
  projectId: U,
  projectKey: 'TOY',
  projectName: 'Toy',
  name: 'toy',
  localPath: repo.clone,
  remoteUrl: repo.origin,
  workingBranch: 'main',
  branchSource: 'repo',
  branchPrefix: 'aom/',
  finishedBranches: [],
  mainBranch: null,
  finishedCards: [],
  ...over,
});

const stashAuthors = (repo: TestRepo) =>
  sh(repo.clone, 'git', ['stash', 'list', '--format=%an <%ae>|%cn <%ce>']).split('\n').filter(Boolean);
const stashCount = (repo: TestRepo) => stashAuthors(repo).length;
const dirty = (repo: TestRepo) => writeFileSync(join(repo.clone, 'notes.txt'), 'unsaved');
const PROJECT_WHO = `${PROJECT.name} <${PROJECT.email}>|${PROJECT.name} <${PROJECT.email}>`;

/** Local commits that origin lost: origin's main is force-pushed one commit back. */
async function rewrittenWithLocalCommit(repo: TestRepo) {
  writeFileSync(join(repo.clone, 'stale.txt'), 'a');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'stale']);
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  writeFileSync(join(repo.clone, 'mine.txt'), 'mine');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'my unpushed work']);
  await noteOriginTips(repo.clone, [['main', sh(repo.origin, 'git', ['rev-parse', 'main'])]], 'ls-remote');
  const other = join(tmp(), 'rewriter');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  sh(other, 'git', ['checkout', 'main']);
  sh(other, 'git', ['reset', '--hard', 'HEAD~1']);
  writeFileSync(join(other, 'fixed.txt'), 'repaired');
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', 'repair']);
  sh(other, 'git', ['push', '--force', 'origin', 'main']);
}

describe('saved work carries the project "Commit as" (AC 1)', () => {
  it('stores unsaved files in a stash under the project identity on a computer with no git identity', async () => {
    const repo = makeRepo();
    dirty(repo);
    const { result } = await hygieneRepo(spec(repo, { commitAs: PROJECT }));
    expect(result.problem).toBeNull();
    expect(result.savedWork?.stash).toMatch(/^saved work /);
    expect(stashAuthors(repo)).toEqual([PROJECT_WHO]);
  });

  it('never writes the identity into the clone or the computer config', async () => {
    const repo = makeRepo();
    dirty(repo);
    await hygieneRepo(spec(repo, { commitAs: PROJECT }));
    expect(() => sh(repo.clone, 'git', ['config', 'user.name'])).toThrow();
    expect(() => sh(repo.clone, 'git', ['config', '--global', 'user.name'])).toThrow();
  });
});

describe('kept commits carry the project "Commit as" (AC 2)', () => {
  it('a rewritten working branch: the local commits are stashed under the project identity, the branch is realigned', async () => {
    const repo = makeRepo();
    await rewrittenWithLocalCommit(repo);
    const { result } = await hygieneRepo(spec(repo, { commitAs: PROJECT }));
    expect(result.problem).toBeNull();
    expect(result.rewritten?.savedStash).toMatch(/^saved work .*1 local commit\(s\) of main/);
    expect(result.rewritten?.realigned).toBe(true);
    expect(stashAuthors(repo)).toEqual([PROJECT_WHO]);
  });

  it('an old guildwise/saved-work branch is moved into a stash under the project identity', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'guildwise/saved-work/2026-01-01']);
    writeFileSync(join(repo.clone, 'old.txt'), 'old');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'old saved work']);
    sh(repo.clone, 'git', ['checkout', 'main']);
    const { result } = await hygieneRepo(spec(repo, { commitAs: PROJECT }));
    expect(result.problem).toBeNull();
    expect(sh(repo.clone, 'git', ['branch', '--list', 'guildwise/saved-work/*'])).toBe('');
    expect(stashAuthors(repo)).toEqual([PROJECT_WHO]);
  });
});

describe('no identity anywhere keeps the present message (AC 3)', () => {
  it.each([
    ['the project has no setting (null)', { commitAs: null }],
    ['an older server sent no field', {}],
  ])('%s: "No commit identity is set" and nothing stashed', async (_n, over) => {
    const repo = makeRepo();
    dirty(repo);
    const { result } = await hygieneRepo(spec(repo, over));
    expect(result.problem).toEqual({ kind: 'error', detail: NO_COMMIT_IDENTITY_MESSAGE });
    expect(stashCount(repo)).toBe(0);
  });

  it('kept commits of a rewritten branch are not saved and the branch is left alone', async () => {
    const repo = makeRepo();
    await rewrittenWithLocalCommit(repo);
    const tip = sh(repo.clone, 'git', ['rev-parse', 'main']);
    const { result } = await hygieneRepo(spec(repo, { commitAs: null }));
    expect(result.problem?.detail).toContain(NO_COMMIT_IDENTITY_MESSAGE);
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(tip);
  });
});

describe('older server: the field is absent', () => {
  it('uses the git config as before and ignores the app plan for saved work', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['config', 'user.name', 'Repo Person']);
    sh(repo.clone, 'git', ['config', 'user.email', 'repo@example.test']);
    dirty(repo);
    const ensure = vi.fn(async () => {});
    const { result } = await hygieneRepo(spec(repo), [], { postAs: () => appEntry(repo, { ensure }) });
    expect(result.problem).toBeNull();
    expect(stashAuthors(repo)).toEqual(['Repo Person <repo@example.test>|Repo Person <repo@example.test>']);
    expect(ensure).not.toHaveBeenCalled();
  });
});

const APP_ID = '0190f1a0-0000-7000-8000-000000000001';
const BOT = 'acme-bot[bot] <123+acme-bot[bot]@users.noreply.github.com>';
function appEntry(repo: TestRepo, probe: AppTokenProbe) {
  const entry: PostAsRepo = {
    repoId: U,
    remoteUrlNormalized: repo.remoteNormalized,
    source: 'app',
    app: {
      integrationId: APP_ID,
      provider: 'github-app',
      label: 'Acme bot',
      botName: 'acme-bot[bot]',
      botEmail: '123+acme-bot[bot]@users.noreply.github.com',
      instance: '42:777',
      host: 'github.com',
    },
  };
  return bindPostAs(entry, probe);
}

describe('a project that commits through an app follows the rules of every runner commit (AC 4)', () => {
  it('the stash carries the bot, the identity resolveCommitIdentity gives for the same input', async () => {
    const repo = makeRepo();
    dirty(repo);
    const probe: AppTokenProbe = { ensure: vi.fn(async () => {}) };
    const entry = appEntry(repo, probe);
    const expected = await resolveCommitIdentity(repo.clone, PROJECT, entry);
    expect(expected?.source).toBe('app');
    const { result } = await hygieneRepo(spec(repo, { commitAs: PROJECT }), [], { postAs: () => entry });
    expect(result.problem).toBeNull();
    expect(stashAuthors(repo)).toEqual([`${BOT}|${BOT}`]);
    expect(`${expected?.name} <${expected?.email}>`).toBe(BOT);
  });

  it('an app that cannot be used marks the repository, makes no stash and does not stop the run', async () => {
    const bad = makeRepo();
    dirty(bad);
    const good = makeRepo();
    dirty(good);
    const failing: AppTokenProbe = {
      ensure: async () => {
        throw Object.assign(new Error('x'), { code: 'runner_too_old' });
      },
    };
    const run = await runHygiene(
      {
        trigger: 'schedule',
        repos: [
          spec(bad, { commitAs: PROJECT, projectKey: 'BAD' }),
          spec(good, {
            commitAs: PROJECT,
            projectKey: 'GOOD',
            repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
          }),
        ],
      },
      [],
      { postAs: (url) => (url === bad.remoteNormalized ? appEntry(bad, failing) : null) },
    );
    const [b, g] = run.report.repos;
    expect(b?.problem?.kind).toBe('app_identity_failed');
    expect(b?.problem?.detail).toContain(APP_ERROR_TEXT.runner_too_old);
    expect(stashCount(bad)).toBe(0);
    expect(g?.problem).toBeNull();
    expect(stashAuthors(good)).toEqual([PROJECT_WHO]);
  });

  it('an app that cannot be used leaves a rewritten branch as it is', async () => {
    const repo = makeRepo();
    await rewrittenWithLocalCommit(repo);
    const tip = sh(repo.clone, 'git', ['rev-parse', 'main']);
    const failing: AppTokenProbe = {
      ensure: async () => {
        throw Object.assign(new Error('x'), { code: 'runner_too_old' });
      },
    };
    const { result } = await hygieneRepo(spec(repo, { commitAs: PROJECT }), [], {
      postAs: () => appEntry(repo, failing),
    });
    expect(result.problem?.kind).toBe('app_identity_failed');
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(tip);
    expect(stashCount(repo)).toBe(0);
  });
});

describe('a clean repository resolves no identity', () => {
  it('a repository in order is not a problem, with or without an identity', async () => {
    const repo = makeRepo();
    const { result } = await hygieneRepo(spec(repo, { commitAs: null }));
    expect(result.problem).toBeNull();
  });
});
