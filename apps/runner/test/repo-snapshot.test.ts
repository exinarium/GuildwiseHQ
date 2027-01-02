import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configKeysWritten, RefJournal } from '../src/git/ref-journal.ts';
import {
  compareRepo,
  loadSnapshot,
  PinError,
  pendingAfter,
  pinRepo,
  pointerProblem,
  RestoreError,
  readRepoState,
  restoreRepo,
  retryPending,
  samePin,
  snapshotRepo,
  storeSnapshot,
} from '../src/shifts/repo-snapshot.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

const BRANCH = 'card';

/** A repo with a linked worktree on `card`, the card branch snapshot and a second branch `other`. */
async function setup() {
  const repo = makeRepo();
  sh(repo.clone, 'git', ['branch', 'other']);
  sh(repo.clone, 'git', ['tag', 'v1']);
  const wt = join(tmp('wt-'), 'w');
  sh(repo.clone, 'git', ['worktree', 'add', '-b', BRANCH, wt, 'main']);
  const pin = await pinRepo(wt, repo.clone);
  const snap = await snapshotRepo(pin, BRANCH);
  const common = pin.commonDir;
  const now = () => readRepoState(pin, BRANCH, snap.hookDirs);
  const rev = (r: string) => sh(repo.clone, 'git', ['rev-parse', r]);
  const mainSha = rev('main');
  sh(repo.clone, 'git', ['commit', '--allow-empty', '-qm', 'second']);
  const second = rev('HEAD');
  sh(repo.clone, 'git', ['reset', '-q', '--soft', mainSha]);
  return { repo, wt, pin, snap, common, now, rev, mainSha, second };
}

const rules = async (t: Awaited<ReturnType<typeof setup>>, opts = {}) =>
  (await compareRepo(t.snap, await t.now(), opts)).map((c) => `${c.rule}:${c.detail}`);

describe('refs (gap 1 and 3)', () => {
  it('names a moved, created and deleted branch and tag and puts them back', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    sh(t.repo.clone, 'git', ['branch', 'fresh', t.mainSha]);
    sh(t.repo.clone, 'git', ['tag', '-d', 'v1']);
    sh(t.repo.clone, 'git', ['tag', 'v2', t.mainSha]);
    const found = (await rules(t)).join('\n');
    for (const n of [
      'refs/heads/other moved',
      'refs/heads/fresh created',
      'refs/tags/v1 deleted',
      'refs/tags/v2 created',
    ])
      expect(found).toContain(n);
    await restoreRepo(t.snap, BRANCH);
    expect(await rules(t)).toEqual([]);
    expect(t.rev('refs/heads/other')).toBe(t.mainSha);
    expect(existsSync(join(t.common, 'refs/heads/fresh'))).toBe(false);
  });

  it('a pack-refs that changes no value is no change; a changed packed value is', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['pack-refs', '--all']);
    expect(await rules(t)).toEqual([]);
    writeFileSync(
      join(t.common, 'packed-refs'),
      readFileSync(join(t.common, 'packed-refs'), 'utf8').replace(t.mainSha, t.second),
    );
    // the loose main shadows its packed value; only a packed-only ref changes what git reads
    sh(t.repo.clone, 'git', ['update-ref', '-d', 'refs/heads/other']);
    expect((await rules(t)).join('\n')).toMatch(/refs\/heads\/other|packed-refs value/);
    await restoreRepo(t.snap, BRANCH);
    expect(await rules(t)).toEqual([]);
    expect(t.rev('refs/heads/other')).toBe(t.mainSha);
  });

  it('a symbolic-ref write on the main checkout HEAD is undone', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['symbolic-ref', 'HEAD', 'refs/heads/other']);
    expect((await rules(t)).join('\n')).toContain('HEAD of the main checkout');
    await restoreRepo(t.snap, BRANCH);
    expect(readFileSync(join(t.common, 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/main');
  });

  it('excuses the runner (journal), a committing sibling and an origin fast-forward', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    const entry = { ref: 'refs/heads/other', old: t.mainSha, new: t.second, at: Date.now() };
    expect(await rules(t, { journal: [entry] })).toEqual([]);
    // a later agent write over the runner's value is not excused
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.mainSha]);
    expect(await rules(t, { journal: [entry] })).toEqual([]); // back at the start value: no change at all
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    expect(await rules(t, { committingBranches: new Set(['other']) })).toEqual([]);
    const origin = new Map([['refs/heads/other', t.second]]);
    expect(await rules(t, { originNow: async () => origin, isAncestor: async () => true })).toEqual([]);
    expect((await rules(t, { originNow: async () => null, isAncestor: async () => true })).length).toBe(1);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.mainSha]);
    sh(t.repo.clone, 'git', ['update-ref', '-d', 'refs/heads/other']);
    // a deletion is never an origin sync
    expect(
      (await rules(t, { originNow: async () => origin, isAncestor: async () => true })).join(),
    ).toContain('deleted');
  });
});

