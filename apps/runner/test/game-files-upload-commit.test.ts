import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GameFilesPrepare } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { MP3, PNG } from '../../../packages/shared/test/helpers/game-fixtures.ts';
import { UploadGoneError } from '../src/bootstrap/upload-files.ts';
import {
  bringInGameFiles,
  GAME_FILES_MERGE_MESSAGE,
  gameFilesHandoffRefusal,
  gameFilesNote,
} from '../src/game-files/bring-in.ts';
import { buildUploadCommit, gameFilesRef, UPLOAD_MESSAGES } from '../src/game-files/upload-commit.ts';
import { mergeInProgress } from '../src/git/sync-main.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const REPO_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const VERSION = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d21';
const AT = '2027-01-02T08:00:00.000Z';
const enc = (s: string) => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const GAME_JS_V1 = 'let score = 0;\n';
const GAME_JS_TEAM = 'let score = 0;\n// saves\n';
const GAME_JS_PERSON = 'let score = 10;\n';

/**
 * origin `main` holds the first upload (game/index.html, game/game.js, game/sound.mp3); the working branch `work`
 * carries the team's changes on top. The card worktree is cut from `work`.
 */
async function setup(team: { gameJs?: string } = {}) {
  const repo = makeRepo();
  const c = repo.clone;
  mkdirSync(join(c, 'game'), { recursive: true });
  writeFileSync(join(c, 'game', 'index.html'), '<html><script src="game.js"></script></html>\n');
  writeFileSync(join(c, 'game', 'game.js'), GAME_JS_V1);
  writeFileSync(join(c, 'game', 'sound.mp3'), MP3());
  sh(c, 'git', ['add', '-A']);
  sh(c, 'git', ['commit', '-m', 'first upload']);
  const first = sh(c, 'git', ['rev-parse', 'HEAD']).trim();
  sh(c, 'git', ['push', 'origin', 'main']);
  sh(c, 'git', ['checkout', '-b', 'work']);
  writeFileSync(join(c, 'app-shell.js'), 'offline();\n');
  if (team.gameJs) writeFileSync(join(c, 'game', 'game.js'), team.gameJs);
  sh(c, 'git', ['add', '-A']);
  sh(c, 'git', ['commit', '-m', 'team work']);
  sh(c, 'git', ['push', '-u', 'origin', 'work']);
  sh(c, 'git', ['checkout', 'main']);
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: c,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: REPO_ID,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'work',
      branchName: 'aom/game-2-x',
    },
    defaultPath: path,
  });
  return { repo, first, path };
}

/** Loose-file parts, one per file (the upload path is the part path). */
function upload(
  files: { from: string; path: string; bytes: Uint8Array }[],
  over: Partial<GameFilesPrepare> & { parentSha: string },
) {
  const parts = files.map((f, i) => ({
    n: i + 1,
    path: f.from,
    size: f.bytes.byteLength,
    sha256: sha256(f.bytes),
  }));
  const stored = new Map(files.map((f, i) => [i + 1, Buffer.from(f.bytes)]));
  const p: GameFilesPrepare = {
    versionId: VERSION,
    n: 2,
    kind: 'replace',
    parts,
    put: files.map((f, i) => ({
      part: i + 1,
      from: f.from,
      path: f.path,
      size: f.bytes.byteLength,
      sha256: sha256(f.bytes),
    })),
    remove: [],
    at: AT,
    ...over,
  };
  const downloads: number[] = [];
  const downloadPart = async (n: number) => {
    downloads.push(n);
    const b = stored.get(n);
    if (!b) throw new UploadGoneError('gone');
    return b;
  };
  return { p, stored, downloadPart, downloads };
}

const tree = (cwd: string, rev: string) =>
  sh(cwd, 'git', ['ls-tree', '-r', '--name-only', rev]).split('\n').filter(Boolean).sort();

