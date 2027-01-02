import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { GAME_FILES_MERGE_MESSAGE } from '../src/game-files/bring-in.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * The upload step of a build shift (`prepare.gameFiles`) through the runner's supervisor, with real temporary
 * repositories, the fake server serving the stored parts and a scripted runtime that calls the IPC as `aom` does.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

type Post = { status: number; json: Record<string, any> };
type Ctl = { post(path: '/v1/report' | '/v1/rpc', body: unknown): Promise<Post> };
const handoff = { report: { kind: 'outcome', outcomeId: 'handoff', note: 'built', data: {} } };
const verifyMerge = (ctl: Ctl) => ctl.post('/v1/rpc', { method: 'git.verify_merge', params: {} });

const VERSION = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d21';
const AT = '2027-01-02T08:00:00.000Z';
const GAME_JS_V1 = 'let score = 0;\n';
const GAME_JS_TEAM = 'let score = 0;\n// saves\n';
const GAME_JS_PERSON = 'let score = 10;\n';
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let script: (input: ShiftStartInput, ctl: Ctl) => Promise<void> = async () => undefined;
const parts = new Map<string, Buffer>();

async function start() {
  parts.clear();
  const adapter = new ScriptedAdapter(async (input, ctl) => {
    await script(input, ctl as unknown as Ctl);
  });
  h = await startHarness({ gameFileParts: parts }, { adapters: new Map([['mock', adapter]]) });
  return adapter;
}

/** The first upload lands on origin's main (as the project's first commit of the game); its sha. */
function firstUpload(): string {
  const dev = join(tmp(), 'dev');
  sh(h!.repo.root, 'git', ['clone', '-q', h!.repo.origin, dev]);
  sh(dev, 'git', ['config', 'user.email', 'dev@example.com']);
  sh(dev, 'git', ['config', 'user.name', 'Dev']);
  mkdirSync(join(dev, 'game'), { recursive: true });
  writeFileSync(join(dev, 'game', 'index.html'), '<html><script src="game.js"></script></html>\n');
  writeFileSync(join(dev, 'game', 'game.js'), GAME_JS_V1);
  sh(dev, 'git', ['add', '-A']);
  sh(dev, 'git', ['commit', '-qm', 'first upload']);
  sh(dev, 'git', ['push', '-q', 'origin', 'HEAD:main']);
  return sh(dev, 'git', ['rev-parse', 'HEAD']).trim();
}

/** The team's work on the card branch. */
function teamCommit(wt: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(wt, path, '..'), { recursive: true });
    writeFileSync(join(wt, path), body);
  }
  sh(wt, 'git', ['add', '-A']);
  sh(wt, 'git', ['commit', '-qm', 'team work']);
}

/** `prepare.gameFiles` for loose files, their bytes stored on the fake server. */
function gameFiles(
  files: { from: string; path: string; body: string }[],
  parentSha: string,
  over: Record<string, unknown> = {},
  store = true,
) {
  const bufs = files.map((f) => Buffer.from(f.body));
  if (store) for (const [i, b] of bufs.entries()) parts.set(`${VERSION}/${i + 1}`, b);
  return {
    versionId: VERSION,
    n: 2,
    kind: 'replace',
    parentSha,
    parts: files.map((f, i) => ({
      n: i + 1,
      path: f.from,
      size: bufs[i]!.byteLength,
      sha256: sha256(bufs[i]!),
    })),
    put: files.map((f, i) => ({
      part: i + 1,
      from: f.from,
      path: f.path,
      size: bufs[i]!.byteLength,
      sha256: sha256(bufs[i]!),
    })),
    remove: [],
    at: AT,
    ...over,
  };
}

const mergeHead = (wt: string): string | null => {
  try {
    return sh(wt, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).trim();
  } catch {
    return null;
  }
};

/** A first build shift that makes the worktree (the card branch holds the first upload); the card worktree. */
async function firstShift(): Promise<string> {
  script = async (_i, ctl) => {
    await ctl.post('/v1/report', handoff);
  };
  await h!.runShift({ stage: 'build' });
  return worktreeOf(h!);
}

const startedOf = (shiftId: string) =>
  h!.server.of('shift.started').find((m) => m.shiftId === shiftId) as Record<string, any> | undefined;