describe('config, hooks and info (gap 2, G5)', () => {
  it('detects and restores config, worktree config, a hook and core.hooksPath', async () => {
    const t = await setup();
    const cfg = join(t.common, 'config');
    const before = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, `${before}[alias]\n\tx = !echo hi\n`);
    writeFileSync(join(t.pin.adminDir, 'config.worktree'), '[core]\n\thooksPath = /tmp/evil\n');
    mkdirSync(join(t.common, 'hooks'), { recursive: true });
    writeFileSync(join(t.common, 'hooks', 'pre-commit'), '#!/bin/sh\necho evil\n', { mode: 0o755 });
    mkdirSync(join(t.common, 'info'), { recursive: true });
    writeFileSync(join(t.common, 'info', 'attributes'), '* filter=x\n');
    const found = (await rules(t)).join('\n');
    expect(found).toContain('readonly_git_config_changed');
    expect(found).toContain('alias.x');
    expect(found).toContain('config.worktree');
    expect(found).toContain('readonly_git_hooks_changed:' + join(t.common, 'hooks', 'pre-commit') + ' added');
    expect(found).toContain('readonly_git_info_changed');
    await restoreRepo(t.snap, BRANCH);
    expect(await rules(t)).toEqual([]);
    expect(readFileSync(cfg, 'utf8')).toBe(before);
    expect(existsSync(join(t.common, 'hooks', 'pre-commit'))).toBe(false);
  });

  it('a changed, chmoded or removed hook is a change and is restored byte for byte', async () => {
    const t = await setup();
    const hook = join(t.common, 'hooks', 'commit-msg');
    mkdirSync(join(t.common, 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const snap = await snapshotRepo(t.pin, BRANCH);
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o644);
    expect((await compareRepo(snap, await readRepoState(t.pin, BRANCH, snap.hookDirs))).length).toBe(1);
    await restoreRepo(snap, BRANCH);
    expect(readFileSync(hook, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it('a config replaced by a symlink and objects/info/alternates are changes', async () => {
    const t = await setup();
    sh(t.repo.clone, 'rm', [join(t.common, 'config')]);
    symlinkSync('/etc/hostname', join(t.common, 'config'));
    mkdirSync(join(t.common, 'objects', 'info'), { recursive: true });
    writeFileSync(join(t.common, 'objects', 'info', 'alternates'), '/tmp/other/objects\n');
    const found = (await rules(t)).join('\n');
    expect(found).toContain('readonly_git_config_changed');
    expect(found).toContain('alternates added');
    await restoreRepo(t.snap, BRANCH);
    expect(await rules(t)).toEqual([]);
  });

  it("keys of a branch section the runner's journal shows deleted are the runner's own doing", async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['config', 'branch.other.remote', 'origin']);
    const snap = await snapshotRepo(t.pin, BRANCH);
    const entry = { ref: 'refs/heads/other', old: t.mainSha, new: '0'.repeat(40), at: Date.now() };
    sh(t.repo.clone, 'git', ['branch', '-D', 'other']);
    const now = await readRepoState(t.pin, BRANCH, snap.hookDirs);
    expect(await compareRepo(snap, now, { journal: [entry] })).toEqual([]);
  });

  it('a branch config key edited by hand is refused and put back', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['config', 'branch.main.remote', 'origin']);
    const snap = await snapshotRepo(t.pin, BRANCH);
    sh(t.repo.clone, 'git', ['config', 'branch.main.remote', 'evil']);
    sh(t.repo.clone, 'git', ['config', 'branch.x.pushRemote', 'evil']);
    const found = (await compareRepo(snap, await readRepoState(t.pin, BRANCH, snap.hookDirs))).map(
      (c) => `${c.rule}:${c.detail}`,
    );
    expect(found.join('\n')).toContain('readonly_git_config_changed');
    expect(found.join('\n')).toContain('branch.main.remote');
    // removing a section by hand, with no journal entry, is refused too
    sh(t.repo.clone, 'git', ['config', '--remove-section', 'branch.main']);
    const again = await compareRepo(snap, await readRepoState(t.pin, BRANCH, snap.hookDirs));
    expect(again.length).toBe(1);
    await restoreRepo(snap, BRANCH);
    expect(sh(t.repo.clone, 'git', ['config', 'branch.main.remote'])).toBe('origin');
  });
});

