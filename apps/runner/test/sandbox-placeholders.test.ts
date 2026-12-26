import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createSandboxPlaceholders,
  SANDBOX_COMMONDIR_STUB,
  SANDBOX_GIT_INFO_MARKER,
  SANDBOX_PROTECTED_DIRS,
  SANDBOX_PROTECTED_FILES,
  SANDBOX_PROTECTED_GIT_DIRS,
  SANDBOX_PROTECTED_GIT_FILES,
  SANDBOX_PROTECTED_GIT_INFO_FILES,
  SCRUB_STUB_DIRS,
} from '../src/adapters/sandbox-placeholders.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

describe('sandbox placeholders for a read-only worktree (hotfix #72)', () => {
  it('creates the missing protected names, keeps existing ones, and removes only what it made', () => {
    const cwd = tmp();
    writeFileSync(join(cwd, '.gitmodules'), '[submodule "a"]\n');
    mkdirSync(join(cwd, '.vscode'));
    const drop = createSandboxPlaceholders(cwd);
    for (const n of [...SANDBOX_PROTECTED_FILES, ...SANDBOX_PROTECTED_DIRS])
      expect(existsSync(join(cwd, n))).toBe(true);
    drop();
    for (const n of SANDBOX_PROTECTED_FILES.filter((x) => x !== '.gitmodules'))
      expect(existsSync(join(cwd, n)), n).toBe(false);
    expect(existsSync(join(cwd, '.idea'))).toBe(false);
    // what was there before stays
    expect(readFileSync(join(cwd, '.gitmodules'), 'utf8')).toContain('submodule');
    expect(existsSync(join(cwd, '.vscode'))).toBe(true);
  });

  it('does not remove a placeholder the shift filled with content', () => {
    const cwd = tmp();
    const drop = createSandboxPlaceholders(cwd);
    drop();
    expect(existsSync(join(cwd, '.bashrc'))).toBe(false);
    const again = createSandboxPlaceholders(cwd);
    chmodSync(join(cwd, '.bashrc'), 0o644);
    writeFileSync(join(cwd, '.bashrc'), 'echo hi');
    again();
    expect(existsSync(join(cwd, '.bashrc'))).toBe(true);
  });

  it('with the scrub (1.10.0 default): makes its extra mount points, and the .git locks only in a standalone repository', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, '.git'));
    const drop = createSandboxPlaceholders(cwd);
    for (const n of ['scripts', '.github', '.mcp.json', 'package.json', '.env', 'pnpm-lock.yaml'])
      expect(existsSync(join(cwd, n)), n).toBe(true);
    for (const n of SANDBOX_PROTECTED_GIT_FILES) expect(existsSync(join(cwd, '.git', n)), n).toBe(true);
    drop();
    for (const n of [
      'scripts',
      'package.json',
      '.env',
      join('.git', 'config.lock'),
      join('.git', 'config.worktree.lock'),
      join('.git', 'modules'),
      join('.git', 'hooks'),
    ])
      expect(existsSync(join(cwd, n)), n).toBe(false);
    // a real hooks or modules folder is never replaced or removed
    const real = tmp();
    mkdirSync(join(real, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(real, '.git', 'modules', 'sub'), { recursive: true });
    const drop3 = createSandboxPlaceholders(real);
    drop3();
    for (const n of ['hooks', 'modules'])
      expect(lstatSync(join(real, '.git', n)).isDirectory(), n).toBe(true);
    // the .git folders and commondir (".": the repository itself) are made, and removed again
    const sa = tmp();
    mkdirSync(join(sa, '.git'));
    const drop4 = createSandboxPlaceholders(sa);
    for (const n of SANDBOX_PROTECTED_GIT_DIRS)
      expect(lstatSync(join(sa, '.git', n)).isDirectory(), n).toBe(true);
    expect(readFileSync(join(sa, '.git', 'commondir'), 'utf8')).toBe(SANDBOX_COMMONDIR_STUB);
    expect(readFileSync(join(sa, '.git', 'config.worktree'), 'utf8')).toBe('');
    drop4();
    for (const n of [...SANDBOX_PROTECTED_GIT_DIRS, 'commondir', 'config.worktree'])
      expect(existsSync(join(sa, '.git', n)), n).toBe(false);
    // a linked worktree: `.git` is a file, nothing is made beside or inside it
    const linked = tmp();
    writeFileSync(join(linked, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    const drop2 = createSandboxPlaceholders(linked);
    expect(readFileSync(join(linked, '.git'), 'utf8')).toContain('gitdir:');
    drop2();
  });

  it('commondir: made only when missing, an existing one is never changed, and only our "." stub is removed', () => {
    // a repository whose .git holds a real commondir (a linked worktree's admin folder shape): left exactly as it is
    const real = tmp();
    mkdirSync(join(real, '.git'));
    writeFileSync(join(real, '.git', 'commondir'), '../..\n');
    const dropReal = createSandboxPlaceholders(real);
    expect(readFileSync(join(real, '.git', 'commondir'), 'utf8')).toBe('../..\n');
    dropReal();
    expect(readFileSync(join(real, '.git', 'commondir'), 'utf8')).toBe('../..\n');
    // a real commondir that holds "." too: not ours, so it stays
    const dot = tmp();
    mkdirSync(join(dot, '.git'));
    writeFileSync(join(dot, '.git', 'commondir'), SANDBOX_COMMONDIR_STUB);
    createSandboxPlaceholders(dot)();
    expect(readFileSync(join(dot, '.git', 'commondir'), 'utf8')).toBe(SANDBOX_COMMONDIR_STUB);
    // ours, but its content changed during the shift: kept
    const changed = tmp();
    mkdirSync(join(changed, '.git'));
    const dropChanged = createSandboxPlaceholders(changed);
    const p = join(changed, '.git', 'commondir');
    chmodSync(p, 0o644);
    writeFileSync(p, 'elsewhere\n');
    dropChanged();
    expect(readFileSync(p, 'utf8')).toBe('elsewhere\n');
    // a dangling symbolic link named commondir: nothing is written through it
    const link = tmp();
    mkdirSync(join(link, '.git'));
    symlinkSync(join(link, 'target'), join(link, '.git', 'commondir'));
    createSandboxPlaceholders(link)();
    expect(existsSync(join(link, 'target'))).toBe(false);
    expect(lstatSync(join(link, '.git', 'commondir')).isSymbolicLink()).toBe(true);
  });

  it('git still reads a standalone repository with the commondir stub', () => {
    const cwd = tmp();
    spawnSync('git', ['init', '-q', '-b', 'main', cwd]);
    spawnSync('git', [
      '-C',
      cwd,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=a',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const drop = createSandboxPlaceholders(cwd);
    const log = spawnSync('git', ['-C', cwd, 'log', '-1', '--format=%s'], { encoding: 'utf8' });
    expect(log.stderr).toBe('');
    expect(log.stdout.trim()).toBe('init');
    drop();
    expect(existsSync(join(cwd, '.git', 'commondir'))).toBe(false);
  });

  it('makes the scrub folders (node_modules/.bin, .claude/...) as mount points and removes them deepest first', () => {
    const cwd = tmp();
    const drop = createSandboxPlaceholders(cwd);
    for (const n of SCRUB_STUB_DIRS) expect(existsSync(join(cwd, n)), n).toBe(true);
    drop();
    for (const n of ['node_modules', '.claude']) expect(existsSync(join(cwd, n)), n).toBe(false);
  });

  it('keeps an existing node_modules with content: only .bin is made and removed', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, 'node_modules', 'left-pad'), { recursive: true });
    const drop = createSandboxPlaceholders(cwd);
    expect(existsSync(join(cwd, 'node_modules', '.bin'))).toBe(true);
    drop();
    expect(existsSync(join(cwd, 'node_modules', '.bin'))).toBe(false);
    expect(existsSync(join(cwd, 'node_modules', 'left-pad'))).toBe(true);
  });

  it('never creates a scrub folder through a symbolic link', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, 'real'));
    symlinkSync(join(cwd, 'real'), join(cwd, 'node_modules'));
    const drop = createSandboxPlaceholders(cwd);
    expect(existsSync(join(cwd, 'real', '.bin'))).toBe(false);
    expect(lstatSync(join(cwd, 'node_modules')).isSymbolicLink()).toBe(true);
    drop();
    expect(lstatSync(join(cwd, 'node_modules')).isSymbolicLink()).toBe(true);
  });

  it('does not remove a scrub folder the shift filled', () => {
    const cwd = tmp();
    const drop = createSandboxPlaceholders(cwd);
    writeFileSync(join(cwd, '.claude', 'notes.md'), 'kept');
    drop();
    expect(existsSync(join(cwd, '.claude', 'notes.md'))).toBe(true);
    expect(existsSync(join(cwd, '.claude', 'agents'))).toBe(false);
  });
});

