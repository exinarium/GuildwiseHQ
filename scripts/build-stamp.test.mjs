import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUILT_APPS,
  buildState,
  ensureFreshBuild,
  installedLockfile,
  STAMP_FILE,
  sourceKey,
  writeStamp,
} from './build-stamp.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'build-stamp.mjs');
const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

const git = (root, ...args) =>
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    stdio: 'ignore',
  });
const put = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const commit = (root, message) => {
  git(root, 'add', '-A');
  git(root, 'commit', '-m', message);
};

function repo({ withGit = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'build-stamp-'));
  dirs.push(root);
  put(root, 'apps/server/src/a.ts', 'a');
  put(root, 'e2e/spec.ts', 'x');
  put(root, 'docs/a.md', 'x');
  put(root, '.gitignore', 'dist/\nnode_modules/\n');
  put(root, 'pnpm-lock.yaml', 'lockfileVersion: 1\n---\nlockfileVersion: 9\npackages: {}\n');
  put(root, 'node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9\npackages: {}\n');
  if (withGit) {
    git(root, 'init', '-q');
    commit(root, 'init');
  }
  return root;
}

function fakeDist(root, key) {
  for (const a of BUILT_APPS) {
    for (const f of a.files) put(root, join(a.dir, f), 'x');
    if (key) put(root, join(a.dir, STAMP_FILE), JSON.stringify({ v: 1, commit: 'abcdef1234', key }));
  }
}

describe('sourceKey', () => {
  test('ignores e2e and docs commits, follows app changes and tracked edits, ignores untracked files', () => {
    const root = repo();
    const base = sourceKey(root).key;
    put(root, 'e2e/spec.ts', 'changed');
    put(root, 'docs/a.md', 'changed');
    assert.equal(sourceKey(root).key, base);
    commit(root, 'e2e and docs');
    assert.equal(sourceKey(root).key, base);
    put(root, 'untracked.txt', 'new');
    assert.equal(sourceKey(root).key, base);
    put(root, 'apps/server/src/a.ts', 'edited');
    const edited = sourceKey(root).key;
    assert.notEqual(edited, base);
    commit(root, 'app change');
    assert.notEqual(sourceKey(root).key, base);
  });

  test('is null without git', () => {
    assert.equal(sourceKey(repo({ withGit: false })), null);
  });
});

describe('buildState', () => {
  test('missing, stale and current', () => {
    const root = repo();
    assert.ok(buildState(root, 'k').every((s) => s.state === 'missing'));
    fakeDist(root, null);
    assert.ok(buildState(root, 'k').every((s) => s.state === 'missing'));
    fakeDist(root, 'other');
    assert.ok(buildState(root, 'k').every((s) => s.state === 'stale'));
    fakeDist(root, 'k');
    assert.ok(buildState(root, 'k').every((s) => s.state === 'current'));
    rmSync(join(root, 'apps/server/dist/admin-create.mjs'));
    assert.equal(buildState(root, 'k')[0].state, 'missing');
  });
});

describe('installedLockfile', () => {
  test('equal to the last document, equal to a one-document file, differs, not installed', () => {
    const root = repo({ withGit: false });
    assert.equal(installedLockfile(root).ok, true);
    put(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\npackages: {}\n');
    assert.equal(installedLockfile(root).ok, true);
    put(root, 'node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9\npackages: {a: 1}\n');
    const differs = installedLockfile(root);
    assert.equal(differs.ok, false);
    assert.match(differs.line, /differs from what is installed.*an install is needed/);
    rmSync(join(root, 'node_modules/.pnpm/lock.yaml'));
    assert.match(installedLockfile(root).line, /not installed.*an install is needed/);
  });
});

describe('ensureFreshBuild', () => {
  test('current: no build call', () => {
    const root = repo();
    fakeDist(root, sourceKey(root).key);
    let calls = 0;
    assert.deepEqual(ensureFreshBuild(root, { build: () => calls++ }), { state: 'current' });
    assert.equal(calls, 0);
  });

  test('missing or stale: one build call, then built', () => {
    for (const stamp of [null, 'old']) {
      const root = repo();
      if (stamp) fakeDist(root, stamp);
      let calls = 0;
      const result = ensureFreshBuild(root, {
        build: (r) => {
          calls++;
          fakeDist(r, sourceKey(r).key);
        },
      });
      assert.equal(result.state, 'built');
      assert.equal(calls, 1);
    }
  });

  test('a build that does not fix it, or fails, stops with one line naming the command', () => {
    const root = repo();
    const noFix = ensureFreshBuild(root, { build: () => {} });
    const failed = ensureFreshBuild(root, {
      build: () => {
        throw Object.assign(new Error('x'), { status: 1 });
      },
    });
    const noBuild = ensureFreshBuild(root, { build: false });
    for (const r of [noFix, failed, noBuild]) {
      assert.equal(r.state, 'stop');
      assert.ok(!r.line.includes('\n'));
      assert.ok(r.line.includes('node scripts/build.mjs'));
    }
  });

  test('a lockfile mismatch stops with the lockfile line and no build call', () => {
    const root = repo();
    put(root, 'node_modules/.pnpm/lock.yaml', 'other\n');
    let calls = 0;
    const result = ensureFreshBuild(root, { build: () => calls++ });
    assert.equal(result.state, 'stop');
    assert.match(result.line, /differs from what is installed/);
    assert.equal(calls, 0);
  });
});

describe('CLI', () => {
  test('writes the stamp in a git repository and nothing without one', () => {
    const root = repo();
    const app = join(root, 'apps/web');
    mkdirSync(join(app, 'dist'), { recursive: true });
    assert.equal(writeStamp(app, root), true);
    assert.equal(
      JSON.parse(execFileSync('cat', [join(app, STAMP_FILE)], { encoding: 'utf8' })).key,
      sourceKey(root).key,
    );

    const bare = repo({ withGit: false });
    const bareApp = join(bare, 'apps/web');
    mkdirSync(join(bareApp, 'dist'), { recursive: true });
    assert.equal(writeStamp(bareApp, bare), false);
    assert.equal(existsSync(join(bareApp, STAMP_FILE)), false);
    // the script itself exits 0 with no git
    execFileSync('node', [SCRIPT], {
      cwd: bareApp,
      stdio: 'ignore',
      env: { ...process.env, GIT_DIR: join(bare, 'nope') },
    });
  });
});