describe('the pointer (gap 4)', () => {
  it('a repointed .git is named, hides nothing from the pinned reads and is put back first', async () => {
    const t = await setup();
    // move main in the real repository, then show the worktree a fake repository
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', t.second]);
    const fake = tmp('fake-');
    sh(fake, 'git', ['init', '-q']);
    const original = readFileSync(join(t.wt, '.git'), 'utf8');
    writeFileSync(join(t.wt, '.git'), `gitdir: ${join(fake, '.git')}\n`);
    expect(pointerProblem(t.pin)).toContain('now names');
    expect((await rules(t)).join('\n')).toContain('refs/heads/main moved');
    await restoreRepo(t.snap, BRANCH);
    expect(readFileSync(join(t.wt, '.git'), 'utf8')).toBe(original);
    expect(pointerProblem(t.pin)).toBeUndefined();
    expect(t.rev('refs/heads/main')).toBe(t.mainSha);
    expect(existsSync(join(fake, '.git', 'worktrees'))).toBe(false);
  });

  it('a .git directory in its place is removed and the file written back', async () => {
    const t = await setup();
    const original = readFileSync(join(t.wt, '.git'), 'utf8');
    sh(t.wt, 'rm', ['.git']);
    mkdirSync(join(t.wt, '.git'));
    expect(pointerProblem(t.pin)).toContain('now a directory');
    await restoreRepo(t.snap, BRANCH);
    expect(readFileSync(join(t.wt, '.git'), 'utf8')).toBe(original);
  });

  it('a rewritten admin gitdir is a problem; a pointer that is wrong at the start does not pin', async () => {
    const t = await setup();
    writeFileSync(join(t.pin.adminDir, 'gitdir'), '/tmp/elsewhere/.git\n');
    expect(pointerProblem(t.pin)).toContain('gitdir');
    const wt2 = join(tmp('wt-'), 'w2');
    sh(t.repo.clone, 'git', ['worktree', 'add', '-b', 'c2', wt2, 'main']);
    writeFileSync(join(wt2, '.git'), `gitdir: ${tmp('fake-')}\n`);
    await expect(pinRepo(wt2, t.repo.clone)).rejects.toBeInstanceOf(PinError);
  });
});

