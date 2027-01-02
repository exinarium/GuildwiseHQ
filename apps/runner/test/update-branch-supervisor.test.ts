import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { holdWorktree } from '../src/adapters/sandbox-placeholders.ts';
import type { Logger } from '../src/log.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * Bringing the card branch up to date with origin's working branch before a build shift (`prepare.updateBranch`),
 * through the runner's supervisor with real temporary repositories and a scripted runtime.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const handoff = { report: { kind: 'outcome', outcomeId: 'handoff', note: 'built', data: {} } };
const UPDATE = { prepare: { updateBranch: { workingBranch: 'main' } } };

function capture(): { log: Logger; warn: string[] } {
  const warn: string[] = [];
  return { warn, log: { info() {}, warn: (m: string) => void warn.push(m), error() {} } };
}

/** The runtime: records the files it sees in the worktree when the session starts. */
async function start(log: Logger, look: string[] = []) {
  const seen: Record<string, boolean>[] = [];
  const adapter = new ScriptedAdapter(async (input, ctl) => {
    const cwd = (input as { cwd?: string }).cwd ?? '';
    const s: Record<string, boolean> = {};
    for (const f of look) {
      try {
        readFileSync(join(cwd, f));
        s[f] = true;
      } catch {
        s[f] = false;
      }
    }
    seen.push(s);
    await ctl.post('/v1/report', handoff);
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), log });
  return { adapter, seen };
}

/** Another developer lands a commit on origin's main (a dependency merging). */
function landOnOrigin(h: Harness, files: Record<string, string>, message = 'dependency'): string {
  const dev = join(tmp(), 'dev');
  sh(h.repo.root, 'git', ['clone', '-q', h.repo.origin, dev]);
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

const baseNote = (md: string) => /## Base commit\n[^\n]*`([0-9a-f]{40})`/.exec(md)?.[1];

describe('the card branch is brought up to date before a build shift', () => {
  it('early design, then a dependency lands (a new file under scripts/): merged before the session, text names the move', async () => {
    const c = capture();
    const { adapter, seen } = await start(c.log, ['scripts/new.mjs']);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const before = cardCommit(wt, 'card.txt', 'card\n');
    const tip = landOnOrigin(h!, { 'scripts/new.mjs': 'export {};\n' });
    const { shiftId, ended } = await h!.runShift({
      stage: 'build',
      mode: 'reuse',
      worktreePath: wt,
      ...UPDATE,
    });
    expect(ended.outcome).toBe('reported');
    const head = sh(wt, 'git', ['rev-parse', 'HEAD']);
    expect(head).not.toBe(before);
    expect(isAncestor(wt, tip, head)).toBe(true);
    expect(isAncestor(wt, before, head)).toBe(true);
    expect(sh(wt, 'git', ['rev-parse', 'HEAD^1'])).toBe(before);
    // the session saw the dependency's file
    expect(seen[1]?.['scripts/new.mjs']).toBe(true);
    const prompt = adapter.inputs[1]?.prompt ?? '';
    expect(prompt).toContain('## Branch brought up to date');
    expect(prompt).toContain(`from commit \`${before.slice(0, 7)}\` to commit \`${head.slice(0, 7)}\``);
    // the base commit is the tip the branch really contains
    expect(baseNote(prompt)).toBe(tip);
    expect(adapter.instructions[1]).not.toContain(tip);
    const started = h!.server.received.find(
      (m) => m.type === 'shift.started' && (m as { shiftId?: string }).shiftId === shiftId,
    ) as Record<string, any> | undefined;
    expect(started?.branchUpdate).toMatchObject({ result: 'merged', from: before, to: head, tip });
    expect(started?.worktree?.rebased).toBe(true);
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
  }, 120_000);

  it('a branch that already contains the tip: no new commit and no "moved" text', async () => {
    const c = capture();
    const { adapter } = await start(c.log);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const before = cardCommit(wt, 'card.txt', 'card\n');
    const count = sh(wt, 'git', ['rev-list', '--count', 'HEAD']);
    const { shiftId } = await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...UPDATE });
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(sh(wt, 'git', ['rev-list', '--count', 'HEAD'])).toBe(count);
    expect(adapter.inputs[1]?.prompt ?? '').not.toContain('Branch brought up to date');
    const started = h!.server.received.find(
      (m) => m.type === 'shift.started' && (m as { shiftId?: string }).shiftId === shiftId,
    ) as Record<string, any> | undefined;
    expect(started?.branchUpdate?.result).toBe('up_to_date');
    expect(started?.worktree?.rebased).toBeUndefined();
  }, 120_000);

  it('a conflict: the shift starts, the branch and the worktree are as before, the text lists the file', async () => {
    const c = capture();
    const { adapter } = await start(c.log);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const before = cardCommit(wt, 'README.md', '# card side\n');
    landOnOrigin(h!, { 'README.md': '# working side\n', 'scripts/other.mjs': 'x\n' });
    const { ended } = await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...UPDATE });
    expect(ended.outcome).toBe('reported');
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(sh(wt, 'git', ['branch', '--show-current'])).not.toBe('');
    expect(sh(wt, 'git', ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    expect(() => sh(wt, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# card side\n');
    const prompt = adapter.inputs[1]?.prompt ?? '';
    expect(prompt).toContain("## Your branch is behind origin's `main`");
    expect(prompt).toContain('- `README.md`');
    expect(prompt).toContain('Resolve the conflict first');
    expect(c.warn.some((l) => l.includes('conflict in README.md'))).toBe(true);
  }, 120_000);

  it('no instruction (an older server): a stale branch is left as it is', async () => {
    const c = capture();
    const { adapter } = await start(c.log);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const before = cardCommit(wt, 'card.txt', 'card\n');
    landOnOrigin(h!, { 'dep.txt': 'dep\n' });
    const { ended, shiftId } = await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt });
    expect(ended.outcome).toBe('reported');
    expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(before);
    expect(adapter.inputs[1]?.prompt ?? '').not.toContain('Branch brought up to date');
    const started = h!.server.received.find(
      (m) => m.type === 'shift.started' && (m as { shiftId?: string }).shiftId === shiftId,
    ) as Record<string, any> | undefined;
    expect(started?.branchUpdate).toBeUndefined();
  }, 120_000);

  it('another shift works in the worktree: skipped, the branch stays', async () => {
    const c = capture();
    await start(c.log);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const before = cardCommit(wt, 'card.txt', 'card\n');
    landOnOrigin(h!, { 'dep.txt': 'dep\n' });
    const release = holdWorktree(wt, 'another-shift');
    try {
      const { shiftId } = await h!.runShift({ stage: 'build', mode: 'reuse', worktreePath: wt, ...UPDATE });
      expect(sh(wt, 'git', ['rev-parse', 'HEAD'])).toBe(before);
      const started = h!.server.received.find(
        (m) => m.type === 'shift.started' && (m as { shiftId?: string }).shiftId === shiftId,
      ) as Record<string, any> | undefined;
      expect(started?.branchUpdate).toEqual({
        result: 'skipped',
        reason: 'another shift works in this worktree',
      });
    } finally {
      release();
    }
  }, 120_000);
});
