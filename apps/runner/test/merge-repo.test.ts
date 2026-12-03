import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNNER_PRIVATE } from '../src/adapters/claude-policy.ts';
import { appRepos } from '../src/forge/app-repos.ts';
import { type SshEnv, SshSettingsStore } from '../src/forge/ssh.ts';
import { setGitAfterHook } from '../src/git/git.ts';
import {
  casLocalRef,
  cloneRootOf,
  commitMerge,
  gitIn,
  ingest,
  MERGE_REPO_DIR,
  MergeRepoError,
  mergeTrees,
  pushFrom,
  setMergeRepoRoot,
  setMergeRepoSsh,
  withMergeRepo,
} from '../src/git/merge-repo.ts';
import { syncMainIntoWorking } from '../src/git/sync-main.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => {
  setGitAfterHook(null);
  setMergeRepoSsh(() => undefined);
});

const commitIn = (dir: string, file: string, text: string, msg: string) => {
  writeFileSync(join(dir, file), text);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-m', msg]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']);
};

/** Overwrites the loose object `tree` of `repo` with a tree that also holds `evil.txt` (same id, other content). */
function forgeTree(repo: string, tree: string) {
  const entries = sh(repo, 'git', ['ls-tree', tree]);
  const blob = entries.split('\n')[0]?.split(/\s+/)[2] ?? '';
  const forged = execFileSync('git', ['mktree'], {
    cwd: repo,
    input: `${entries}\n100644 blob ${blob}\tevil.txt\n`,
    encoding: 'utf8',
  }).trim();
  const raw = execFileSync('git', ['cat-file', 'tree', forged], { cwd: repo });
  const file = join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
  chmodSync(file, 0o644);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`tree ${raw.length}\0`), raw])));
  return file;
}

function syncSetup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['checkout', '-b', 'work']);
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'work']);
  sh(repo.clone, 'git', ['checkout', 'main']);
  // main moves from the shared clone itself, so the new objects are loose there
  commitIn(repo.clone, 'main-only.txt', 'from main\n', 'main moves');
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  const tree = sh(repo.clone, 'git', ['rev-parse', 'HEAD^{tree}']);
  // work moves elsewhere: a real three-way merge
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  sh(other, 'git', ['checkout', 'work']);
  commitIn(other, 'work-only.txt', 'from work\n', 'work moves');
  sh(other, 'git', ['push', 'origin', 'work']);
  const input = {
    repoPath: repo.clone,
    mainBranch: 'main',
    workingBranch: 'work',
    ref: 'TOY-1',
    integrationDir: join(tmp(), 'i'),
  };
  // what a merge of the real content gives
  sh(other, 'git', ['fetch', 'origin']);
  sh(other, 'git', ['merge', '--no-ff', '-m', 'Merge main into work', 'origin/main']);
  const expected = sh(other, 'git', ['rev-parse', 'HEAD^{tree}']);
  return { repo, tree, input, expected };
}

const mergeRoot = (): string => {
  const d = mkdtempSync(join(tmp(), 'mroot-'));
  setMergeRepoRoot(d);
  return d;
};

