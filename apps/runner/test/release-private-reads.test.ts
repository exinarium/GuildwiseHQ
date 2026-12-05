import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { ReleaseDocsPrepPayload, ReleasePublishPayload, RepoOpenPrPayload } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryTokenStore } from '../src/forge/index.ts';
import type { ForgeEnv } from '../src/forge/types.ts';
import type { PrCreator, PrInput } from '../src/git/gh.ts';
import { setGitAfterHook } from '../src/git/git.ts';
import { fetchOrigin, gitIn, setMergeRepoRoot, withMergeRepo } from '../src/git/merge-repo.ts';
import { recordTip } from '../src/git/pushable-tips.ts';
import { runReleaseDocsPrep } from '../src/git/release-docs-prep.ts';
import { lastReleaseTagAt, releaseTagsAt } from '../src/git/release-facts.ts';
import { openReleasePr } from '../src/git/release-pr.ts';
import { publishRelease } from '../src/git/release-publish.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

// the real decideTag, watched: its input must not depend on the shared clone's tags
const decideTagCalls = vi.hoisted(() => [] as unknown[]);
vi.mock('@aom/shared', async (orig) => {
  const real = await orig<typeof import('@aom/shared')>();
  return {
    ...real,
    decideTag: (input: Parameters<typeof real.decideTag>[0]) => {
      decideTagCalls.push({ ...input });
      return real.decideTag(input);
    },
  };
});

cleanupTmp();

beforeEach(() => {
  decideTagCalls.length = 0;
});
afterEach(() => setGitAfterHook(null));

function commit(clone: string, path: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}

const looseFile = (clone: string, id: string) => join(clone, '.git', 'objects', id.slice(0, 2), id.slice(2));

/** Replaces the loose object `id` in the clone's object store with `content` of `type`: the same id, other content. */
function forgeObject(clone: string, id: string, type: 'commit' | 'tag', content: string): void {
  const file = looseFile(clone, id);
  const raw = Buffer.from(content);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o644);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw])));
}

const catCommit = (clone: string, id: string) =>
  execFileSync('git', ['cat-file', 'commit', id], { cwd: clone, encoding: 'utf8' });

// ------------------------------------------------------------------------------------------------- docs-prep analyse

const RUN = '019e3f6a-7b1c-7a2d-8c3e-0123456789d1';
const ID = (n: number) => `019e3f6a-7b1c-7a2d-8c3e-01234567890${n}`;

/** main with the tag v1.3.0 (when `tag`), then release/1.4.0 with two commits, pushed. */
function prepSetup(opts: { tag?: boolean } = {}) {
  const repo = makeRepo();
  commit(repo.clone, 'README.md', 'hello\n', 'chore: start');
  if (opts.tag ?? true) sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', '1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  const mainSha = sh(repo.clone, 'git', ['rev-parse', 'main']);
  sh(repo.clone, 'git', ['checkout', '-b', 'release/1.4.0']);
  commit(repo.clone, 'apps/server/a.ts', 'a', 'feat: a (GWP-12)');
  const featSha = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  commit(repo.clone, 'docs/guide.md', 'g', 'docs: guide');
  const tip = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'release/1.4.0']);
  return { repo, mainSha, featSha, tip, integrationDir: tmp('aom-integration-') };
}

const analyse = (s: ReturnType<typeof prepSetup>, over: Partial<ReleaseDocsPrepPayload> = {}) =>
  runReleaseDocsPrep({
    payload: {
      runId: RUN,
      projectId: ID(2),
      repoId: ID(3),
      remoteUrlNormalized: s.repo.remoteNormalized,
      releaseBranch: 'release/1.4.0',
      mainBranch: 'main',
      step: 'analyse',
      components: [],
      projectKey: 'GWP',
      commitAs: { name: 'Release Owner', email: 'owner@example.test' },
      ...over,
    },
    repoPath: s.repo.clone,
    integrationDir: s.integrationDir,
  });

/** Moves `refs` of the clone to `sha` now and again after every git command the runner runs in the clone. */
function forgeRefs(clone: string, refs: string[], sha: string) {
  const set = () => {
    for (const r of refs) sh(clone, 'git', ['update-ref', r, sha]);
  };
  set();
  setGitAfterHook((_args, cwd) => {
    if (cwd === clone) set();
  });
}

