import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitlinks, gitlinksAt } from '../src/git/gitlinks.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { PinMissingError, resolveSubmodulePins } from '../src/runs/submodule-pins.ts';
import { environmentNote } from '../src/testing/environment-note.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

interface Sent {
  type: string;
  payload: Record<string, any>;
}

const commitFile = (r: TestRepo, file: string, text: string): string => {
  writeFileSync(join(r.clone, file), text);
  sh(r.clone, 'git', ['add', '-A']);
  sh(r.clone, 'git', ['commit', '-m', `change ${file}`]);
  sh(r.clone, 'git', ['push', 'origin', 'HEAD']);
  return sh(r.clone, 'git', ['rev-parse', 'HEAD']);
};

/**
 * A (the card's repository, "cloud") holds B ("core") as a submodule at `core`, pinned at X; B's working branch has moved
 * on to Y since. C ("tools") is a third repository of the project that is not a submodule of A. A's card branch `card`
 * starts from A's main.
 */
function threeRepos() {
  const b = makeRepo();
  const a = makeRepo();
  const c = makeRepo();
  const x = sh(b.clone, 'git', ['rev-parse', 'HEAD']);
  sh(a.clone, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', b.origin, 'core']);
  sh(a.clone, 'git', ['add', '-A']);
  sh(a.clone, 'git', ['commit', '-m', 'add core']);
  sh(a.clone, 'git', ['push', 'origin', 'main']);
  sh(a.clone, 'git', ['config', '--remove-section', 'submodule.core']);
  const y = commitFile(b, 'later.txt', 'later\n');
  sh(a.clone, 'git', ['branch', 'card']);
  return { a, b, c, x, y };
}

/** Moves the gitlink `core` on A's branch `card` to `sha` (written straight into the index, like a pin bump). */
function bumpPinOnCard(a: TestRepo, sha: string): void {
  sh(a.clone, 'git', ['checkout', '-q', 'card']);
  sh(a.clone, 'git', ['update-index', '--cacheinfo', `160000,${sha},core`]);
  sh(a.clone, 'git', ['commit', '-m', 'bump core']);
  sh(a.clone, 'git', ['checkout', '-q', 'main']);
}

const rangeBase = 43000 + Math.floor(Math.random() * 1500);

function setup() {
  const repos = threeRepos();
  const { a, b, c } = repos;
  const clones = new Map([
    [a.remoteNormalized, a.clone],
    [b.remoteNormalized, b.clone],
    [c.remoteNormalized, c.clone],
  ]);
  const paths = runnerPaths(tmp());
  mkdirSync(paths.worktrees, { recursive: true });
  const sent: Sent[] = [];
  const mgr = new RunManager({
    paths,
    findRepo: async (n: string) => {
      const localPath = clones.get(n);
      return localPath ? { localPath } : undefined;
    },
    send: (type, payload) => sent.push({ type, payload }),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 3,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => ({ from: rangeBase, to: rangeBase + 400 }),
  });
  const ids = { a: randomUUID(), b: randomUUID(), c: randomUUID() };
  const start = (over: Record<string, unknown> = {}) => {
    const envId = randomUUID();
    return {
      envId,
      p: {
        envId,
        projectId: randomUUID(),
        projectKey: 'TOY',
        projectName: 'Toy',
        purpose: 'test' as const,
        requestId: randomUUID(),
        sources: [
          { repoId: ids.a, name: 'cloud', remoteUrlNormalized: a.remoteNormalized, branch: 'card' },
          { repoId: ids.b, name: 'core', remoteUrlNormalized: b.remoteNormalized, branch: 'main' },
          { repoId: ids.c, name: 'tools', remoteUrlNormalized: c.remoteNormalized, branch: 'main' },
        ],
        services: [],
        portRange: { from: rangeBase, to: rangeBase + 400 },
        ttlAt: new Date(Date.now() + 3600_000).toISOString(),
        allowDocker: false,
        cardRepo: { repoId: ids.a, baseBranch: 'main' },
        ...over,
      },
    };
  };
  return { ...repos, mgr, sent, ids, start };
}

const mgrs: RunManager[] = [];
afterEach(async () => {
  for (const m of mgrs.splice(0)) {
    for (const id of m.liveEnvIds()) await m.stop({ envId: id, reason: 'stopped' });
    m.shutdown();
  }
});

const lastStatus = (sent: Sent[], envId: string) =>
  [...sent].reverse().find((s) => s.type === 'run.status' && s.payload.envId === envId)?.payload;

const worktreeHead = (mgr: RunManager, envId: string, name: string): string => {
  const view = mgr.testEnvironment(envId);
  const src = view?.sources.find((s) => s.name === name);
  expect(src).toBeDefined();
  return src?.commit as string;
};

describe('test environment: a submodule repository runs at the pin of the card commit', () => {
  it('runs B at the commit A pins (X), not at its working branch (Y); C stays at its working branch', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const { p, envId } = t.start();
    expect(await t.mgr.startEnv(p)).toEqual({ ok: true });
    expect(t.x).not.toBe(t.y);
    expect(worktreeHead(t.mgr, envId, 'core')).toBe(t.x);
    // the worktree of B really is at X
    const info = t.mgr.testEnvironment(envId);
    expect(info?.sources.map((s) => s.name)).toEqual(['cloud', 'core', 'tools']); // order kept
    const status = lastStatus(t.sent, envId);
    const byId = new Map((status?.sources ?? []).map((s: any) => [s.repoId, s]));
    expect(byId.get(t.ids.a)).toEqual({
      repoId: t.ids.a,
      commit: sh(t.a.clone, 'git', ['rev-parse', 'card']),
      reason: { kind: 'card_branch' },
    });
    expect(byId.get(t.ids.b)).toEqual({
      repoId: t.ids.b,
      commit: t.x,
      reason: { kind: 'pinned', byRepoId: t.ids.a, byRepoName: 'cloud', path: 'core' },
    });
    // requirement 5: C is not a submodule of A, it runs at its working branch as before
    expect(byId.get(t.ids.c)).toEqual({
      repoId: t.ids.c,
      commit: sh(t.c.clone, 'git', ['rev-parse', 'main']),
      reason: { kind: 'working_branch', branch: 'main' },
    });
    // nothing was moved: B's working branch is still at Y, A's card branch where it was
    expect(sh(t.b.clone, 'git', ['rev-parse', 'main'])).toBe(t.y);
  });

  it('the worktree of B is checked out at X', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const { p, envId } = t.start();
    expect(await t.mgr.startEnv(p)).toEqual({ ok: true });
    const list = sh(t.b.clone, 'git', ['worktree', 'list', '--porcelain']);
    const run = list
      .split('\n\n')
      .map((blk) => blk.trim())
      .find((blk) => blk.includes(`run-${envId.slice(0, 8)}`));
    expect(run).toContain(`HEAD ${t.x}`);
  });

  it('uses the new pin when the card branch moves the gitlink from X to Z', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const z = t.y; // a commit of B that is in B's clone
    bumpPinOnCard(t.a, z);
    const { p, envId } = t.start();
    expect(await t.mgr.startEnv(p)).toEqual({ ok: true });
    expect(worktreeHead(t.mgr, envId, 'core')).toBe(z);
    const b = lastStatus(t.sent, envId)?.sources.find((s: any) => s.repoId === t.ids.b);
    expect(b.reason).toEqual({
      kind: 'pin_changed',
      byRepoId: t.ids.a,
      byRepoName: 'cloud',
      path: 'core',
      basePin: t.x,
    });
  });

  it('fetches a pin the clone of B lacks from its origin', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    // Z exists only on B's origin (pushed from another clone), not in the clone the runner uses
    const other = join(tmp(), 'other');
    sh(tmp(), 'git', ['clone', t.b.origin, other]);
    writeFileSync(join(other, 'z.txt'), 'z\n');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-m', 'z']);
    sh(other, 'git', ['push', 'origin', 'HEAD:main']);
    const z = sh(other, 'git', ['rev-parse', 'HEAD']);
    expect(() => sh(t.b.clone, 'git', ['cat-file', '-e', `${z}^{commit}`])).toThrow(); // not in B's clone yet
    bumpPinOnCard(t.a, z);
    const { p, envId } = t.start();
    expect(await t.mgr.startEnv(p)).toEqual({ ok: true });
    expect(worktreeHead(t.mgr, envId, 'core')).toBe(z);
  });

  it('does not start when the pin is not in the clone of B even after a fetch, and names path, repository and SHA', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const missing = 'abcdef0123456789abcdef0123456789abcdef01';
    bumpPinOnCard(t.a, missing);
    const before = sh(t.b.clone, 'git', ['worktree', 'list', '--porcelain']);
    const { p, envId } = t.start();
    const answer = await t.mgr.startEnv(p);
    expect(answer.ok).toBe(false);
    const head = (answer.error ?? '').slice(0, 300);
    expect(head).toContain('submodule core');
    expect(head).toContain('core');
    expect(head).toContain('cloud');
    expect(head).toContain(missing);
    expect(lastStatus(t.sent, envId)).toMatchObject({ state: 'failed' });
    // no worktree of B (nor of any other repository) was cut at another commit
    expect(sh(t.b.clone, 'git', ['worktree', 'list', '--porcelain'])).toBe(before);
    expect(sh(t.a.clone, 'git', ['worktree', 'list', '--porcelain'])).not.toContain(
      `run-${envId.slice(0, 8)}`,
    );
  });

  it('without a card repository (manual environments, older servers) every source runs at its branch with no reason', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const { p, envId } = t.start({ purpose: 'manual', cardRepo: undefined });
    expect(await t.mgr.startEnv(p)).toEqual({ ok: true });
    expect(worktreeHead(t.mgr, envId, 'core')).toBe(t.y);
    for (const s of lastStatus(t.sent, envId)?.sources ?? [])
      expect(Object.keys(s).sort()).toEqual(['commit', 'repoId']);
    expect(t.mgr.testEnvironment(envId)?.sources.every((s) => s.reason === undefined)).toBe(true);
  });
});

