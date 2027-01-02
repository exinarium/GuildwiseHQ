import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type BootstrapStepPayload, STARTERS, type Starter } from '@aom/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type BootstrapDeps, BootstrapExecutor } from '../src/bootstrap/index.ts';
import {
  type AddStarterDeps,
  addStarterToRepo,
  fingerprint,
  linkTargetOk,
  starterCommitMessage,
} from '../src/toolchain/starter-add.ts';
import { StarterError } from '../src/toolchain/starter-run.ts';

const ID = 'capacitor-web-game';
const WEB = STARTERS.find((s) => s.id === ID) as Starter;
const writeText = (path: string) =>
  (WEB.create.steps.find((s) => s.kind === 'write' && s.path === path) as { text: string }).text;

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Up',
      GIT_AUTHOR_EMAIL: 'up@example.com',
      GIT_COMMITTER_NAME: 'Up',
      GIT_COMMITTER_EMAIL: 'up@example.com',
    },
  });

function put(dir: string, rel: string, data: string | Buffer, mode?: number) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), data);
  if (mode) chmodSync(join(dir, rel), mode);
}

const JAR = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x80, 0x00, 0x91]);

/** A small starter tree, as the create steps would leave it (ignored folders included). */
async function fakeCreate(_s: Starter, parent: string, name: string): Promise<string> {
  const dir = join(parent, name);
  put(dir, '.gitignore', 'node_modules/\nwww/\n');
  put(dir, 'README.md', '# starter readme\n');
  put(dir, 'package.json', `{"name":"${name}"}\n`);
  put(dir, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
  put(dir, 'shell/shell.js', writeText('shell/shell.js'));
  put(dir, 'docs/PLAYBOOK.md', '# playbook\n');
  put(dir, 'scripts/check.mjs', 'console.log("check")\n');
  put(dir, 'android/gradlew', '#!/bin/sh\n', 0o755);
  put(dir, 'android/build.gradle', 'apply plugin\n');
  put(dir, 'android/gradle/wrapper/gradle-wrapper.jar', JAR);
  put(dir, 'game/index.html', '<p>placeholder</p>');
  put(dir, 'game/README.md', 'placeholder');
  put(dir, 'node_modules/x/index.js', 'x');
  put(dir, 'www/index.html', 'built');
  return dir;
}

let root: string;
let repo: string;
let stageRoot: string;

function makeDeps(over: Partial<AddStarterDeps> = {}): AddStarterDeps & { create: ReturnType<typeof vi.fn> } {
  return {
    create: vi.fn(fakeCreate),
    stageRoot,
    identity: { name: 'Pat', email: 'pat@example.com' },
    identify: () => [],
    ...over,
  } as AddStarterDeps & { create: ReturnType<typeof vi.fn> };
}

/** Everything that tells whether the repository changed: HEAD, index, status, every file. */
function snapshot(dir: string) {
  const files: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const e of readdirSync(abs)) {
      if (rel === '' && e === '.git') continue;
      const p = join(abs, e);
      const r = rel ? `${rel}/${e}` : e;
      const st = lstatSync(p);
      if (st.isDirectory()) {
        files[`${r}/`] = 'dir';
        walk(p, r);
      } else
        files[r] = st.isSymbolicLink() ? 'link' : createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir, '');
  return {
    head: sh(dir, 'rev-parse', 'HEAD'),
    index: sh(dir, 'ls-files', '-s'),
    status: sh(dir, 'status', '--porcelain', '--untracked-files=all'),
    files,
  };
}

const gameHashes = (dir: string) => fingerprint(dir, ['game']);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'starter-add-'));
  repo = join(root, 'farm-game');
  stageRoot = join(root, 'stage');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  put(repo, 'README.md', 'The game files as uploaded.\n');
  put(repo, 'game/index.html', '<script src="game.js"></script>');
  put(repo, 'game/game.js', 'start()');
  put(repo, 'game/art/cow.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x80, 0xfe, 0x00]));
  put(repo, 'game/levels/one/map.json', '{}');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'Add the game files as uploaded');
});