describe('docs-prep analyse reads the private merge repository, never the shared clone', () => {
  it('a forged commit object in the clone does not change the summary', async () => {
    const s = prepSetup();
    const file = looseFile(s.repo.clone, s.tip);
    const honestBytes = readFileSync(file);
    forgeObject(
      s.repo.clone,
      s.tip,
      'commit',
      catCommit(s.repo.clone, s.tip)
        .replace(/^author .*$/m, 'author Mallory <m@evil.test> 1700000000 +0000')
        .replace('docs: guide', 'docs: forged (GWP-99)'),
    );
    expect(sh(s.repo.clone, 'git', ['log', '-1', '--format=%s', s.tip])).toBe('docs: forged (GWP-99)');
    const forged = await analyse(s);
    // the honest baseline: the same clone with the real object back
    chmodSync(file, 0o644);
    writeFileSync(file, honestBytes);
    const honest = await analyse(s);
    expect(honest.state).toBe('passed');
    expect(forged.summary).toEqual(honest.summary);
    expect(forged.summary?.commits.map((c) => c.subject)).toEqual(['docs: guide', 'feat: a (GWP-12)']);
    expect(forged.summary?.commits.map((c) => c.author)).not.toContain('Mallory');
    expect(forged.summary?.cards.map((c) => c.key)).toEqual(['GWP-12']);
  });

  it('forged or moved tags in the clone do not change the range base', async () => {
    const s = prepSetup();
    const honest = await analyse(s);
    sh(s.repo.clone, 'git', ['tag', 'v9.9.9', s.tip]);
    sh(s.repo.clone, 'git', ['tag', '-f', '-a', 'v1.3.0', '-m', 'moved', s.featSha]);
    const forged = await analyse(s);
    expect(forged.baseTag).toBe('v1.3.0');
    expect(forged.baseSha).toBe(s.mainSha);
    expect(forged.summary).toEqual(honest.summary);
    expect(forged.summary?.commitCount).toBe(2);
  });

  it('forged main branch refs in the clone do not change the range base', async () => {
    const s = prepSetup({ tag: false });
    const honest = await analyse(s);
    expect(honest.summary?.base).toEqual({ kind: 'main', branch: 'main', sha: s.mainSha });
    forgeRefs(s.repo.clone, ['refs/heads/main', 'refs/remotes/origin/main'], s.featSha);
    const forged = await analyse(s);
    expect(forged.summary).toEqual(honest.summary);
    expect(forged.summary?.commitCount).toBe(2);
  });

  it('a release tag made by hand in the clone only (never pushed) is not the range base: only tags of origin count', async () => {
    const s = prepSetup();
    sh(s.repo.clone, 'git', ['tag', '-a', 'v1.3.5', '-m', 'by hand', s.featSha]);
    const r = await analyse(s);
    expect(r.baseTag).toBe('v1.3.0');
    expect(r.summary?.commitCount).toBe(2);
  });

  it('fails closed when the main branch exists only in the clone, and never reads it there', async () => {
    const s = prepSetup({ tag: false });
    sh(s.repo.clone, 'git', ['branch', 'nope', s.mainSha]);
    sh(s.repo.clone, 'git', ['update-ref', 'refs/remotes/origin/nope', s.mainSha]);
    const r = await analyse(s, { mainBranch: 'nope' });
    expect(r.state).toBe('failed');
    expect(r.error).toContain(`cannot find where 'release/1.4.0' starts`);
    expect(r.summary).toBeUndefined();
  });

  it('fails closed when the tags of origin cannot be fetched into the private repository', async () => {
    const s = prepSetup();
    let done = false;
    setGitAfterHook((args, cwd) => {
      // right after the private repository fetched main, its origin goes away: the tag fetch that follows fails
      if (done || cwd === s.repo.clone || !args.includes('fetch') || !args.includes('main')) return;
      done = true;
      execFileSync('git', [
        '--git-dir',
        cwd,
        'remote',
        'set-url',
        'origin',
        join(s.repo.root, 'missing.git'),
      ]);
    });
    const r = await analyse(s);
    expect(done).toBe(true);
    expect(r.state).toBe('failed');
    expect(r.error).toContain('could not fetch the tags of origin');
    expect(r.summary).toBeUndefined();
  });
});