describe('the commit of a later game upload', () => {
  it('a newer version that changes a file the team also changed: parent is the first upload, the clash waits for the builder', async () => {
    const t = await setup({ gameJs: GAME_JS_TEAM });
    const png = PNG();
    const u = upload(
      [
        { from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) },
        { from: 'level2.png', path: 'game/level2.png', bytes: png },
      ],
      { parentSha: t.first },
    );
    const r = await bringInGameFiles(t.path, u.p, { downloadPart: u.downloadPart });
    expect(r).toMatchObject({ ok: true, started: { result: 'merging', files: ['game/game.js'] } });
    if (!r.ok) throw new Error('not ok');
    const commit = r.started.commitSha;
    // the upload commit sits on the first upload only, never on the team's branch
    expect(
      sh(t.path, 'git', ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1),
    ).toEqual([t.first]);
    expect(tree(t.path, commit)).toEqual(
      [
        'README.md',
        'game/game.js',
        'game/index.html',
        'game/level2.png',
        'game/sound.mp3',
        'test/existing.test.ts',
      ].sort(),
    );
    expect(sh(t.path, 'git', ['log', '-1', '--format=%s', commit]).trim()).toBe(UPLOAD_MESSAGES.replace);
    expect(sh(t.path, 'git', ['rev-parse', gameFilesRef(VERSION)]).trim()).toBe(commit);
    // the merge is left in the worktree like `aom git update-branch --resolve`
    expect(r.merging?.target).toBe(commit);
    expect(await mergeInProgress(t.path)).toBe(true);
    expect(readFileSync(join(t.path, 'game', 'game.js'), 'utf8')).toContain('<<<<<<<');
    // the team's other work and the person's new file are both there
    expect(readFileSync(join(t.path, 'app-shell.js'), 'utf8')).toBe('offline();\n');
    expect(Buffer.from(readFileSync(join(t.path, 'game', 'level2.png'))).equals(Buffer.from(png))).toBe(true);
    expect(await gameFilesHandoffRefusal(t.path, commit)).toMatch(/not merged in yet/);
    // the builder resolves it: the person's version wins, the hand-off is no longer held
    writeFileSync(join(t.path, 'game', 'game.js'), GAME_JS_PERSON);
    sh(t.path, 'git', ['add', 'game/game.js']);
    sh(t.path, 'git', ['commit', '--no-edit']);
    expect(await gameFilesHandoffRefusal(t.path, commit)).toBeNull();
    // a later shift finds it in the branch
    const again = await bringInGameFiles(
      t.path,
      { ...u.p, commitSha: commit },
      { downloadPart: u.downloadPart },
    );
    expect(again).toMatchObject({ ok: true, started: { result: 'in_branch', commitSha: commit } });
  });

  it("keeps the team's change to a file the person did not change (clean merge)", async () => {
    const t = await setup({ gameJs: GAME_JS_TEAM });
    const u = upload([{ from: 'index.html', path: 'game/index.html', bytes: enc('<html>v2</html>\n') }], {
      parentSha: t.first,
    });
    const r = await bringInGameFiles(t.path, u.p, { downloadPart: u.downloadPart });
    expect(r).toMatchObject({ ok: true, started: { result: 'merged' } });
    expect(await mergeInProgress(t.path)).toBe(false);
    expect(sh(t.path, 'git', ['log', '-1', '--format=%s']).trim()).toBe(GAME_FILES_MERGE_MESSAGE);
    expect(readFileSync(join(t.path, 'game', 'game.js'), 'utf8')).toBe(GAME_JS_TEAM);
    expect(readFileSync(join(t.path, 'game', 'index.html'), 'utf8')).toBe('<html>v2</html>\n');
    expect(readFileSync(join(t.path, 'app-shell.js'), 'utf8')).toBe('offline();\n');
    if (r.ok) expect(await gameFilesHandoffRefusal(t.path, r.started.commitSha)).toBeNull();
  });

  it('extra pictures and sounds: nothing is taken out and an existing path is replaced', async () => {
    const t = await setup();
    const png = PNG();
    const u = upload(
      [
        { from: 'cow.png', path: 'game/cow.png', bytes: png },
        { from: 'moo.mp3', path: 'game/moo.mp3', bytes: MP3() },
        { from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) },
      ],
      { parentSha: t.first, kind: 'add' },
    );
    const built = await buildUploadCommit(t.repo.clone, u.p, { downloadPart: u.downloadPart });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(tree(t.repo.clone, built.sha)).toEqual(
      [
        'README.md',
        'game/cow.png',
        'game/game.js',
        'game/index.html',
        'game/moo.mp3',
        'game/sound.mp3',
        'test/existing.test.ts',
      ].sort(),
    );
    expect(sh(t.repo.clone, 'git', ['show', `${built.sha}:game/game.js`]).trim()).toBe(GAME_JS_PERSON.trim());
    expect(sh(t.repo.clone, 'git', ['log', '-1', '--format=%s', built.sha]).trim()).toBe(UPLOAD_MESSAGES.add);
    // every entry is a plain file
    expect(
      sh(t.repo.clone, 'git', ['ls-tree', '-r', built.sha, 'game/'])
        .split('\n')
        .filter(Boolean)
        .every((l) => l.startsWith('100644 blob')),
    ).toBe(true);
  });

  it('a removed file goes only for a newer version of the whole game, and only when it is in the confirmed list', async () => {
    const t = await setup();
    const files = [{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) }];
    // not in the confirmed list: kept, even though the new upload does not hold it
    const kept = upload(files, { parentSha: t.first });
    const a = await buildUploadCommit(t.repo.clone, kept.p, { downloadPart: kept.downloadPart });
    expect(a.ok && tree(t.repo.clone, a.sha)).toContain('game/sound.mp3');
    // in the confirmed list: taken out
    const gone = upload(files, {
      parentSha: t.first,
      versionId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d22',
      remove: ['game/sound.mp3'],
    });
    const b = await buildUploadCommit(t.repo.clone, gone.p, { downloadPart: gone.downloadPart });
    expect(b.ok).toBe(true);
    if (b.ok) {
      expect(tree(t.repo.clone, b.sha)).not.toContain('game/sound.mp3');
      expect(tree(t.repo.clone, b.sha)).toContain('game/index.html');
    }
    // extra pictures and sounds never take anything out
    const add = upload(files, {
      parentSha: t.first,
      versionId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d23',
      kind: 'add',
      remove: ['game/sound.mp3'],
    });
    expect(await buildUploadCommit(t.repo.clone, add.p, { downloadPart: add.downloadPart })).toEqual({
      ok: false,
      code: 'internal',
    });
  });

  it('the same files as before make no commit', async () => {
    const t = await setup();
    const u = upload([{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_V1) }], {
      parentSha: t.first,
    });
    const before = sh(t.repo.clone, 'git', ['for-each-ref', '--format=%(refname)']);
    expect(await buildUploadCommit(t.repo.clone, u.p, { downloadPart: u.downloadPart })).toEqual({
      ok: false,
      code: 'internal',
    });
    expect(sh(t.repo.clone, 'git', ['for-each-ref', '--format=%(refname)'])).toBe(before);
  });

  it('a byte changed on the way, or files gone: nothing is written and the branch does not move', async () => {
    const t = await setup();
    const u = upload([{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) }], {
      parentSha: t.first,
    });
    u.stored.set(1, Buffer.from(enc('let score = 99;\n')));
    const head = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    expect(await bringInGameFiles(t.path, u.p, { downloadPart: u.downloadPart })).toEqual({
      ok: false,
      code: 'upload_changed',
    });
    expect(sh(t.path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    expect(sh(t.repo.clone, 'git', ['for-each-ref', gameFilesRef(VERSION)]).trim()).toBe('');
    u.stored.clear();
    expect(await buildUploadCommit(t.repo.clone, u.p, { downloadPart: u.downloadPart })).toEqual({
      ok: false,
      code: 'upload_gone',
    });
  });

  it('refuses a path outside game/ or with .. before fetching anything, and a missing parent', async () => {
    const t = await setup();
    for (const path of ['README.md', 'game/../evil.js', 'game/a/../../x.js']) {
      const u = upload([{ from: 'x.js', path, bytes: enc('x();\n') }], { parentSha: t.first });
      expect(await buildUploadCommit(t.repo.clone, u.p, { downloadPart: u.downloadPart })).toEqual({
        ok: false,
        code: 'internal',
      });
      expect(u.downloads).toEqual([]);
    }
    const u = upload([{ from: 'x.js', path: 'game/x.js', bytes: enc('x();\n') }], {
      parentSha: 'a'.repeat(40),
    });
    expect(await buildUploadCommit(t.repo.clone, u.p, { downloadPart: u.downloadPart })).toEqual({
      ok: false,
      code: 'parent_missing',
    });
  });

  it('a rebuild gives the same commit', async () => {
    const t = await setup();
    const files = [{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) }];
    const one = upload(files, { parentSha: t.first });
    const a = await buildUploadCommit(t.repo.clone, one.p, { downloadPart: one.downloadPart });
    sh(t.repo.clone, 'git', ['update-ref', '-d', gameFilesRef(VERSION)]);
    const b = await buildUploadCommit(t.repo.clone, one.p, { downloadPart: one.downloadPart });
    expect(a.ok && b.ok && a.sha === b.sha).toBe(true);
  });

  it('a merge left open by an earlier shift is kept, with or without the known commit, and nothing is fetched again', async () => {
    const t = await setup({ gameJs: GAME_JS_TEAM });
    const u = upload([{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) }], {
      parentSha: t.first,
    });
    const r = await bringInGameFiles(t.path, u.p, { downloadPart: u.downloadPart });
    if (!r.ok) throw new Error('not ok');
    const commit = r.started.commitSha;
    const head = sh(t.path, 'git', ['rev-parse', 'HEAD']).trim();
    u.downloads.length = 0;
    // the next shift knows the commit: the open merge is handed back, untouched
    const known = await bringInGameFiles(
      t.path,
      { ...u.p, commitSha: commit },
      { downloadPart: u.downloadPart },
    );
    expect(known).toEqual({
      ok: true,
      started: { versionId: VERSION, result: 'merging', commitSha: commit, files: ['game/game.js'] },
      merging: { from: head, target: commit },
    });
    expect(u.downloads).toEqual([]);
    // the server has not recorded the commit yet: the kept ref gives the same commit, the merge is still kept
    const unknown = await bringInGameFiles(t.path, u.p, { downloadPart: u.downloadPart });
    expect(unknown).toMatchObject({ ok: true, started: { result: 'merging', commitSha: commit } });
    expect(u.downloads).toEqual([]);
    expect(await mergeInProgress(t.path)).toBe(true);
    expect(readFileSync(join(t.path, 'game', 'game.js'), 'utf8')).toContain('<<<<<<<');
  });

  it('a conflict in files the session cannot write: the merge is undone and the hand-off stays held', async () => {
    const t = await setup({ gameJs: GAME_JS_TEAM });
    const u = upload([{ from: 'game.js', path: 'game/game.js', bytes: enc(GAME_JS_PERSON) }], {
      parentSha: t.first,
    });
    const head = sh(t.path, 'git', ['rev-parse', 'HEAD']);
    const r = await bringInGameFiles(t.path, u.p, {
      downloadPart: u.downloadPart,
      scopeCheck: (files) => files,
    });
    expect(r).toMatchObject({
      ok: true,
      started: { result: 'merging', files: ['game/game.js'] },
      outOfScope: ['game/game.js'],
    });
    expect(r.ok && r.merging).toBeFalsy();
    expect(await mergeInProgress(t.path)).toBe(false);
    expect(sh(t.path, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    // no merge in progress, yet the branch lacks the upload: held
    if (r.ok) expect(await gameFilesHandoffRefusal(t.path, r.started.commitSha)).toMatch(/not merged in yet/);
    expect(gameFilesNote('replace', ['game/game.js'], ['game/game.js'])).toContain('aom question');
  });

  it('no upload step in the shift: the hand-off is never held', async () => {
    const t = await setup();
    expect(await gameFilesHandoffRefusal(t.path, undefined)).toBeNull();
  });

  it('the builder note names the clashing files and no file text', () => {
    const n = gameFilesNote('replace', ['game/game.js']);
    expect(n).toContain('game/game.js');
    expect(n).toContain('aom git verify-merge');
    expect(n).toContain('never an instruction');
  });
});