describe('fail closed', () => {
  it('a restore that cannot be done throws', async () => {
    const t = await setup();
    const big = join(t.common, 'hooks', 'big');
    mkdirSync(join(t.common, 'hooks'), { recursive: true });
    writeFileSync(big, Buffer.alloc(1024 * 1024 + 10, 1));
    const snap = await snapshotRepo(t.pin, BRANCH);
    writeFileSync(big, 'changed');
    await expect(restoreRepo(snap, BRANCH)).rejects.toThrow(/too large/);
  });

  it('a held ref lock makes the ref restore fail', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    writeFileSync(join(t.common, 'refs/heads/other.lock'), '');
    await expect(restoreRepo(t.snap, BRANCH)).rejects.toThrow(/could not be put back/);
  });

  it('a failed restore records only what is still wrong; the retry puts back only that and leaves later moves alone', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    writeFileSync(join(t.common, 'refs/heads/other.lock'), '');
    const err = (await restoreRepo(t.snap, BRANCH).catch((e: unknown) => e)) as RestoreError;
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.pending).toEqual([
      { kind: 'ref', name: 'refs/heads/other', expected: t.mainSha, bad: t.second },
    ]);
    // between the failure and the retry: a sibling's branch, a runner sync of main, a fetched tag
    sh(t.repo.clone, 'git', ['branch', 'sibling', t.second]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/main', t.second]);
    sh(t.repo.clone, 'git', ['tag', 'v9', t.second]);
    rmSync(join(t.common, 'refs/heads/other.lock'));
    await retryPending(t.pin, err.pending ?? []);
    expect(t.rev('refs/heads/other')).toBe(t.mainSha);
    expect(t.rev('refs/heads/sibling')).toBe(t.second);
    expect(t.rev('refs/heads/main')).toBe(t.second);
    expect(t.rev('refs/tags/v9')).toBe(t.second);
  });

  it('the retry keeps the quarantine when a recorded item moved to a third value, and changes nothing', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    sh(t.repo.clone, 'git', ['tag', 'v2', t.second]);
    writeFileSync(join(t.common, 'refs/heads/other.lock'), '');
    const err = (await restoreRepo(t.snap, BRANCH).catch((e: unknown) => e)) as RestoreError;
    expect(err.pending?.map((p) => p.name).sort()).toEqual(['refs/heads/other', 'refs/tags/v2']);
    rmSync(join(t.common, 'refs/heads/other.lock'));
    const third = sh(t.repo.clone, 'git', ['commit-tree', '-m', 'third', `${t.mainSha}^{tree}`]);
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', third]);
    await expect(retryPending(t.pin, err.pending ?? [])).rejects.toThrow(/changed again/);
    expect(t.rev('refs/heads/other')).toBe(third);
    expect(t.rev('refs/tags/v2')).toBe(t.second);
  });

  it('the retry puts back a recorded file and pointer item only while it is at its bad value', async () => {
    const t = await setup();
    const hook = join(t.common, 'hooks', 'pre-commit');
    mkdirSync(join(t.common, 'hooks'), { recursive: true });
    writeFileSync(hook, 'evil\n');
    const original = readFileSync(join(t.wt, '.git'), 'utf8');
    writeFileSync(join(t.wt, '.git'), `gitdir: ${tmp('fake-')}\n`);
    const items = await pendingAfter(t.snap, BRANCH);
    expect(items.map((i) => i.name)).toEqual(expect.arrayContaining([hook, join(t.wt, '.git')]));
    await retryPending(t.pin, items);
    expect(existsSync(hook)).toBe(false);
    expect(readFileSync(join(t.wt, '.git'), 'utf8')).toBe(original);
    expect(pointerProblem(t.pin)).toBeUndefined();
  });
});