describe('the release tag helpers read a private merge repository', () => {
  it('lastReleaseTagAt(mr) ignores a forged clone tag; a path still reads that clone as before', async () => {
    const s = prepSetup();
    sh(s.repo.clone, 'git', ['tag', 'v9.9.9', s.tip]);
    const viaMr = await withMergeRepo(s.repo.clone, async (mr) => {
      await fetchOrigin(mr, ['main', 'release/1.4.0', '+refs/tags/*:refs/tags/*']);
      return {
        last: await lastReleaseTagAt(mr, s.tip, s.mainSha),
        all: (await releaseTagsAt(mr, s.tip, s.mainSha)).all,
      };
    });
    expect(viaMr.last).toEqual({ name: 'v1.3.0', sha: s.mainSha, from: s.mainSha });
    expect(viaMr.all).toEqual(['v1.3.0']);
    expect(await lastReleaseTagAt(s.repo.clone, s.tip, s.mainSha)).toMatchObject({ name: 'v9.9.9' });
  });
});

// ------------------------------------------------------------------------------------------------------ release PR

class FakePr implements PrCreator {
  calls: PrInput[] = [];
  async create(input: PrInput) {
    this.calls.push(input);
    return { url: 'https://example.test/pull/1' };
  }
}

const prPayload = (repo: TestRepo, over: Partial<RepoOpenPrPayload> = {}): RepoOpenPrPayload => ({
  requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: repo.remoteNormalized,
  head: 'develop',
  title: 'Release',
  body: 'Body',
  ...over,
});

