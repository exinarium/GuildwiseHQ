import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * `aom git update-branch` when origin's working branch adds the first file under a protected name that the sandbox holds
 * an empty placeholder for in the work copy (Claude Code's bwrap makes them as mount points), and the builder text for a
 * merge in progress, which names only the commands the shift offers.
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
const inTree = (wt: string, name: string): boolean => sh(wt, 'git', ['ls-tree', 'HEAD', '--', name]) !== '';

/** What bwrap leaves for a missing protected name: an empty read-only file. */
function placeholder(wt: string, name: string): void {
  writeFileSync(join(wt, name), '');
  chmodSync(join(wt, name), 0o444);
}
const placeholderState = (wt: string, name: string) => {
  try {
    const st = lstatSync(join(wt, name));
    return { file: st.isFile(), size: st.size, mode: st.mode & 0o777 };
  } catch {
    return null;
  }
};
const PLACEHOLDER = { file: true, size: 0, mode: 0o444 };

/** Everything that tells whether the work copy is as it was. */
const snapshot = (wt: string) => ({
  head: sh(wt, 'git', ['rev-parse', 'HEAD']),
  branch: sh(wt, 'git', ['symbolic-ref', 'HEAD']),
  status: sh(wt, 'git', ['status', '--porcelain', '--untracked-files=all']),
  merging: mergeHead(wt),
  rebasing: ['rebase-merge', 'rebase-apply'].some((d) =>
    existsSync(sh(wt, 'git', ['rev-parse', '--git-path', d]).replace(/^(?!\/)/, `${wt}/`)),
  ),
  github: placeholderState(wt, '.github'),
  scripts: placeholderState(wt, 'scripts'),
});

const RAW_GIT = /error:|would be overwritten|Aborting|Please move|untracked working tree/;

async function firstShift(): Promise<string> {
  script = async () => undefined;
  await h!.runShift({ stage: 'build' });
  return worktreeOf(h!);
}

describe('aom git update-branch over sandbox placeholders', () => {
  it('a commit adds the first file under .github/ and a file-type protected name: merged, placeholder gone, others kept', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'card.txt', 'card\n');
    for (const n of ['.github', 'scripts', 'bunfig.toml']) expect(inTree(wt, n)).toBe(false);
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      for (const n of ['.github', 'scripts', 'bunfig.toml']) placeholder(i.cwd, n);
      seen.tip = landOnOrigin({ '.github/workflows/ci.yml': 'on: push\n', 'bunfig.toml': '[install]\n' });
      seen.r = await update(ctl);
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.ci = existsSync(join(i.cwd, '.github/workflows/ci.yml'));
      seen.githubDir = lstatSync(join(i.cwd, '.github')).isDirectory();
      seen.bunfig = readFileSync(join(i.cwd, 'bunfig.toml'), 'utf8');
      seen.scripts = placeholderState(i.cwd, 'scripts');
      seen.untracked = sh(i.cwd, 'git', ['ls-files', '--others']);
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(true);
    expect(String(seen.r.json.result.message)).toContain(`moved from ${before.slice(0, 7)}`);
    expect(isAncestor(wt, seen.tip, seen.head)).toBe(true);
    expect(seen.ci).toBe(true);
    expect(seen.githubDir).toBe(true);
    expect(seen.bunfig).toBe('[install]\n');
    // a protected name the merge does not create keeps its placeholder
    expect(seen.scripts).toEqual(PLACEHOLDER);
    expect(String(seen.untracked).split('\n')).toContain('scripts');
  }, 180_000);

  it('the update cannot be done (an untracked file of the builder in the way): one clean line, the work copy as before', async () => {
    await start();
    const wt = await firstShift();
    cardCommit(wt, 'card.txt', 'card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      placeholder(i.cwd, '.github');
      placeholder(i.cwd, 'scripts');
      writeFileSync(join(i.cwd, 'dep.txt'), 'mine\n');
      seen.tip = landOnOrigin({ '.github/workflows/ci.yml': 'on: push\n', 'dep.txt': 'theirs\n' });
      seen.before = snapshot(i.cwd);
      seen.r = await update(ctl);
      seen.after = snapshot(i.cwd);
      seen.dep = readFileSync(join(i.cwd, 'dep.txt'), 'utf8');
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(false);
    const error = String(seen.r.json.error);
    expect(error).not.toContain('\n');
    expect(error).not.toMatch(RAW_GIT);
    expect(error).toContain('was not updated');
    expect(error).toContain('`.github`');
    expect(error).toContain('dep.txt');
    expect(seen.after).toEqual(seen.before);
    expect(seen.after.github).toEqual(PLACEHOLDER);
    expect(seen.after.scripts).toEqual(PLACEHOLDER);
    expect(seen.after.merging).toBe(false);
    expect(seen.after.rebasing).toBe(false);
    expect(seen.dep).toBe('mine\n');
  }, 180_000);

  it('something other than an empty placeholder at the protected name: one clean line naming it, nothing touched', async () => {
    await start();
    const wt = await firstShift();
    cardCommit(wt, 'card.txt', 'card\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      writeFileSync(join(i.cwd, 'scripts'), 'notes of mine\n');
      landOnOrigin({ 'scripts/x.sh': 'echo\n' });
      seen.before = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.r = await update(ctl);
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.scripts = readFileSync(join(i.cwd, 'scripts'), 'utf8');
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.r.json.ok).toBe(false);
    const error = String(seen.r.json.error);
    expect(error).not.toContain('\n');
    expect(error).not.toMatch(RAW_GIT);
    expect(error).toContain('`scripts`');
    expect(error).toContain('was not updated');
    // no placeholder was involved on this path: none is mentioned
    expect(error).not.toMatch(/placeholder|in place/);
    expect(seen.head).toBe(seen.before);
    expect(seen.scripts).toBe('notes of mine\n');
  }, 180_000);

  it('--resolve with a conflict and a new scripts/ file: the conflict is left, scripts/x.sh written, --abort cleans up', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'clash.txt', 'card side\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      placeholder(i.cwd, 'scripts');
      placeholder(i.cwd, '.github');
      landOnOrigin({ 'clash.txt': 'main side\n', 'scripts/x.sh': 'echo\n' });
      seen.resolve = await update(ctl, 'resolve');
      seen.merging = mergeHead(i.cwd);
      seen.x = existsSync(join(i.cwd, 'scripts/x.sh'));
      seen.github = placeholderState(i.cwd, '.github');
      seen.early = await ctl.post('/v1/report', handoff);
      seen.abort = await update(ctl, 'abort');
      seen.after = {
        head: sh(i.cwd, 'git', ['rev-parse', 'HEAD']),
        status: sh(i.cwd, 'git', ['status', '--porcelain', '--untracked-files=no']),
        merging: mergeHead(i.cwd),
      };
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.resolve.json.ok).toBe(true);
    expect(seen.resolve.json.result.message).toContain('clash.txt');
    expect(seen.merging).toBe(true);
    expect(seen.x).toBe(true);
    expect(seen.github).toEqual(PLACEHOLDER);
    // the merge is the runner's and the command is offered: both commands are named
    expect(seen.early.status).toBe(422);
    const detail = String(seen.early.json.guardViolations[0].detail);
    expect(detail).toContain('`aom git update-branch --abort`');
    expect(detail).toContain('`aom git verify-merge`');
    expect(seen.abort.json.ok).toBe(true);
    expect(seen.after).toEqual({ head: before, status: '', merging: false });
  }, 180_000);

  it('--resolve where the merge cannot be written (an untracked file in the way): a clean error, the placeholder back', async () => {
    await start();
    const wt = await firstShift();
    const before = cardCommit(wt, 'clash.txt', 'card side\n');
    const seen: Record<string, any> = {};
    script = async (i, ctl) => {
      placeholder(i.cwd, 'scripts');
      writeFileSync(join(i.cwd, 'dep.txt'), 'mine\n');
      landOnOrigin({ 'clash.txt': 'main side\n', 'scripts/x.sh': 'echo\n', 'dep.txt': 'theirs\n' });
      seen.resolve = await update(ctl, 'resolve');
      seen.head = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
      seen.merging = mergeHead(i.cwd);
      seen.scripts = placeholderState(i.cwd, 'scripts');
      seen.dep = readFileSync(join(i.cwd, 'dep.txt'), 'utf8');
    };
    await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...OFFER });
    expect(seen.resolve.json.ok).toBe(false);
    const error = String(seen.resolve.json.error);
    expect(error).not.toContain('\n');
    expect(error).not.toMatch(RAW_GIT);
    expect(error).toContain('dep.txt');
    expect(seen.head).toBe(before);
    expect(seen.merging).toBe(false);
    expect(seen.scripts).toEqual(PLACEHOLDER);
    expect(seen.dep).toBe('mine\n');
  }, 180_000);
});

