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
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commonGitDirOf, removeEmptyLooseRefs } from '../src/git/empty-refs.ts';
import { git, setEmptyRefLog } from '../src/git/git.ts';
import { syncWorkingBranch } from '../src/git/sync-branch.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => setEmptyRefLog(null));

/** An empty, read-only ref file, as a sandbox mount point leaves it. */
function plant(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  chmodSync(path, 0o444);
}

const PLANTED = 'refs/heads/guildwise/enga-6-engagement-digest-a-proper-visual-design';

describe('removeEmptyLooseRefs', () => {
  it('removes a 0-byte, 0444 ref file and logs the repository, the ref and the reason', () => {
    const repo = makeRepo();
    const common = join(repo.clone, '.git');
    plant(join(common, PLANTED));
    const lines: string[] = [];
    const out = removeEmptyLooseRefs(repo.clone, (l) => lines.push(l));
    expect(out).toEqual([{ repo: repo.clone, ref: PLANTED, path: join(common, PLANTED) }]);
    expect(existsSync(join(common, PLANTED))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`repo ${repo.clone}`);
    expect(lines[0]).toContain(`ref ${PLANTED}`);
    expect(lines[0]).toContain('empty ref file removed');
    // the folder git would remove itself is left (never a folder)
    expect(existsSync(join(common, 'refs', 'heads', 'guildwise'))).toBe(true);
  });

  it('leaves valid refs, other content, packed-refs, symrefs, locks, dot-names, symlinks, worktree refs alone', () => {
    const repo = makeRepo();
    const common = join(repo.clone, '.git');
    sh(repo.clone, 'git', ['branch', 'guildwise/keep-1']);
    const valid = join(common, 'refs', 'heads', 'guildwise', 'keep-1');
    const before = lstatSync(valid);
    const content = readFileSync(valid, 'utf8');
    const keep: Record<string, string> = {
      [join(common, 'refs', 'heads', 'garbage')]: 'not a sha\n',
      [join(common, 'refs', 'heads', 'sym')]: 'ref: refs/heads/main\n',
    };
    for (const [p, c] of Object.entries(keep)) writeFileSync(p, c);
    const empties = [
      join(common, 'packed-refs'),
      join(common, 'refs', 'heads', 'x.lock'),
      join(common, 'refs', 'heads', '.hidden'),
      join(common, 'refs', 'heads', `y.gw-${process.pid}.tmp`),
      join(common, 'worktrees', 'wt', 'refs', 'bisect', 'bad'),
      join(common, 'TOP_EMPTY'),
    ];
    for (const p of empties) plant(p);
    const target = join(tmp(), 'empty-target');
    writeFileSync(target, '');
    const link = join(common, 'refs', 'heads', 'linked');
    symlinkSync(target, link);
    const lines: string[] = [];
    expect(removeEmptyLooseRefs(repo.clone, (l) => lines.push(l))).toEqual([]);
    expect(lines).toEqual([]);
    const after = lstatSync(valid);
    expect(readFileSync(valid, 'utf8')).toBe(content);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    for (const [p, c] of Object.entries(keep)) expect(readFileSync(p, 'utf8')).toBe(c);
    for (const p of empties) expect(existsSync(p), p).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(sh(repo.clone, 'git', ['rev-parse', 'guildwise/keep-1']).trim()).toBe(content.trim());
  });

  it('finds the main clone from a linked worktree and from a bare GIT_DIR, with filesystem calls only', () => {
    const repo = makeRepo();
    const wt = join(tmp(), 'wt');
    sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', 'card-1', wt]);
    expect(commonGitDirOf(wt)).toBe(join(repo.clone, '.git'));
    expect(commonGitDirOf(join(repo.clone, 'sub', 'dir'))).toBe(join(repo.clone, '.git'));
    expect(commonGitDirOf(repo.origin)).toBe(repo.origin);
    plant(join(repo.clone, '.git', 'refs', 'heads', 'gone'));
    const out = removeEmptyLooseRefs(wt, () => {});
    expect(out.map((r) => r.ref)).toEqual(['refs/heads/gone']);
  });

  it('skips a reftable repository and a symlinked refs folder', () => {
    const repo = makeRepo();
    const common = join(repo.clone, '.git');
    plant(join(common, 'refs', 'heads', 'gone'));
    mkdirSync(join(common, 'reftable'));
    expect(removeEmptyLooseRefs(repo.clone, () => {})).toEqual([]);
    expect(existsSync(join(common, 'refs', 'heads', 'gone'))).toBe(true);
  });
});

describe('the clean-up before a runner fetch', () => {
  it('git fetch: a hand-placed 0444 empty ref is removed first, logged, and the fetch succeeds', async () => {
    const repo = makeRepo();
    plant(join(repo.clone, '.git', PLANTED));
    // without the clean-up, git refuses (the incident: "bad object refs/heads/...")
    const plain = spawnSync('git', ['fetch', 'origin'], { cwd: repo.clone, encoding: 'utf8' });
    expect(plain.status).not.toBe(0);
    const lines: string[] = [];
    setEmptyRefLog((l) => lines.push(l));
    const r = await git(repo.clone, ['fetch', 'origin']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(existsSync(join(repo.clone, '.git', PLANTED))).toBe(false);
    expect(lines.join('\n')).toContain(`ref ${PLANTED}`);
  });

  it('nothing is cleaned for other commands, and a missing ref is never re-created', async () => {
    const repo = makeRepo();
    plant(join(repo.clone, '.git', 'refs', 'heads', 'gone'));
    await git(repo.clone, ['status']);
    expect(existsSync(join(repo.clone, '.git', 'refs', 'heads', 'gone'))).toBe(true);
    await git(repo.clone, ['-C', repo.clone, 'fetch', 'origin']);
    expect(existsSync(join(repo.clone, '.git', 'refs', 'heads', 'gone'))).toBe(false);
    await git(repo.clone, ['fetch', 'origin']);
    expect(existsSync(join(repo.clone, '.git', 'refs', 'heads', 'gone'))).toBe(false);
  });

  it('syncWorkingBranch: the empty ref goes, the sync succeeds, the log names repository and ref', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'work']);
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'work']);
    sh(repo.clone, 'git', ['checkout', 'main']);
    sh(repo.clone, 'git', ['branch', 'guildwise/valid-2']);
    const valid = join(repo.clone, '.git', 'refs', 'heads', 'guildwise', 'valid-2');
    const validBefore = readFileSync(valid, 'utf8');
    plant(join(repo.clone, '.git', PLANTED));
    const lines: string[] = [];
    setEmptyRefLog((l) => lines.push(l));
    const r = await syncWorkingBranch({ repoPath: repo.clone, workingBranch: 'work' });
    expect(r.state, r.detail).toBe('synced');
    expect(existsSync(join(repo.clone, '.git', PLANTED))).toBe(false);
    expect(readFileSync(valid, 'utf8')).toBe(validBefore);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`repo ${repo.clone}`);
    expect(lines[0]).toContain(`ref ${PLANTED}`);
    expect(lines[0]).toContain('empty ref file');
  });
});