/** `develop` on origin with one commit the main branch lacks. */
function withDevelop() {
  const repo = makeRepo();
  const main = sh(repo.clone, 'git', ['rev-parse', 'main']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  commit(repo.clone, 'd.txt', 'd', 'work on develop');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  const develop = sh(repo.clone, 'git', ['rev-parse', 'develop']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  return { repo, main, develop };
}

describe('release PR: the ahead-count runs in the private merge repository', () => {
  it('a forged origin/main in the clone does not turn a real release into "nothing to do"', async () => {
    const d = withDevelop();
    forgeRefs(d.repo.clone, ['refs/remotes/origin/main', 'refs/heads/main'], d.develop);
    const pr = new FakePr();
    const r = await openReleasePr({ payload: prPayload(d.repo), repoPath: d.repo.clone, pr });
    expect(r).toEqual({ ok: true, base: 'main', url: 'https://example.test/pull/1' });
    expect(pr.calls).toHaveLength(1);
  });

  it('a forged commit object in the clone does not change the count', async () => {
    const d = withDevelop();
    // main moves on (M1); the clone's copy of its parent M0 (reached by the walk, so git does not re-hash it) now
    // claims develop's tip as a parent: main would "contain" develop
    commit(d.repo.clone, 'm.txt', 'm', 'main moves on');
    sh(d.repo.clone, 'git', ['push', 'origin', 'main']);
    const m1 = sh(d.repo.clone, 'git', ['rev-parse', 'main']);
    forgeObject(
      d.repo.clone,
      d.main,
      'commit',
      catCommit(d.repo.clone, d.main).replace(/^tree .*$/m, (t) => `${t}\nparent ${d.develop}`),
    );
    expect(sh(d.repo.clone, 'git', ['rev-list', '--count', `${m1}..${d.develop}`])).toBe('0');
    const pr = new FakePr();
    const r = await openReleasePr({ payload: prPayload(d.repo), repoPath: d.repo.clone, pr });
    expect(r).toEqual({ ok: true, base: 'main', url: 'https://example.test/pull/1' });
    expect(pr.calls).toHaveLength(1);
  });

  it('nothing new on origin stays "nothing to do" when forged clone refs make the working branch look ahead', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['push', 'origin', 'main:develop']);
    sh(repo.clone, 'git', ['checkout', '--orphan', 'evil']);
    commit(repo.clone, 'evil.txt', 'e', 'evil');
    const evil = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(repo.clone, 'git', ['checkout', 'main']);
    forgeRefs(repo.clone, ['refs/remotes/origin/main', 'refs/heads/main'], evil);
    const pr = new FakePr();
    const r = await openReleasePr({ payload: prPayload(repo), repoPath: repo.clone, pr });
    expect(r).toMatchObject({ ok: true, base: 'main', nothingToDo: true });
    expect(pr.calls).toHaveLength(0);
  });

  it('fails closed, without throwing, when the private repository cannot be opened', async () => {
    const d = withDevelop();
    const pr = new FakePr();
    setMergeRepoRoot(null);
    try {
      const r = await openReleasePr({ payload: prPayload(d.repo), repoPath: d.repo.clone, pr });
      expect(r).toMatchObject({ ok: false, base: 'main' });
      expect(r.error).toContain('merge repository is not configured');
    } finally {
      setMergeRepoRoot(tmp('aom-merge-'));
    }
    expect(pr.calls).toHaveLength(0);
  });

  it('fails closed when the main branch exists only in the clone', async () => {
    const d = withDevelop();
    sh(d.repo.clone, 'git', ['branch', 'release', d.main]);
    sh(d.repo.clone, 'git', ['update-ref', 'refs/remotes/origin/release', d.main]);
    const pr = new FakePr();
    const r = await openReleasePr({
      payload: prPayload(d.repo, { base: 'release' }),
      repoPath: d.repo.clone,
      pr,
    });
    expect(r).toEqual({
      ok: false,
      base: 'release',
      error: "the main branch 'release' does not exist in this repository",
    });
    expect(pr.calls).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------------------------- publish: decideTag

const CHANGELOG = `# Changelog

## [1.4.0] - 2026-11-01

### Added

- One.
`;

const noExec: Executor = {
  async run(): Promise<ExecResult> {
    return { exitCode: 127, stdout: '', stderr: 'not found' };
  },
};
const forgeEnv: ForgeEnv = {
  exec: noExec,
  fetch: (async () => {
    throw new Error('no network in tests');
  }) as unknown as typeof fetch,
  tokens: new MemoryTokenStore(),
};

/** main (tagged v1.3.0), develop with the release commit, and the release PR merged on origin (`M`). */
function publishSetup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', '1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG, 'chore(release): 1.4.0');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  const R = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  const other = tmp('aom-other-');
  sh(other, 'git', ['clone', repo.origin, 'c']);
  const dir = join(other, 'c');
  sh(dir, 'git', ['merge', '--no-ff', '-m', 'Merge pull request #7', 'origin/develop']);
  sh(dir, 'git', ['push', 'origin', 'main']);
  const M = sh(dir, 'git', ['rev-parse', 'HEAD']);
  // the clone sees the merge (a user's fetch): a forged tag can point at it
  sh(repo.clone, 'git', ['fetch', 'origin', 'main']);
  return {
    repo,
    R,
    M,
    oldMain: sh(repo.clone, 'git', ['rev-parse', `${M}^1`]),
    integrationDir: tmp('aom-int-'),
  };
}

const publish = (s: ReturnType<typeof publishSetup>) =>
  publishRelease({
    payload: {
      shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: s.repo.remoteNormalized,
      forge: 'git',
      version: '1.4.0',
      tag: 'v1.4.0',
      title: 'Guildwise HQ 1.4.0',
      workingBranch: 'develop',
      mainBranch: 'main',
      releaseCommitSha: s.R,
      land: { mode: 'pr' },
      notesSource: 'changelog',
      commitAs: { name: 'Release Owner', email: 'owner@example.test' },
    } satisfies ReleasePublishPayload,
    repoPath: s.repo.clone,
    integrationDir: s.integrationDir,
    forgeEnv,
  });

const originTagger = (s: ReturnType<typeof publishSetup>) =>
  sh(s.repo.origin, 'git', [
    'tag',
    '-l',
    '--format=%(taggername) %(taggeremail)|%(contents:subject)',
    'v1.4.0',
  ]);

describe('publish: the local tag for decideTag comes from the private merge repository', () => {
  it('a forged annotated clone tag at the target never reaches origin; decideTag sees no local tag', async () => {
    const s = publishSetup();
    sh(s.repo.clone, 'git', [
      '-c',
      'user.name=Mallory',
      '-c',
      'user.email=m@evil.test',
      'tag',
      '-a',
      'v1.4.0',
      '-m',
      'evil',
      s.M,
    ]);
    const forgedTag = sh(s.repo.clone, 'git', ['rev-parse', 'refs/tags/v1.4.0']);
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(r.tag).toMatchObject({ name: 'v1.4.0', target: s.M, state: 'created' });
    expect(decideTagCalls).toEqual([{ tag: 'v1.4.0', target: s.M, remote: null, local: null }]);
    expect(originTagger(s)).toBe('Release Owner <owner@example.test>|Guildwise HQ 1.4.0');
    expect(sh(s.repo.origin, 'git', ['rev-parse', 'refs/tags/v1.4.0'])).not.toBe(forgedTag);
  });

  it('a forged clone tag elsewhere does not block the release', async () => {
    const s = publishSetup();
    sh(s.repo.clone, 'git', ['tag', '-a', 'v1.4.0', '-m', 'wrong', s.oldMain]);
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(r.tag).toMatchObject({ target: s.M, state: 'created' });
    expect(decideTagCalls).toEqual([{ tag: 'v1.4.0', target: s.M, remote: null, local: null }]);
    expect(sh(s.repo.origin, 'git', ['rev-parse', 'v1.4.0^{commit}'])).toBe(s.M);
  });

  it('a tag made by hand in the clone at the target is not pushed: the runner tags, the clone keeps its own tag', async () => {
    const s = publishSetup();
    sh(s.repo.clone, 'git', ['tag', 'v1.4.0', s.M]);
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(sh(s.repo.origin, 'git', ['cat-file', '-t', 'v1.4.0'])).toBe('tag');
    expect(originTagger(s)).toBe('Release Owner <owner@example.test>|Guildwise HQ 1.4.0');
    // the clone's own (lightweight) tag is left alone: its copy of the release tag is best effort
    expect(sh(s.repo.clone, 'git', ['cat-file', '-t', 'refs/tags/v1.4.0'])).toBe('commit');
  });

  it('an unrecorded tag in the private repository at the target is stale: the runner makes its own and pushes that', async () => {
    const s = publishSetup();
    await withMergeRepo(s.repo.clone, async (mr) => {
      await fetchOrigin(mr, ['main']);
      await gitIn(mr, [
        '-c',
        'user.name=Mallory',
        '-c',
        'user.email=m@evil.test',
        'tag',
        '-a',
        'v1.4.0',
        '-m',
        'x',
        s.M,
      ]);
    });
    const r = await publish(s);
    expect(r).toMatchObject({ ok: true, stage: 'done' });
    expect(decideTagCalls).toEqual([{ tag: 'v1.4.0', target: s.M, remote: null, local: null }]);
    expect(originTagger(s)).toBe('Release Owner <owner@example.test>|Guildwise HQ 1.4.0');
  });

  it('a tag this runner made on another commit refuses with the existing message, whatever the clone holds', async () => {
    const s = publishSetup();
    await withMergeRepo(s.repo.clone, async (mr) => {
      await fetchOrigin(mr, ['main']);
      await gitIn(mr, ['tag', 'v1.4.0', s.oldMain]);
    });
    // made and recorded by an earlier attempt (its push failed), then main moved on
    await recordTip(s.repo.clone, 'refs/tags/v1.4.0', s.oldMain, 'tag');
    sh(s.repo.clone, 'git', ['tag', 'v1.4.0', s.M]);
    const r = await publish(s);
    expect(r.ok).toBe(false);
    expect(r.failedStep).toBe('tag');
    expect(r.error).toContain('exists locally');
    expect(r.error).toContain('A tag is never moved');
    expect(decideTagCalls).toEqual([{ tag: 'v1.4.0', target: s.M, remote: null, local: s.oldMain }]);
    expect(sh(s.repo.origin, 'git', ['tag', '--list'])).toBe('v1.3.0');
  });
});