describe('resolveSubmodulePins', () => {
  it('lists only the repositories that are submodules of the card commit', async () => {
    const { a, b, c, x } = threeRepos();
    const cardCommit = sh(a.clone, 'git', ['rev-parse', 'card']);
    const pins = await resolveSubmodulePins({
      cardClone: a.clone,
      cardRepoId: 'A',
      cardRepoName: 'cloud',
      cardCommit,
      baseCommit: sh(a.clone, 'git', ['rev-parse', 'main']),
      sources: [
        { repoId: 'B', name: 'core', remoteUrlNormalized: b.remoteNormalized, clone: b.clone },
        { repoId: 'C', name: 'tools', remoteUrlNormalized: c.remoteNormalized, clone: c.clone },
      ],
    });
    expect([...pins.keys()]).toEqual(['B']);
    expect(pins.get('B')?.commit).toBe(x);
  });

  it('throws PinMissingError for a pin that is nowhere', async () => {
    const { a, b } = threeRepos();
    const missing = '0123456789abcdef0123456789abcdef01234567';
    bumpPinOnCard(a, missing);
    await expect(
      resolveSubmodulePins({
        cardClone: a.clone,
        cardRepoId: 'A',
        cardRepoName: 'cloud',
        cardCommit: sh(a.clone, 'git', ['rev-parse', 'card']),
        baseCommit: null,
        sources: [{ repoId: 'B', name: 'core', remoteUrlNormalized: b.remoteNormalized, clone: b.clone }],
      }),
    ).rejects.toThrow(PinMissingError);
  });

  it('reads gitlinks of a commit and of the index the same way', async () => {
    const { a, x } = threeRepos();
    const head = sh(a.clone, 'git', ['rev-parse', 'HEAD']);
    expect([...(await gitlinksAt(a.clone, head, ['core', 'README.md']))]).toEqual([['core', x]]);
    expect([...(await gitlinks(a.clone))]).toEqual([['core', x]]);
    expect((await gitlinksAt(a.clone, 'no-such-commit', ['core'])).size).toBe(0);
  });
});