describe('the upload step of a build shift', () => {
  it('a clean merge: the team keeps its work, the card branch holds the upload, the hand-off goes through', async () => {
    await start();
    const first = firstUpload();
    const wt = await firstShift();
    teamCommit(wt, { 'app-shell.js': 'offline();\n', 'game/game.js': GAME_JS_TEAM });
    const prepare = {
      gameFiles: gameFiles(
        [{ from: 'index.html', path: 'game/index.html', body: '<html>v2</html>\n' }],
        first,
      ),
    };
    const seen: Record<string, any> = {};
    script = async (_i, ctl) => {
      seen.report = await ctl.post('/v1/report', handoff);
    };
    const { shiftId, ended } = await h!.runShift({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      prepare,
    });
    const started = startedOf(shiftId);
    expect(started?.gameFiles).toMatchObject({ versionId: VERSION, result: 'merged' });
    expect(h!.server.gamePartRequests).toEqual([`${VERSION}/1?shift=${shiftId}`]);
    expect(sh(wt, 'git', ['log', '--format=%s']).split('\n')).toContain(GAME_FILES_MERGE_MESSAGE);
    expect(readFileSync(join(wt, 'game', 'index.html'), 'utf8')).toBe('<html>v2</html>\n');
    expect(readFileSync(join(wt, 'game', 'game.js'), 'utf8')).toBe(GAME_JS_TEAM);
    expect(readFileSync(join(wt, 'app-shell.js'), 'utf8')).toBe('offline();\n');
    expect(seen.report.json.accepted ?? seen.report.status < 300).toBeTruthy();
    expect(ended.outcome).toBe('reported');
  }, 180_000);

  it('a conflict: left for the builder with a note, the hand-off held until verify-merge, then accepted', async () => {
    const adapter = await start();
    const first = firstUpload();
    const wt = await firstShift();
    teamCommit(wt, { 'app-shell.js': 'offline();\n', 'game/game.js': GAME_JS_TEAM });
    const prepare = {
      gameFiles: gameFiles(
        [
          { from: 'game.js', path: 'game/game.js', body: GAME_JS_PERSON },
          { from: 'level2.txt', path: 'game/level2.txt', body: 'level 2\n' },
        ],
        first,
      ),
    };
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      seen.merging = mergeHead(i.cwd);
      seen.conflicted = readFileSync(join(i.cwd, 'game', 'game.js'), 'utf8');
      seen.early = await ctl.post('/v1/report', handoff);
      seen.verifyEarly = await verifyMerge(ctl);
      writeFileSync(join(i.cwd, 'game', 'game.js'), GAME_JS_PERSON);
      sh(i.cwd, 'git', ['add', 'game/game.js']);
      sh(i.cwd, 'git', ['commit', '-q', '--no-edit']);
      seen.verify = await verifyMerge(ctl);
      seen.report = await ctl.post('/v1/report', handoff);
    };
    const { shiftId, ended } = await h!.runShift({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      prepare,
    });
    const started = startedOf(shiftId);
    expect(started?.gameFiles).toMatchObject({ result: 'merging', files: ['game/game.js'] });
    const commit = String(started?.gameFiles.commitSha);
    // the upload commit sits on the first upload only
    expect(sh(wt, 'git', ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1)).toEqual([
      first,
    ]);
    expect(seen.merging).toBe(commit);
    expect(seen.conflicted).toContain('<<<<<<<');
    // the builder's note is in the first message
    expect(adapter.inputs[1]?.prompt).toContain("## The person's new game files are waiting to be merged");
    expect(adapter.inputs[1]?.prompt).toContain('game/game.js');
    expect(seen.early.status).toBeGreaterThanOrEqual(400);
    expect(seen.verifyEarly.json.ok).toBe(false);
    expect(seen.verify.json.ok).toBe(true);
    expect(seen.verify.json.result.message).toBe("The merge of the person's new game files is complete.");
    expect(seen.report.status).toBeLessThan(300);
    expect(ended.outcome).toBe('reported');
    expect(readFileSync(join(wt, 'app-shell.js'), 'utf8')).toBe('offline();\n');
    expect(readFileSync(join(wt, 'game', 'level2.txt'), 'utf8')).toBe('level 2\n');
    sh(wt, 'git', ['merge-base', '--is-ancestor', commit, 'HEAD']);
  }, 180_000);

  it('an unfinished merge is kept for the next shift, which brings it back with the note and no new download', async () => {
    const adapter = await start();
    const first = firstUpload();
    const wt = await firstShift();
    teamCommit(wt, { 'game/game.js': GAME_JS_TEAM });
    const files = [{ from: 'game.js', path: 'game/game.js', body: GAME_JS_PERSON }];
    const seen: Record<string, any> = {};
    script = async (_i, ctl) => {
      seen.held = await ctl.post('/v1/report', handoff);
    };
    const one = await h!.runShift({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      prepare: { gameFiles: gameFiles(files, first) },
    });
    const commit = String(startedOf(one.shiftId)?.gameFiles.commitSha);
    expect(seen.held.status).toBeGreaterThanOrEqual(400);
    expect(String(seen.held.json.error ?? seen.held.json.message)).toMatch(/not merged in yet|merge/i);
    // the merge the builder left is still in the worktree after the shift
    expect(mergeHead(wt)).toBe(commit);
    const asked = h!.server.gamePartRequests.length;
    parts.clear();
    script = async (i, ctl) => {
      seen.again = mergeHead(i.cwd);
      writeFileSync(join(i.cwd, 'game', 'game.js'), GAME_JS_PERSON);
      sh(i.cwd, 'git', ['add', 'game/game.js']);
      sh(i.cwd, 'git', ['commit', '-q', '--no-edit']);
      seen.verify = await verifyMerge(ctl);
      seen.report = await ctl.post('/v1/report', handoff);
    };
    const two = await h!.runShift({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      prepare: { gameFiles: gameFiles(files, first, { commitSha: commit }, false) },
    });
    expect(startedOf(two.shiftId)?.gameFiles).toMatchObject({ result: 'merging', commitSha: commit });
    expect(h!.server.gamePartRequests.length).toBe(asked);
    expect(seen.again).toBe(commit);
    expect(adapter.inputs.at(-1)?.prompt).toContain(
      "## The person's new game files are waiting to be merged",
    );
    expect(seen.verify.json.ok).toBe(true);
    expect(seen.report.status).toBeLessThan(300);
    expect(two.ended.outcome).toBe('reported');
  }, 240_000);

  it('the stored files are gone: the shift does not start and the rejection names the game files code', async () => {
    await start();
    const first = firstUpload();
    const wt = await firstShift();
    const msg = makeShiftStart({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      remoteNormalized: h!.repo.remoteNormalized,
      prepare: {
        gameFiles: gameFiles([{ from: 'game.js', path: 'game/game.js', body: 'x();\n' }], first, {}, false),
      },
    });
    const head = sh(wt, 'git', ['rev-parse', 'HEAD']);
    h!.server.send('shift.start', msg);
    const rej = (await h!.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId)) as Record<
      string,
      any
    >;
    expect(rej.reason).toBe('internal');
    expect(rej.detail).toBe('game_files:upload_gone');
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(head);
    expect(mergeHead(wt)).toBeNull();
  }, 180_000);
});