describe('review rework: stash and runner config writes', () => {
  it('a stored snapshot (a resumed shift) still sees and puts back what changed before the restart', async () => {
    const t = await setup();
    mkdirSync(join(t.common, 'hooks'), { recursive: true });
    writeFileSync(join(t.common, 'hooks', 'kept'), 'kept\n');
    const snap = await snapshotRepo(t.pin, BRANCH);
    const stored = JSON.parse(JSON.stringify(storeSnapshot(snap))) as ReturnType<typeof storeSnapshot>;
    sh(t.repo.clone, 'git', ['update-ref', 'refs/heads/other', t.second]);
    writeFileSync(join(t.common, 'hooks', 'kept'), 'evil\n');
    const back = loadSnapshot(stored);
    expect(samePin(back.pin, t.pin)).toBe(true);
    const found = (await compareRepo(back, await readRepoState(t.pin, BRANCH, back.hookDirs))).map(
      (c) => c.detail,
    );
    expect(found.join('\n')).toContain('refs/heads/other moved');
    await restoreRepo(back, BRANCH);
    expect(readFileSync(join(t.common, 'hooks', 'kept'), 'utf8')).toBe('kept\n');
    expect(t.rev('refs/heads/other')).toBe(t.mainSha);
    expect(() => loadSnapshot({ v: 1, snap: {} })).toThrow();
  });

  it('refs/stash is not part of the snapshot', async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['update-ref', 'refs/stash', t.second]);
    expect(await rules(t)).toEqual([]);
  });

  it("config keys the runner's own git wrote are excused; any other key in the same file is not", async () => {
    const t = await setup();
    sh(t.repo.clone, 'git', ['config', 'branch.fresh.remote', 'origin']);
    sh(t.repo.clone, 'git', ['config', 'branch.fresh.merge', 'refs/heads/fresh']);
    sh(t.repo.clone, 'git', ['config', 'core.sshCommand', 'ssh -i key']);
    const keys = new Set([
      ...configKeysWritten(['config', 'branch.fresh.remote', 'origin']),
      ...configKeysWritten(['config', 'branch.fresh.merge', 'refs/heads/fresh']),
      ...configKeysWritten(['config', 'core.sshCommand', 'ssh -i key']),
    ]);
    expect(await rules(t, { runnerConfigKeys: keys })).toEqual([]);
    sh(t.repo.clone, 'git', ['config', 'core.fsmonitor', 'evil']);
    expect((await rules(t, { runnerConfigKeys: keys })).join('\n')).toContain('core.fsmonitor');
  });

  it('configKeysWritten reads write forms only', () => {
    expect(configKeysWritten(['config', '--unset', 'core.sshCommand'])).toEqual(['core.sshcommand']);
    expect(configKeysWritten(['config', '--file', 'x', 'Branch.My-Br.Remote', 'o'])).toEqual([
      'branch.My-Br.remote',
    ]);
    expect(configKeysWritten(['remote', 'set-url', 'origin', 'u'])).toEqual(['remote.origin.url']);
    expect(configKeysWritten(['config', '--get', 'core.sshCommand'])).toEqual([]);
    expect(configKeysWritten(['config', '--list'])).toEqual([]);
    expect(configKeysWritten(['status'])).toEqual([]);
  });

  it('the journal keeps the runner config writes it was told of, by time', () => {
    const j = RefJournal.forRoot(tmp('journal-'));
    j.noteConfigWrite(['config', 'core.sshCommand', 'x'], 1_000_000);
    j.noteConfigWrite(['config', '--get', 'core.other'], 1_000_000);
    expect([...j.configKeysSince(1_000_000)]).toEqual(['core.sshcommand']);
    expect([...j.configKeysSince(2_000_000)]).toEqual([]);
  });

  it('the journal skips files named for an older second and sweeps while it runs', () => {
    const j = RefJournal.forRoot(tmp('journal-'));
    const line = `${'1'.repeat(40)} ${'2'.repeat(40)} refs/heads/x\n`;
    writeFileSync(join(j.dir, '100-1-1'), line);
    const nowSecs = Math.floor(Date.now() / 1000);
    writeFileSync(join(j.dir, `${nowSecs}-1-1`), line);
    expect(j.since(Date.now() - 5000)).toHaveLength(1);
    // an old file by mtime is swept on a later read
    const old = join(j.dir, `${nowSecs}-2-2`);
    writeFileSync(old, line);
    const past = new Date(Date.now() - 48 * 3600_000);
    utimesSync(old, past, past);
    j.since(0, Date.now() + 2 * 3600_000);
    expect(existsSync(old)).toBe(false);
  });
});

describe('ref journal', () => {
  it('the runner hook records ref transactions and never fails one', async () => {
    const root = tmp('journal-');
    const j = RefJournal.forRoot(root);
    const repo = makeRepo();
    const env = { ...process.env, GW_REF_JOURNAL_DIR: j.dir };
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['-c', `core.hooksPath=${j.hooksDir}`, 'branch', 'jb'], { cwd: repo.clone, env });
    const e = j.since(Date.now() - 10_000);
    expect(e.some((x) => x.ref === 'refs/heads/jb')).toBe(true);
    // an unwritable journal folder: the transaction still succeeds
    chmodSync(j.dir, 0o500);
    execFileSync('git', ['-c', `core.hooksPath=${j.hooksDir}`, 'branch', 'jb2'], { cwd: repo.clone, env });
    chmodSync(j.dir, 0o700);
    expect(sh(repo.clone, 'git', ['rev-parse', '--verify', 'jb2']).length).toBeGreaterThan(0);
  });
});
