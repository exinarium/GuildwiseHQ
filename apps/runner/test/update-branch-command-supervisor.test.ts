import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * `aom git update-branch [--resolve | --abort]` during a build shift (`prepare.updateBranchCommand`), through the
 * runner's supervisor with real temporary repositories and a scripted runtime that calls the IPC as `aom` does.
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
const OFFER = { prepare: { updateBranchCommand: { workingBranch: 'main' } } };
const update = (ctl: Ctl, mode: 'update' | 'resolve' | 'abort' = 'update') =>
  ctl.post('/v1/rpc', { method: 'git.update_branch', params: { mode } });

let script: (input: ShiftStartInput, ctl: Ctl) => Promise<void> = async () => undefined;
async function start() {
  const adapter = new ScriptedAdapter(async (input, ctl) => {
    await script(input, ctl as unknown as Ctl);
    await ctl.post('/v1/report', handoff);
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
  return adapter;
}

/** Another developer lands a commit on origin's main. */
function landOnOrigin(files: Record<string, string>, message = 'dependency'): string {
  const dev = join(tmp(), 'dev');
  sh(h!.repo.root, 'git', ['clone', '-q', h!.repo.origin, dev]);
  sh(dev, 'git', ['config', 'user.email', 'dev@example.com']);
  sh(dev, 'git', ['config', 'user.name', 'Dev']);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dev, path, '..'), { recursive: true });
    writeFileSync(join(dev, path), body);
  }
  sh(dev, 'git', ['add', '-A']);
  sh(dev, 'git', ['commit', '-qm', message]);
  sh(dev, 'git', ['push', '-q', 'origin', 'HEAD:main']);
  return sh(dev, 'git', ['rev-parse', 'HEAD']);
}

function cardCommit(wt: string, path: string, body: string): string {
  mkdirSync(join(wt, path, '..'), { recursive: true });
  writeFileSync(join(wt, path), body);
  sh(wt, 'git', ['add', '-A']);
  sh(wt, 'git', ['commit', '-qm', `card ${path}`]);
  return sh(wt, 'git', ['rev-parse', 'HEAD']);
}