describe('D1: the private merge repository ignores what is forged in the shared store', () => {
  it('sync-main: a swapped tree object under origin’s id never reaches origin', async () => {
    const t = syncSetup();
    const root = mergeRoot();
    forgeTree(t.repo.clone, t.tree);
    // the attack is real: the shared clone now shows the forged content under origin's id
    sh(t.repo.clone, 'git', ['fetch', 'origin', 'work']);
    const inShared = sh(t.repo.clone, 'git', ['merge-tree', '--write-tree', 'origin/work', 'main']);
    expect(inShared).not.toBe(t.expected);
    const out = await syncMainIntoWorking(t.input);
    expect(out.kind).toBe('merged_into_working');
    const files = sh(t.repo.origin, 'git', ['ls-tree', '-r', '--name-only', 'work']);
    expect(files).not.toContain('evil.txt');
    expect(sh(t.repo.origin, 'git', ['rev-parse', 'work^{tree}'])).toBe(t.expected);
    // the private repository holds origin's real tree under that id
    const [repoDir] = readdirSync(root);
    const real = sh(join(root, repoDir as string), 'git', [
      '--git-dir',
      join(root, repoDir as string),
      'ls-tree',
      '--name-only',
      t.tree,
    ]);
    expect(real).not.toContain('evil.txt');
  });

  it('sync-main: objects/info/alternates in the shared clone has no effect on the private repository', async () => {
    const t = syncSetup();
    const root = mergeRoot();
    const evilStore = join(tmp(), 'evil-objects');
    mkdirSync(evilStore, { recursive: true });
    mkdirSync(join(t.repo.clone, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(t.repo.clone, '.git', 'objects', 'info', 'alternates'), `${evilStore}\n`);
    const out = await syncMainIntoWorking(t.input);
    expect(out.kind).toBe('merged_into_working');
    expect(sh(t.repo.origin, 'git', ['rev-parse', 'work^{tree}'])).toBe(t.expected);
    const [repoDir] = readdirSync(root);
    expect(existsSync(join(root, repoDir as string, 'objects', 'info', 'alternates'))).toBe(false);
  });
});

describe('D1: the private repository', () => {
  it('lives under <root>/<key>.git, is bare, has no alternates, and is recreated when one is planted', async () => {
    const repo = makeRepo();
    const root = mergeRoot();
    const path = await withMergeRepo(repo.clone, async (mr) => mr.path);
    expect(path.startsWith(`${root}/`)).toBe(true);
    expect(path).toMatch(/\/[0-9a-f]{24}\.git$/);
    expect(sh(path, 'git', ['--git-dir', path, 'rev-parse', '--is-bare-repository'])).toBe('true');
    expect(existsSync(join(path, 'objects', 'info', 'alternates'))).toBe(false);
    expect(RUNNER_PRIVATE).toContain(MERGE_REPO_DIR);
    mkdirSync(join(path, 'objects', 'info'), { recursive: true });
    writeFileSync(join(path, 'objects', 'info', 'alternates'), '/somewhere\n');
    await withMergeRepo(repo.clone, async () => undefined);
    expect(existsSync(join(path, 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('is not configured: every use fails closed', async () => {
    const repo = makeRepo();
    setMergeRepoRoot(null);
    await expect(withMergeRepo(repo.clone, async () => 1)).rejects.toBeInstanceOf(MergeRepoError);
    mergeRoot();
  });

  it('refuses a tip that differs from the recorded sha before fetching anything', async () => {
    const repo = makeRepo();
    mergeRoot();
    const tip = commitIn(repo.clone, 'a.txt', 'a\n', 'a');
    await withMergeRepo(repo.clone, async (mr) => {
      const r = await ingest(mr, tip, { recorded: 'f'.repeat(40), what: 'the card branch' });
      expect(r).toMatchObject({ ok: false });
      expect(!r.ok && r.reason).toMatch(/last recorded ffffffffff/);
      const refs = sh(mr.path, 'git', ['--git-dir', mr.path, 'for-each-ref', 'refs/guildwise/ingest']);
      expect(refs).toBe('');
      expect((await ingest(mr, tip, { recorded: tip, what: 'the card branch' })).ok).toBe(true);
    });
  });

  it('moves a local ref only by compare-and-swap: a moved ref is refused', async () => {
    const repo = makeRepo();
    mergeRoot();
    const base = sh(repo.clone, 'git', ['rev-parse', 'main']);
    sh(repo.clone, 'git', ['checkout', '-b', 'side']);
    const next = commitIn(repo.clone, 's.txt', 's\n', 'side');
    sh(repo.clone, 'git', ['checkout', 'main']);
    sh(repo.clone, 'git', ['branch', 'target', base]);
    const moved = commitIn(repo.clone, 'm.txt', 'm\n', 'moved');
    sh(repo.clone, 'git', ['branch', '-f', 'other', moved]);
    sh(repo.clone, 'git', ['branch', '-f', 'target', moved]);
    await withMergeRepo(repo.clone, async (mr) => {
      // expected old = base, but the ref is at `moved`
      const r = await casLocalRef(mr, 'target', next, base, 'test');
      expect(r.ok).toBe(false);
      expect(sh(repo.clone, 'git', ['rev-parse', 'target'])).toBe(moved);
    });
  });

  it('a push from the private repository to an app repository is refused, also with safe.bareRepository=explicit', async () => {
    const repo = makeRepo();
    mergeRoot();
    appRepos.forRoot(repo.root).set(repo.remoteNormalized, {
      integrationId: '0b9f3c0e-1d2a-4c1b-9a51-6f0e2a7d8c11',
      label: 'Guild Bot',
    });
    const tip = sh(repo.clone, 'git', ['rev-parse', 'main']);
    const before = sh(repo.origin, 'git', ['for-each-ref']);
    const saved = {
      n: process.env.GIT_CONFIG_COUNT,
      k: process.env.GIT_CONFIG_KEY_0,
      v: process.env.GIT_CONFIG_VALUE_0,
    };
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'safe.bareRepository';
    process.env.GIT_CONFIG_VALUE_0 = 'explicit';
    try {
      await withMergeRepo(repo.clone, async (mr) => {
        await ingest(mr, tip, { what: 'main' });
        const r = await pushFrom(mr, tip, 'refs/heads/other');
        expect(r.exitCode).toBe(128);
        expect(r.stderr).toContain("posts as the app 'Guild Bot'");
      });
    } finally {
      for (const [k, v] of [
        ['GIT_CONFIG_COUNT', saved.n],
        ['GIT_CONFIG_KEY_0', saved.k],
        ['GIT_CONFIG_VALUE_0', saved.v],
      ] as const)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      appRepos.clear();
    }
    expect(sh(repo.origin, 'git', ['for-each-ref'])).toBe(before);
  });

  it('cloneRootOf finds the clone from a worktree', async () => {
    const repo = makeRepo();
    expect(await cloneRootOf(repo.clone)).toBe(repo.clone);
  });
});

describe('D1: commitMerge is byte-for-byte what git merge --no-ff makes', () => {
  const when = {
    GIT_AUTHOR_NAME: 'Merger',
    GIT_AUTHOR_EMAIL: 'merger@example.test',
    GIT_COMMITTER_NAME: 'Merger',
    GIT_COMMITTER_EMAIL: 'merger@example.test',
    GIT_AUTHOR_DATE: '2020-01-02T03:04:05Z',
    GIT_COMMITTER_DATE: '2020-01-02T03:04:05Z',
  };
  for (const [name, title, flags] of [
    ['plain', 'Merge b into a', []],
    ['sign-off', 'Merge b into a for release 1', ['--signoff']],
    ['trailing blanks and blank lines', 'Merge b into a   \n\n\n', []],
  ] as const) {
    it(name, async () => {
      const repo = makeRepo();
      mergeRoot();
      sh(repo.clone, 'git', ['switch', '-c', 'a']);
      const a = commitIn(repo.clone, 'a.txt', 'a\n', 'a');
      sh(repo.clone, 'git', ['switch', '-c', 'b', 'main']);
      const b = commitIn(repo.clone, 'b.txt', 'b\n', 'b');
      sh(repo.clone, 'git', ['switch', 'a']);
      execFileSync('git', ['merge', '--no-ff', ...flags, '-m', title, b], {
        cwd: repo.clone,
        env: { ...process.env, ...when },
        stdio: 'ignore',
      });
      const expected = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
      const mine = await withMergeRepo(repo.clone, async (mr) => {
        await ingest(mr, a, { what: 'a' });
        await ingest(mr, b, { what: 'b' });
        const m = await mergeTrees(mr, a, b);
        if (m.kind !== 'clean') throw new Error('not clean');
        return commitMerge(mr, {
          tree: m.tree,
          parents: [a, b],
          message: title,
          signOff: flags.length > 0,
          env: when,
        });
      });
      expect(mine).toBe(expected);
    });
  }

  it('a merge=union file merges cleanly, as it does in a checkout', async () => {
    const repo = makeRepo();
    mergeRoot();
    sh(repo.clone, 'git', ['switch', '-c', 'a']);
    writeFileSync(join(repo.clone, '.gitattributes'), 'LOG.md merge=union\n');
    commitIn(repo.clone, 'LOG.md', 'one\n', 'base log');
    const base = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const a = commitIn(repo.clone, 'LOG.md', 'one\nfrom a\n', 'a');
    sh(repo.clone, 'git', ['switch', '-c', 'b', base]);
    const b = commitIn(repo.clone, 'LOG.md', 'one\nfrom b\n', 'b');
    const r = await withMergeRepo(repo.clone, async (mr) => {
      await ingest(mr, a, { what: 'a' });
      await ingest(mr, b, { what: 'b' });
      return mergeTrees(mr, a, b);
    });
    expect(r.kind).toBe('clean');
  });
});

describe('the merge repository ssh command comes from the runner, never from the clone', () => {
  const SSH_URL = 'git@example.test:acme/web.git';
  const runnerSsh = (): SshEnv => {
    const dir = tmp('aom-mr-ssh-');
    const key = join(dir, 'id');
    writeFileSync(key, 'PRIVATE');
    const settings = new SshSettingsStore(join(dir, 'secrets', 'git-ssh.json'));
    settings.set('example.test', { default: 'ssh', key: 'path', keyPath: key });
    return { settings, knownHosts: join(dir, 'secrets', 'known_hosts'), home: join(dir, 'home') };
  };
  const sshCommandOf = (path: string): string => {
    try {
      return execFileSync('git', ['--git-dir', path, 'config', '--get', 'core.sshCommand'], {
        encoding: 'utf8',
      }).trim();
    } catch {
      return '';
    }
  };

  it('an ssh origin gets the runner command; a foreign clone command is never copied or run', async () => {
    const repo = makeRepo();
    mergeRoot();
    const pwned = join(tmp(), 'pwned');
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', SSH_URL]);
    sh(repo.clone, 'git', ['config', 'core.sshCommand', `touch ${pwned}; ssh`]);
    const ssh = runnerSsh();
    setMergeRepoSsh(() => ssh);
    const path = await withMergeRepo(repo.clone, async (mr) => mr.path);
    const cmd = sshCommandOf(path);
    expect(cmd).toContain('UserKnownHostsFile=');
    expect(cmd).toContain(ssh.knownHosts);
    expect(cmd).not.toContain('pwned');
    expect(existsSync(pwned)).toBe(false);
  });

  it('a real fetch over ssh runs the runner command, never the clone one', async () => {
    const repo = makeRepo();
    mergeRoot();
    // a fake ssh that logs its args and serves origin from a local folder
    const serveRoot = tmp('aom-mr-serve-');
    mkdirSync(join(serveRoot, 'acme'));
    symlinkSync(repo.origin, join(serveRoot, 'acme', 'web.git'));
    const log = join(tmp('aom-mr-sshlog-'), 'log');
    writeFileSync(log, '');
    const bin = join(tmp('aom-mr-fakessh-'), 'ssh');
    writeFileSync(
      bin,
      `#!/bin/sh\necho "$@" >> '${log}'\nfor last; do :; done\ncd '${serveRoot}' && exec sh -c "$last"\n`,
    );
    chmodSync(bin, 0o755);
    const pwned = join(tmp(), 'pwned');
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', SSH_URL]);
    sh(repo.clone, 'git', ['config', 'core.sshCommand', `touch ${pwned}; ssh`]);
    const ssh = { ...runnerSsh(), sshBin: bin };
    setMergeRepoSsh(() => ssh);
    const r = await withMergeRepo(repo.clone, (mr) => gitIn(mr, ['fetch', '--no-tags', 'origin', 'main']));
    expect(r.exitCode).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('UserKnownHostsFile=');
    expect(existsSync(pwned)).toBe(false);
  });

  it('https, or no runner ssh settings: core.sshCommand is unset', async () => {
    const repo = makeRepo();
    mergeRoot();
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', SSH_URL]);
    const ssh = runnerSsh();
    setMergeRepoSsh(() => ssh);
    const path = await withMergeRepo(repo.clone, async (mr) => mr.path);
    expect(sshCommandOf(path)).not.toBe('');
    setMergeRepoSsh(() => undefined);
    await withMergeRepo(repo.clone, async () => undefined);
    expect(sshCommandOf(path)).toBe('');
    setMergeRepoSsh(() => ssh);
    sh(repo.clone, 'git', ['remote', 'set-url', 'origin', 'https://example.test/acme/web.git']);
    await withMergeRepo(repo.clone, async () => undefined);
    expect(sshCommandOf(path)).toBe('');
  });
});