describe('the builder text for a merge in progress names only offered commands', () => {
  for (const [label, prepare] of [
    ['the server did not offer aom git update-branch', {}],
    [
      'the server offered it with a refusal',
      { prepare: { updateBranchCommand: { workingBranch: 'main', refused: 'reviewed' } } },
    ],
  ] as const) {
    it(`${label}: the merge_unresolved text names no update-branch and no verify-merge`, async () => {
      await start();
      const wt = await firstShift();
      cardCommit(wt, 'clash.txt', 'card side\n');
      const seen: Record<string, any> = {};
      script = async (i, ctl) => {
        landOnOrigin({ 'clash.txt': 'main side\n' });
        sh(i.cwd, 'git', ['fetch', '-q', 'origin', 'main']);
        try {
          sh(i.cwd, 'git', ['merge', '-q', 'FETCH_HEAD']);
        } catch {}
        seen.merging = mergeHead(i.cwd);
        seen.early = await ctl.post('/v1/report', handoff);
        sh(i.cwd, 'git', ['merge', '--abort']);
      };
      await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...prepare });
      expect(seen.merging).toBe(true);
      expect(seen.early.status).toBe(422);
      const v = seen.early.json.guardViolations.find((x: any) => x.rule === 'merge_unresolved');
      const detail = String(v?.detail);
      expect(detail).not.toContain('update-branch');
      expect(detail).not.toContain('verify-merge');
      expect(detail).toContain('`git commit --no-edit`');
      expect(detail).toContain('`aom question`');
    }, 180_000);
  }
});