const isAncestor = (wt: string, a: string, b: string): boolean => {
  try {
    sh(wt, 'git', ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
};
const mergeHead = (wt: string): boolean => {
  try {
    sh(wt, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    return true;
  } catch {
    return false;
  }
};

/** A first build shift that makes the worktree; the card's work lands in the second one. */
async function firstShift(): Promise<string> {
  script = async () => undefined;
  await h!.runShift({ stage: 'build' });
  return worktreeOf(h!);
}

describe('aom git update-branch in a build shift', () => {
  it('the working branch moved (a new file under scripts/, a changed package.json): merged, old and new commit printed, guard quiet', async () => {
    const adapter = await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'card.txt', 'card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      seen.tip = landOnOrigin({
        'scripts/new.sh': 'echo new\n',
        'package.json': '{"name":"x","version":"2.0.0"}\n',
        'e2e/landed.spec.ts': 'test\n',
      });
      seen.r = await update(ctl);
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.file = existsSync(join(i.cwd, 'scripts/new.sh'));
      const branch = sh(i.cwd, 'git', ['symbolic-ref', 'HEAD']);
      seen.reflog = sh(i.cwd, 'git', ['log', '-g', '--format=%gs', branch]);
      seen.report = await ctl.post('/v1/report', handoff);
    };
    const { ended } = await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(true);
    const msg = String(seen.r.json.result.message);
    expect(msg).toContain(`moved from ${before.slice(0, 7)} to ${String(seen.head).slice(0, 7)}`);
    expect(isAncestor(wt, seen.tip, seen.head)).toBe(true);
    expect(sh(wt, 'git', ['rev-parse', `${seen.head}^1`])).toBe(before);
    expect(seen.file).toBe(true);
    expect(seen.reflog).toContain('(aom git update-branch)');
    // development's spec change came in by the update: not counted as the builder's
    expect(seen.report.json.error ?? '').not.toContain('builder_edited_e2e');
    expect(ended.outcome).toBe('reported');
    // the update-branch note is per shift: it opens the first message and names the command
    expect(adapter.inputs[1]?.prompt).toContain('## Bringing the branch up to date');
    expect(adapter.inputs[1]?.prompt).toMatch(/instead of `git rebase` or `git merge`/);
    expect(adapter.instructions[1]).not.toContain('## Bringing the branch up to date');
  }, 180_000);

  it('already up to date: says so and makes no commit', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'card.txt', 'card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      seen.r = await update(ctl);
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(true);
    expect(seen.r.json.result.message).toContain('nothing to do');
    expect(seen.head).toBe(before);
  }, 120_000);

  it('a conflict: nothing changed and the files listed; --resolve leaves only the conflict, --abort undoes it, then a resolved merge verifies', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'clash.txt', 'card side\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      landOnOrigin({ 'clash.txt': 'main side\n', 'scripts/other.sh': 'echo\n' });
      seen.r = await update(ctl);
      seen.afterUpdate = {
        head: sh(i.cwd, 'git', ['rev-parse', 'HEAD']),
        status: sh(i.cwd, 'git', ['status', '--porcelain']),
        merging: mergeHead(i.cwd),
        other: existsSync(join(i.cwd, 'scripts/other.sh')),
      };
      seen.resolve = await update(ctl, 'resolve');
      seen.midMerge = mergeHead(i.cwd);
      // the runner wrote the file that merged cleanly, in a folder read-only in the box
      seen.otherDuringMerge = existsSync(join(i.cwd, 'scripts/other.sh'));
      seen.abort = await update(ctl, 'abort');
      seen.afterAbort = {
        head: sh(i.cwd, 'git', ['rev-parse', 'HEAD']),
        status: sh(i.cwd, 'git', ['status', '--porcelain']),
        merging: mergeHead(i.cwd),
      };
      seen.nothing = await update(ctl, 'abort');
      // again, and this time the builder resolves it
      seen.resolve2 = await update(ctl, 'resolve');
      // a handoff while the merge is unfinished is held, and verify-merge says it is still in progress
      seen.early = await ctl.post('/v1/report', handoff);
      seen.verifyEarly = await ctl.post('/v1/rpc', { method: 'git.verify_merge', params: {} });
      writeFileSync(join(i.cwd, 'clash.txt'), 'card side\nmain side\n');
      sh(i.cwd, 'git', ['add', 'clash.txt']);
      sh(i.cwd, 'git', ['commit', '-q', '--no-edit']);
      seen.verify = await ctl.post('/v1/rpc', { method: 'git.verify_merge', params: {} });
      seen.final = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(true);
    expect(seen.r.json.result.message).toContain('conflicts in: clash.txt');
    expect(seen.r.json.result.message).toContain(`still on ${before.slice(0, 7)}`);
    expect(seen.r.json.result.message).toContain('aom git update-branch --resolve');
    expect(seen.afterUpdate).toEqual({ head: before, status: '', merging: false, other: false });
    expect(seen.resolve.json.ok).toBe(true);
    expect(seen.resolve.json.result.message).toContain('clash.txt');
    expect(seen.midMerge).toBe(true);
    expect(seen.otherDuringMerge).toBe(true);
    expect(seen.abort.json.ok).toBe(true);
    expect(seen.afterAbort).toEqual({ head: before, status: '', merging: false });
    expect(seen.nothing.json.result.message).toContain('nothing to undo');
    expect(seen.resolve2.json.ok).toBe(true);
    expect(seen.early.status).toBe(422);
    expect(seen.early.json.guardViolations.map((v: any) => v.rule)).toEqual(['merge_unresolved']);
    expect(String(seen.early.json.guardViolations[0].detail)).toContain('aom git update-branch --abort');
    expect(seen.verifyEarly.json.ok).toBe(false);
    expect(seen.verify.json.ok).toBe(true);
    expect(seen.verify.json.result.message).toContain('complete');
    expect(sh(wt, 'git', ['rev-parse', `${seen.final}^1`])).toBe(before);
    expect(readFileSync(join(wt, 'clash.txt'), 'utf8')).toBe('card side\nmain side\n');
  }, 180_000);

  it('a conflict in a folder the box cannot write: not resolvable here, and --resolve undoes the merge', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'scripts/x.sh', 'echo card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      landOnOrigin({ 'scripts/x.sh': 'echo main\n' });
      seen.r = await update(ctl);
      seen.resolve = await update(ctl, 'resolve');
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.status = sh(i.cwd, 'git', ['status', '--porcelain']);
      seen.merging = mergeHead(i.cwd);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.result.message).toContain('You cannot edit scripts/x.sh in this box');
    expect(seen.resolve.json.ok).toBe(false);
    expect(seen.resolve.json.error).toContain('The merge was undone');
    expect(seen).toMatchObject({ head: before, status: '', merging: false });
  }, 180_000);

  it('uncommitted tracked changes: refused, commit first', async () => {
    await start();
    const wt = await firstShift();
    cardCommit(wt, 'card.txt', 'card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      landOnOrigin({ 'dep.txt': 'dep\n' });
      writeFileSync(join(i.cwd, 'card.txt'), 'edited\n');
      seen.r = await update(ctl);
      seen.resolve = await update(ctl, 'resolve');
      sh(i.cwd, 'git', ['checkout', '--', 'card.txt']);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(false);
    expect(seen.r.json.error).toContain('Commit your work first');
    expect(seen.resolve.json.error).toContain('commit your work first');
  }, 120_000);

  for (const [refused, text] of [
    ['stacked', "built on another card's branch"],
    ['reviewed', 'The review verdict has been given'],
    ['stage', 'is for the build stage'],
    ['something-new', 'not available for this card in this stage'],
  ] as const)
    it(`refused (${refused}): the message, nothing moved, and the instructions do not name it`, async () => {
      const adapter = await start();
      const wt = await firstShift();
      const before = cardCommit(wt, 'card.txt', 'card\n');
      const seen: Record<string, any> = {};
      script = async (i, ctl) => {
        landOnOrigin({ 'dep.txt': 'dep\n' });
        seen.r = await update(ctl);
        seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      };
      await h!.runShift({
        stage: 'build',
        mode: 'reuse',
        worktreePath: wt,
        prepare: { updateBranchCommand: { workingBranch: 'main', refused } },
      });
      expect(seen.r.json.ok).toBe(false);
      expect(seen.r.json.error).toContain(text);
      expect(seen.head).toBe(before);
      expect(adapter.instructions[1]).not.toContain('## Bringing the branch up to date');
    }, 120_000);

  it('an older server (no offer): the command is not available and the instructions are as before', async () => {
    const adapter = await start();
    const wt = await firstShift();
    const seen: Record<string, any> = {};
    script = async (_i, ctl) => {
      seen.r = await update(ctl);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt });
    expect(seen.r.json.ok).toBe(false);
    expect(seen.r.json.error).toContain('the server did not offer it');
    expect(adapter.instructions[1]).not.toContain('## Bringing the branch up to date');
  }, 120_000);
});