describe('tester note', () => {
  const env = { mode: 'local' as const, envId: randomUUID(), suites: [], flakyRetry: 1 };
  it('lists every repository with its commit and the reason', () => {
    const text = environmentNote(env, {
      state: 'healthy',
      services: [],
      sources: [
        { name: 'cloud', branch: 'card', commit: 'a'.repeat(40), reason: { kind: 'card_branch' } },
        {
          name: 'core',
          branch: 'main',
          commit: 'b'.repeat(40),
          reason: { kind: 'pinned', byRepoId: randomUUID(), byRepoName: 'cloud', path: 'core' },
        },
        {
          name: 'tools',
          branch: 'main',
          commit: 'c'.repeat(40),
          reason: { kind: 'working_branch', branch: 'main' },
        },
      ],
    });
    expect(text).toContain(`- cloud: ${'a'.repeat(10)} (card branch)`);
    expect(text).toContain(`- core: ${'b'.repeat(10)} (pinned by cloud at core)`);
    expect(text).toContain(`- tools: ${'c'.repeat(10)} (working branch main)`);
  });

  it('keeps the old line for a source without a reason, and uses the brief when the runner has no view', () => {
    expect(
      environmentNote(env, {
        state: 'healthy',
        services: [],
        sources: [{ name: 'web', branch: 'b1', commit: 'd'.repeat(40) }],
      }),
    ).toContain(`- web: branch b1 @ ${'d'.repeat(10)}`);
    const brief = environmentNote({
      ...env,
      sources: [
        {
          name: 'core',
          commit: 'e'.repeat(40),
          reason: {
            kind: 'pin_changed',
            byRepoId: randomUUID(),
            byRepoName: 'cloud',
            path: 'core',
            basePin: null,
          },
        },
      ],
    });
    expect(brief).toContain(`- core: ${'e'.repeat(10)} (pin changed by this card (cloud at core))`);
  });
});