describe('addStarterToRepo', () => {
  it('T1 adds the starter beside game/ in one commit and leaves game/ byte for byte the same', async () => {
    const before = gameHashes(repo);
    const oldHead = sh(repo, 'rev-parse', 'HEAD').trim();
    const d = makeDeps();
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r.status).toBe('added');
    if (r.status !== 'added') return;
    expect(d.create).toHaveBeenCalledOnce();
    expect(r.kept).toEqual(['README.md']);
    expect(r.added).toContain('android/gradle/wrapper/gradle-wrapper.jar');
    expect(
      r.added.some((p) => p.startsWith('game/') || p.startsWith('node_modules/') || p.startsWith('www/')),
    ).toBe(false);
    expect(readFileSync(join(repo, 'game/index.html'), 'utf8')).toBe('<script src="game.js"></script>');
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('The game files as uploaded.\n');
    expect(readFileSync(join(repo, 'android/gradle/wrapper/gradle-wrapper.jar'))).toEqual(JAR);
    expect(existsSync(join(repo, 'node_modules'))).toBe(false);
    expect(sh(repo, 'rev-list', '--count', `${oldHead}..HEAD`).trim()).toBe('1');
    expect(sh(repo, 'rev-parse', 'HEAD^').trim()).toBe(oldHead);
    const msg = sh(repo, 'log', '-1', '--format=%B');
    expect(msg).toContain('Add the capacitor-web-game app shell beside game/');
    expect(msg).toContain('- android/ (3 files)');
    expect(msg).toContain('Kept as it was: README.md');
    expect(msg).toContain('Starter: capacitor-web-game');
    expect(sh(repo, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Pat <pat@example.com>');
    expect(sh(repo, 'ls-tree', 'HEAD', 'android/gradlew')).toMatch(/^100755 /);
    expect(
      sh(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', oldHead, 'HEAD').trim().split('\n').sort(),
    ).toEqual(r.added);
    expect(sh(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(gameHashes(repo)).toEqual(before);
    expect(before.size).toBe(4);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('T2 a write-step file in the way stops before create runs and names every conflict', async () => {
    put(repo, 'shell/shell.js', 'mine');
    put(repo, 'package.json', '{"mine":true}');
    mkdirSync(join(repo, 'docs/PLAYBOOK.md'), { recursive: true });
    put(repo, 'docs/PLAYBOOK.md/keep', 'x');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'mine');
    const snap = snapshot(repo);
    const d = makeDeps();
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r.status).toBe('conflict');
    if (r.status !== 'conflict') return;
    expect(r.paths).toEqual(['docs/PLAYBOOK.md', 'package.json', 'shell/shell.js']);
    for (const p of r.paths) expect(r.message).toContain(p);
    expect(r.message).toContain('Nothing was changed');
    expect(d.create).not.toHaveBeenCalled();
    expect(snapshot(repo)).toEqual(snap);
  });

  it('T2b a generated file in the way is found after staging; nothing changes and the stage is removed', async () => {
    put(repo, 'android/build.gradle', 'mine');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'mine');
    const snap = snapshot(repo);
    const d = makeDeps();
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r).toMatchObject({ status: 'conflict', paths: ['android/build.gradle'] });
    expect(d.create).toHaveBeenCalledOnce();
    expect(snapshot(repo)).toEqual(snap);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('T2c a path the repository .gitignore ignores is a conflict', async () => {
    put(repo, '.gitignore', 'android/\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'ignore');
    const snap = snapshot(repo);
    const r = await addStarterToRepo(ID, repo, 'farm-game', makeDeps());
    // .gitignore itself differs too
    expect(r.status).toBe('conflict');
    expect(snapshot(repo)).toEqual(snap);
  });

  it('T3 a file with identical bytes is not a conflict and is not in the commit', async () => {
    put(repo, 'shell/shell.js', writeText('shell/shell.js'));
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'same');
    const r = await addStarterToRepo(ID, repo, 'farm-game', makeDeps());
    expect(r.status).toBe('added');
    if (r.status !== 'added') return;
    expect(r.identical).toEqual(['shell/shell.js']);
    expect(r.added).not.toContain('shell/shell.js');
  });

  it('copies a link the starter tools leave inside the project as a link, as a new project commits it', async () => {
    const withLink = async (s: Starter, parent: string, name: string) => {
      const dir = await fakeCreate(s, parent, name);
      mkdirSync(join(dir, 'ios/App/CapApp-SPM/symlinks'), { recursive: true });
      symlinkSync('../../../../node_modules/x', join(dir, 'ios/App/CapApp-SPM/symlinks/capacitor-ios'));
      return dir;
    };
    const before = gameHashes(repo);
    const r = await addStarterToRepo(ID, repo, 'farm-game', makeDeps({ create: vi.fn(withLink) }));
    expect(r.status).toBe('added');
    if (r.status !== 'added') return;
    const link = 'ios/App/CapApp-SPM/symlinks/capacitor-ios';
    expect(r.added).toContain(link);
    expect(lstatSync(join(repo, link)).isSymbolicLink()).toBe(true);
    expect(sh(repo, 'ls-tree', 'HEAD', link)).toMatch(/^120000 /);
    expect(sh(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(gameHashes(repo)).toEqual(before);

    // the same link already there is identical on a fresh repository run; another target is a conflict
    const other = join(root, 'other');
    mkdirSync(other);
    sh(other, 'init', '-q', '-b', 'main');
    put(other, 'game/index.html', 'g');
    mkdirSync(join(other, 'ios/App/CapApp-SPM/symlinks'), { recursive: true });
    symlinkSync('../../../../elsewhere', join(other, link));
    sh(other, 'add', '-A');
    sh(other, 'commit', '-q', '-m', 'mine');
    const snap = snapshot(other);
    const c = await addStarterToRepo(ID, other, 'farm-game', makeDeps({ create: vi.fn(withLink) }));
    expect(c).toMatchObject({ status: 'conflict', paths: [link] });
    expect(snapshot(other)).toEqual(snap);
  });

  it('refuses a staged link that leaves the project; nothing is written', async () => {
    const snap = snapshot(repo);
    const d = makeDeps({
      create: vi.fn(async (s: Starter, parent: string, name: string) => {
        const dir = await fakeCreate(s, parent, name);
        symlinkSync('/etc/passwd', join(dir, 'shell/out'));
        return dir;
      }),
    });
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('shell/out is a link that leaves'),
    });
    expect(snapshot(repo)).toEqual(snap);
  });

  it('accepts only relative link targets that stay inside the project, outside .git', () => {
    expect(linkTargetOk('ios/App/l', '../../node_modules/x')).toBe(true);
    expect(linkTargetOk('ios/App/l', '../../../x')).toBe(false);
    expect(linkTargetOk('l', '..')).toBe(false);
    expect(linkTargetOk('a/l', '/etc')).toBe(false);
    expect(linkTargetOk('a/l', '../.git/config')).toBe(false);
    expect(linkTargetOk('a/l', '')).toBe(false);
    expect(linkTargetOk('a/l', 'b\\c')).toBe(false);
  });

  it('T4 a second run changes nothing, makes no commit and says the starter is present', async () => {
    const first = await addStarterToRepo(ID, repo, 'farm-game', makeDeps());
    expect(first.status).toBe('added');
    const snap = snapshot(repo);
    const d = makeDeps();
    const again = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(again).toEqual({ status: 'present', sha: first.status === 'added' ? first.sha : '' });
    expect(d.create).not.toHaveBeenCalled();
    expect(snapshot(repo)).toEqual(snap);
  });

  it('T4b a project born from the starter (identified) is present without running anything', async () => {
    const d = makeDeps({ identify: () => [ID] });
    expect(await addStarterToRepo(ID, repo, 'farm-game', d)).toEqual({ status: 'present', sha: null });
    expect(d.create).not.toHaveBeenCalled();
  });

  it('T5 a failing create command leaves the repository as it was and removes the stage', async () => {
    const snap = snapshot(repo);
    const d = makeDeps({
      create: vi.fn(async (s: Starter, parent: string, name: string) => {
        await fakeCreate(s, parent, name);
        throw new StarterError(ID, 'create step 3', 'node scripts/build-web.mjs', 'boom');
      }),
    });
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r.status).toBe('failed');
    expect(r.status === 'failed' && r.message).toContain('build-web.mjs');
    expect(snapshot(repo)).toEqual(snap);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it.each([
    ['the third write', (w: string, n: number) => n === 3 && w.startsWith('write ')],
    ['git add', (w: string) => w === 'git add'],
    ['the commit', (w: string) => w === 'commit'],
  ])('T5b a failure at %s is rolled back completely', async (_label, when) => {
    const snap = snapshot(repo);
    let n = 0;
    const d = makeDeps({
      beforeWrite: (w) => {
        if (w.startsWith('write ')) n += 1;
        if (when(w, n)) throw new Error('stopped');
      },
    });
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r).toMatchObject({ status: 'failed' });
    expect(r.status === 'failed' && r.message).toContain('The repository is as it was');
    expect(snapshot(repo)).toEqual(snap);
  });

  it('T6 a starter the catalogue does not allow, and an unknown one, are refused before anything runs', async () => {
    const snap = snapshot(repo);
    const d = makeDeps();
    const a = await addStarterToRepo('nextjs', repo, 'farm-game', d);
    expect(a).toMatchObject({ status: 'refused', reason: 'not_allowed' });
    expect(a.status === 'refused' && a.message).toContain(
      "'nextjs' cannot be added to an existing repository",
    );
    const b = await addStarterToRepo('nope', repo, 'farm-game', d);
    expect(b.status === 'refused' && b.message).toBe("'nope' is not a starter in the stack catalogue");
    expect(d.create).not.toHaveBeenCalled();
    expect(snapshot(repo)).toEqual(snap);
  });

  it('T7 a symlinked folder in the way is a conflict and nothing is written through it', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(repo, 'shell'));
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-q', '-m', 'link');
    const r = await addStarterToRepo(ID, repo, 'farm-game', makeDeps());
    expect(r).toMatchObject({ status: 'conflict' });
    expect(r.status === 'conflict' && r.paths).toContain('shell/shell.js');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('T7b a dirty worktree is refused and nothing runs', async () => {
    put(repo, 'notes.txt', 'wip');
    const d = makeDeps();
    const r = await addStarterToRepo(ID, repo, 'farm-game', d);
    expect(r).toMatchObject({ status: 'refused', reason: 'dirty' });
    expect(d.create).not.toHaveBeenCalled();
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('wip');
  });

  it('T8 commits the same files, modes and blobs as a new project created from the starter', async () => {
    const r = await addStarterToRepo(ID, repo, 'farm-game', makeDeps());
    expect(r.status).toBe('added');
    // the same create through the bootstrap path of a new project
    const origin = join(root, 'origin.git');
    const clone = join(root, 'farm-game-new');
    sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
    sh(root, 'clone', '-q', origin, clone);
    const bootDeps: BootstrapDeps = {
      repoRoot: () => root,
      createRepo: vi.fn(),
      createLocalRepo: vi.fn(),
      cloneRepo: vi.fn(),
      ensureTools: vi.fn(async () => []),
      createStarter: fakeCreate,
      cloneOf: async () => clone,
      identify: () => [],
    } as unknown as BootstrapDeps;
    const base = {
      jobId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01',
      attempt: 1,
      projectId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d02',
      projectKey: 'FARM',
      projectName: 'Farm',
      repository: { kind: 'local', name: 'farm-game' },
      workingBranch: 'main',
      commitAs: { name: 'Pat', email: 'pat@example.com' },
      repoName: 'farm-game',
    };
    const ex = new BootstrapExecutor(bootDeps);
    expect((await ex.run({ ...base, step: 'starter', starter: { id: ID } } as BootstrapStepPayload)).ok).toBe(
      true,
    );
    expect((await ex.run({ ...base, step: 'commit' } as BootstrapStepPayload)).ok).toBe(true);
    const tree = (dir: string) =>
      sh(dir, 'ls-tree', '-r', 'HEAD')
        .trim()
        .split('\n')
        .filter((l) => !/\t(game\/|README\.md$)/.test(l));
    const added = tree(repo).filter((l) => !/\tgame\//.test(l));
    expect(added).toEqual(tree(clone));
    expect(added.some((l) => l.endsWith('\tpnpm-lock.yaml'))).toBe(true);
    expect(added.some((l) => l.endsWith('\tdocs/PLAYBOOK.md'))).toBe(true);
  });
});

describe('starterCommitMessage', () => {
  it('T9 groups by first segment, names kept files, ends with the trailer and names no product', () => {
    const msg = starterCommitMessage(
      ID,
      ['android/a', 'android/b', 'docs/PLAYBOOK.md', 'package.json', '.gitignore'],
      ['README.md'],
      ['game'],
    );
    expect(msg).toBe(
      [
        'Add the capacitor-web-game app shell beside game/',
        '',
        'Added (5 files):',
        '- android/ (2 files)',
        '- docs/PLAYBOOK.md',
        '- .gitignore, package.json',
        'Kept as it was: README.md',
        'game/ is unchanged.',
        '',
        'Starter: capacitor-web-game',
        '',
      ].join('\n'),
    );
    expect(msg.toLowerCase()).not.toMatch(/guildwise|aom|agent|claude/);
  });
});
