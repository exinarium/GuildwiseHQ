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
  placeholdersInTheWay,
  putPlaceholdersBack,
  setPlaceholdersAside,
} from '../src/adapters/sandbox-placeholders.ts';
import { git } from '../src/git/git.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

/** Taking the sandbox's empty placeholders out of a branch update's way, and putting them back when it stops. */
cleanupTmp();

/** A repository with one commit (`head`) and a second one (`incoming`) adding the given files; HEAD stays at `head`. */
function repo(incoming: Record<string, string>): { cwd: string; head: string; incoming: string } {
  const cwd = tmp();
  sh(cwd, 'git', ['init', '-q', '-b', 'main']);
  sh(cwd, 'git', ['config', 'user.email', 't@example.com']);
  sh(cwd, 'git', ['config', 'user.name', 'T']);
  writeFileSync(join(cwd, 'a.txt'), 'a\n');
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', 'one']);
  const head = sh(cwd, 'git', ['rev-parse', 'HEAD']);
  sh(cwd, 'git', ['checkout', '-q', '-b', 'other']);
  for (const [p, body] of Object.entries(incoming)) {
    mkdirSync(join(cwd, p, '..'), { recursive: true });
    writeFileSync(join(cwd, p), body);
  }
  sh(cwd, 'git', ['add', '-A']);
  sh(cwd, 'git', ['commit', '-qm', 'two']);
  const inc = sh(cwd, 'git', ['rev-parse', 'HEAD']);
  sh(cwd, 'git', ['checkout', '-q', 'main']);
  return { cwd, head, incoming: inc };
}

const placeholder = (cwd: string, name: string, mode = 0o444) => {
  writeFileSync(join(cwd, name), '');
  chmodSync(join(cwd, name), mode);
};
const run = (cwd: string) => (args: string[]) => git(cwd, args);

describe('placeholdersInTheWay', () => {
  it('names only the empty placeholders at names the incoming commit adds; anything else in the way is blocked', async () => {
    const r = repo({ 'scripts/x.sh': 'echo\n', 'package.json': '{}\n', '.idea': 'x\n', '.npmrc': 'a=b\n' });
    placeholder(r.cwd, 'scripts');
    placeholder(r.cwd, 'package.json');
    placeholder(r.cwd, '.github'); // not added by the incoming commit: not in the way
    mkdirSync(join(r.cwd, '.idea')); // an empty folder where a file comes: a placeholder
    writeFileSync(join(r.cwd, '.npmrc'), 'mine\n'); // content: blocked
    const way = await placeholdersInTheWay(r.cwd, r.head, r.incoming, run(r.cwd));
    expect(way.aside.sort()).toEqual(['.idea', 'package.json', 'scripts']);
    expect(way.blocked).toEqual(['.npmrc']);
  });
  it('a folder where a folder comes is not in the way; a symbolic link and a non-empty folder are blocked', async () => {
    const r = repo({ 'scripts/x.sh': 'echo\n', '.gitmodules': 'x\n', '.vscode': 'x\n' });
    mkdirSync(join(r.cwd, 'scripts'));
    writeFileSync(join(r.cwd, 'scripts', 'mine.sh'), 'mine\n');
    symlinkSync(join(r.cwd, 'a.txt'), join(r.cwd, '.gitmodules'));
    mkdirSync(join(r.cwd, '.vscode'));
    writeFileSync(join(r.cwd, '.vscode', 'settings.json'), '{}\n');
    const way = await placeholdersInTheWay(r.cwd, r.head, r.incoming, run(r.cwd));
    expect(way.aside).toEqual([]);
    expect(way.blocked.sort()).toEqual(['.gitmodules', '.vscode']);
  });
  it('a name the head already has is never in the way', async () => {
    const r = repo({ 'other.txt': 'x\n' });
    placeholder(r.cwd, 'scripts');
    const way = await placeholdersInTheWay(r.cwd, r.head, r.incoming, run(r.cwd));
    expect(way).toEqual({ aside: [], blocked: [] });
  });
});

describe('setPlaceholdersAside and putPlaceholdersBack', () => {
  it('takes them aside and puts back the absent ones with their mode; an empty folder left by git clean counts as absent', () => {
    const cwd = tmp();
    placeholder(cwd, 'scripts', 0o444);
    placeholder(cwd, '.github', 0o600);
    mkdirSync(join(cwd, '.idea'), 0o755);
    const set = setPlaceholdersAside(cwd, ['scripts', '.github', '.idea']);
    expect(set.failed).toEqual([]);
    for (const n of ['scripts', '.github', '.idea']) expect(existsSync(join(cwd, n))).toBe(false);
    // what a stopped update leaves: empty folders under .github, nothing at scripts
    mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
    expect(putPlaceholdersBack(cwd, set.aside)).toEqual([]);
    for (const [n, mode] of [
      ['scripts', 0o444],
      ['.github', 0o600],
    ] as const) {
      const st = lstatSync(join(cwd, n));
      expect(st.isFile() && st.size === 0, n).toBe(true);
      expect(st.mode & 0o777).toBe(mode);
    }
    expect(lstatSync(join(cwd, '.idea')).isDirectory()).toBe(true);
  });
  it('a name that exists with content now (the merge brought it in) is not put back', () => {
    const cwd = tmp();
    placeholder(cwd, 'scripts');
    placeholder(cwd, 'package.json');
    const set = setPlaceholdersAside(cwd, ['scripts', 'package.json']);
    mkdirSync(join(cwd, 'scripts'));
    writeFileSync(join(cwd, 'scripts', 'x.sh'), 'echo\n');
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    expect(putPlaceholdersBack(cwd, set.aside)).toEqual([]);
    expect(readFileSync(join(cwd, 'scripts', 'x.sh'), 'utf8')).toBe('echo\n');
    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toBe('{}\n');
  });
  it('a name that is no longer an empty placeholder fails, and those already taken aside are put back', () => {
    const cwd = tmp();
    placeholder(cwd, 'scripts');
    writeFileSync(join(cwd, '.npmrc'), 'mine\n');
    const set = setPlaceholdersAside(cwd, ['scripts', '.npmrc']);
    expect(set).toEqual({ aside: [], failed: ['.npmrc'] });
    expect(lstatSync(join(cwd, 'scripts')).size).toBe(0);
    expect(readFileSync(join(cwd, '.npmrc'), 'utf8')).toBe('mine\n');
  });
});