describe(".git/info/exclude is a mount point (bwrap: Can't create file at <checkout>/.git/info/exclude)", () => {
  it('a template-less repository (the PR review checkout) gets info/ and an empty exclude, removed again', () => {
    const cwd = tmp();
    spawnSync('git', ['init', '-q', '--template=', cwd]);
    expect(existsSync(join(cwd, '.git', 'info'))).toBe(false);
    const drop = createSandboxPlaceholders(cwd);
    expect(lstatSync(join(cwd, '.git', 'info')).isDirectory()).toBe(true);
    for (const n of SANDBOX_PROTECTED_GIT_INFO_FILES) {
      const st = lstatSync(join(cwd, '.git', n));
      expect(st.isFile(), n).toBe(true);
      expect(st.size, n).toBe(0);
    }
    // git still works with the empty exclude
    const status = spawnSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' });
    expect(status.status).toBe(0);
    drop();
    expect(existsSync(join(cwd, '.git', 'info', 'exclude'))).toBe(false);
    expect(existsSync(join(cwd, '.git', 'info'))).toBe(false);
  });

  it('an existing exclude is never changed or removed', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '*.log\n');
    const drop = createSandboxPlaceholders(cwd);
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe('*.log\n');
    drop();
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe('*.log\n');
    // an existing empty info/ gets the exclude, and keeps the folder at cleanup
    const empty = tmp();
    mkdirSync(join(empty, '.git', 'info'), { recursive: true });
    const dropEmpty = createSandboxPlaceholders(empty);
    expect(existsSync(join(empty, '.git', 'info', 'exclude'))).toBe(true);
    dropEmpty();
    expect(existsSync(join(empty, '.git', 'info', 'exclude'))).toBe(false);
    expect(lstatSync(join(empty, '.git', 'info')).isDirectory()).toBe(true);
  });

  it('never creates the exclude through a symbolic link, and nothing in a linked worktree', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, '.git'));
    mkdirSync(join(cwd, 'outside'));
    symlinkSync(join(cwd, 'outside'), join(cwd, '.git', 'info'));
    const drop = createSandboxPlaceholders(cwd);
    expect(existsSync(join(cwd, 'outside', 'exclude'))).toBe(false);
    drop();
    expect(lstatSync(join(cwd, '.git', 'info')).isSymbolicLink()).toBe(true);
    // a dangling link named info: nothing is made at its target
    const dangling = tmp();
    mkdirSync(join(dangling, '.git'));
    symlinkSync(join(dangling, 'nowhere'), join(dangling, '.git', 'info'));
    createSandboxPlaceholders(dangling)();
    expect(existsSync(join(dangling, 'nowhere'))).toBe(false);
    // a linked worktree: `.git` is a file, no info is made
    const linked = tmp();
    writeFileSync(join(linked, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    createSandboxPlaceholders(linked)();
    expect(readFileSync(join(linked, '.git'), 'utf8')).toContain('gitdir:');
    expect(existsSync(join(linked, 'info'))).toBe(false);
  });

  it("removes the sandbox's empty marker in an info/ it made, so the folder goes too", () => {
    const cwd = tmp();
    spawnSync('git', ['init', '-q', '--template=', cwd]);
    const drop = createSandboxPlaceholders(cwd);
    writeFileSync(join(cwd, '.git', 'info', SANDBOX_GIT_INFO_MARKER), '');
    drop();
    expect(existsSync(join(cwd, '.git', 'info', SANDBOX_GIT_INFO_MARKER))).toBe(false);
    expect(existsSync(join(cwd, '.git', 'info'))).toBe(false);
  });

  it('keeps a marker with content, and the info/ that holds it', () => {
    const cwd = tmp();
    spawnSync('git', ['init', '-q', '--template=', cwd]);
    const drop = createSandboxPlaceholders(cwd);
    const marker = join(cwd, '.git', 'info', SANDBOX_GIT_INFO_MARKER);
    writeFileSync(marker, 'kept');
    drop();
    expect(readFileSync(marker, 'utf8')).toBe('kept');
    expect(lstatSync(join(cwd, '.git', 'info')).isDirectory()).toBe(true);
  });

  it('never removes a marker that is a symbolic link', () => {
    const cwd = tmp();
    spawnSync('git', ['init', '-q', '--template=', cwd]);
    writeFileSync(join(cwd, 'empty'), '');
    const drop = createSandboxPlaceholders(cwd);
    const marker = join(cwd, '.git', 'info', SANDBOX_GIT_INFO_MARKER);
    symlinkSync(join(cwd, 'empty'), marker);
    drop();
    expect(lstatSync(marker).isSymbolicLink()).toBe(true);
    expect(existsSync(join(cwd, 'empty'))).toBe(true);
  });

  it('leaves the marker untouched in an info/ that was there before', () => {
    const cwd = tmp();
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    const marker = join(cwd, '.git', 'info', SANDBOX_GIT_INFO_MARKER);
    writeFileSync(marker, '');
    const drop = createSandboxPlaceholders(cwd);
    drop();
    expect(lstatSync(marker).isFile()).toBe(true);
    expect(lstatSync(join(cwd, '.git', 'info')).isDirectory()).toBe(true);
  });
});
