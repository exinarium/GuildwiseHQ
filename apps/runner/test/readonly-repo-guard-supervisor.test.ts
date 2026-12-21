import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { advanceLocalBranch, casUpdateRef, git as runnerGit } from '../src/git/git.ts';
import { sealBranch } from '../src/git/sign-off.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

/**
 * GWP-358 on the runner's real path, layer 1 off: a read-only shift (review) that writes the shared repository outside its
 * worktree is refused at report time and everything is put back at shift end.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const write = (root: string, rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};
const report = {
  report: {
    kind: 'outcome',
    outcomeId: 'approve',
    note: 'ok',
    data: {
      score: 5,
      risk: 'low',
      riskAnalysis: 'small change',
      checklist: {
        items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
      },
    },
  },
};

async function review(script: (i: ShiftStartInput, ctl: Ctl, common: string) => Promise<void>) {
  const repo = makeRepo();
  let n = 0;
  let cwd = '';
  const seen: { post?: { status: number; json: Record<string, any> } } = {};
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    n++;
    cwd = i.cwd;
    if (n === 1) {
      write(i.cwd, 'src/one.ts', 'one\n');
      git(i.cwd, 'add', '-A');
      git(i.cwd, 'commit', '-qm', 'one');
      git(repo.clone, 'branch', '-f', 'other', 'main');
      git(repo.clone, 'tag', 'v1', 'main');
      return;
    }
    const common = git(i.cwd, 'rev-parse', '--git-common-dir');
    await script(i, ctl, join(i.cwd, common).replace(/\/\.\.\//, '/'));
    seen.post ??= await ctl.post('/v1/report', report);
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  await h.runShift({ stage: 'build', e2eGlobs: ['e2e/**'] });
  const { ended } = await h.runShift({ stage: 'review', e2eGlobs: ['e2e/**'] });
  const refs = () => git(repo.clone, 'for-each-ref', '--format=%(refname) %(objectname)');
  return { repo, cwd, ended, post: seen.post, refs };
}

describe('GWP-358: a read-only shift may not write the shared repository', () => {
  it('branch and tag moves are refused, named and put back', async () => {
    let before = '';
    const out = await review(async (i, ctl) => {
      const repoDir = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      before = git(repoDir, '--git-dir', repoDir, 'for-each-ref', '--format=%(refname) %(objectname)');
      git(i.cwd, 'update-ref', 'refs/heads/other', 'HEAD');
      git(i.cwd, 'branch', 'fresh');
      git(i.cwd, 'tag', '-d', 'v1');
      git(i.cwd, 'tag', 'v2');
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.message)).toMatch(/readonly_|Report rejected/);
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_ref_changed');
    expect(rules).toContain('refs/heads/other');
    expect(out.refs()).toBe(before);
  }, 120_000);

  it('gap 2: config, a hook and info writes are refused and restored', async () => {
    let cfg = '';
    const out = await review(async (i) => {
      const common = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      cfg = readFileSync(join(common, 'config'), 'utf8');
      writeFileSync(join(common, 'config'), `${cfg}[core]\n\thooksPath = /tmp/evil\n`);
      write(common, 'hooks/pre-commit', '#!/bin/sh\nexit 0\n');
      write(common, 'info/attributes', '* filter=x\n');
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.message)).toMatch(/readonly_|Report rejected/);
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_git_config_changed');
    expect(rules).toContain('readonly_git_hooks_changed');
    expect(rules).toContain('readonly_git_info_changed');
    const common = git(out.repo.clone, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    expect(readFileSync(join(common, 'config'), 'utf8')).toBe(cfg);
    expect(existsSync(join(common, 'hooks/pre-commit'))).toBe(false);
    expect(existsSync(join(common, 'info/attributes'))).toBe(false);
  }, 120_000);

  it('gap 4: a repointed .git file cannot hide a branch move', async () => {
    let dotGit = '';
    const out = await review(async (i) => {
      dotGit = readFileSync(join(i.cwd, '.git'), 'utf8');
      git(i.cwd, 'update-ref', 'refs/heads/main', 'HEAD');
      const fake = tmp('fake-');
      sh(fake, 'git', ['init', '-q']);
      writeFileSync(join(i.cwd, '.git'), `gitdir: ${join(fake, '.git')}\n`);
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.message)).toMatch(/readonly_|Report rejected/);
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_git_pointer_changed');
    expect(rules).toContain('refs/heads/main');
    expect(readFileSync(join(out.cwd, '.git'), 'utf8')).toBe(dotGit);
    expect(git(out.repo.clone, 'rev-parse', 'refs/heads/main')).toBe(
      git(out.repo.clone, 'rev-parse', 'refs/remotes/origin/main'),
    );
  }, 120_000);

  it('a restore that cannot be done fails closed: rollback failed and the clone quarantined', async () => {
    const out = await review(async (i) => {
      const common = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      git(i.cwd, 'update-ref', 'refs/heads/other', 'HEAD');
      writeFileSync(join(common, 'refs/heads/other.lock'), '');
    });
    expect(JSON.stringify(out.ended.guardViolations)).toContain('readonly_rollback_failed');
    const q = JSON.parse(readFileSync(join(h!.dataDir, 'quarantine.json'), 'utf8')) as {
      scope: string;
      reason: string;
    }[];
    expect(q).toHaveLength(1);
    expect(q[0]?.scope).toBe('clone');
  }, 120_000);

  it('a CAS move via casUpdateRef and a tagged conflict fast-forward are accepted with the snapshot active', async () => {
    let tip = '';
    const out = await review(async (i) => {
      tip = git(i.cwd, 'rev-parse', 'HEAD');
      const old = git(i.cwd, 'rev-parse', 'refs/heads/other');
      const r = await casUpdateRef(i.cwd, 'refs/heads/other', tip, old, 'test cas move');
      expect(r.exitCode).toBe(0);
      // the shift-preparation sync of the working branch (a local fast-forward by the runner)
      await advanceLocalBranch(i.cwd, 'main', tip);
    });
    expect(JSON.stringify(out.post)).toContain('"accepted":true');
    expect(git(out.repo.clone, 'rev-parse', 'refs/heads/other')).toBe(tip);
  }, 120_000);

  it('the sign-off rewrite of the card branch (GWP-45/GWP-64 race) is accepted and not rolled back', async () => {
    let signed = '';
    let before = '';
    let rewritten = -1;
    const out = await review(async (i) => {
      before = git(i.cwd, 'rev-parse', 'HEAD');
      const branch = git(i.cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
      const r = await sealBranch(i.cwd, {
        branch,
        base: 'main',
        id: { name: 'Bot Name', email: 'bot@example.test' },
        cardRef: 'TOY-1',
      });
      rewritten = r.rewritten;
      signed = git(i.cwd, 'rev-parse', 'HEAD');
    });
    // the runner's own rewrite is neither a refusal nor undone (runnerChain still accepts it after the repository restore)
    expect(JSON.stringify(out.ended.guardViolations ?? [])).not.toMatch(/readonly_/);
    expect(JSON.stringify(out.post)).toContain('"accepted":true');
    expect(rewritten).toBeGreaterThan(0);
    expect(signed).not.toBe(before);
    expect(git(out.cwd, 'rev-parse', 'HEAD')).toBe(signed);
  }, 120_000);

  it('a hand edit of branch config is refused and put back; the next start is rejected after a failed restore', async () => {
    let cfg = '';
    const out = await review(async (i) => {
      const common = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      cfg = readFileSync(join(common, 'config'), 'utf8');
      git(i.cwd, 'config', 'branch.main.remote', 'evil');
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(JSON.stringify(out.ended.guardViolations)).toContain('readonly_git_config_changed');
    expect(JSON.stringify(out.ended.guardViolations)).toContain('branch.main.remote');
    const common = git(out.repo.clone, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    expect(readFileSync(join(common, 'config'), 'utf8')).toBe(cfg);
  }, 120_000);

  it('a tag-only move and a symbolic-ref write on the main checkout are refused and put back', async () => {
    let before = '';
    let head = '';
    const out = await review(async (i) => {
      const common = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      before = git(common, '--git-dir', common, 'for-each-ref', '--format=%(refname) %(objectname)');
      head = readFileSync(join(common, 'HEAD'), 'utf8');
      git(i.cwd, 'tag', '-f', 'v1', 'HEAD');
      writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/other\n');
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(JSON.stringify(out.ended.guardViolations)).toContain('refs/tags/v1');
    expect(JSON.stringify(out.ended.guardViolations)).toContain('HEAD of the main checkout');
    expect(out.refs()).toBe(before);
    const common = git(out.repo.clone, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    expect(readFileSync(join(common, 'HEAD'), 'utf8')).toBe(head);
  }, 120_000);

  it('after a failed restore the next shift on the clone is rejected until a retry verifies the restore', async () => {
    let runs = 0;
    const out = await review(async (i) => {
      if (++runs > 1) return; // the later shifts only look
      const common = git(i.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      git(i.cwd, 'update-ref', 'refs/heads/other', 'HEAD');
      writeFileSync(join(common, 'refs/heads/other.lock'), '');
    });
    expect(JSON.stringify(out.ended.guardViolations)).toContain('readonly_rollback_failed');
    const common = git(out.repo.clone, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    // the next start is refused while the lock holds the restore
    const msg = makeShiftStart({
      stage: 'review',
      e2eGlobs: ['e2e/**'],
      remoteNormalized: out.repo.remoteNormalized,
    });
    h!.server.send('shift.start', msg);
    const rejected = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(JSON.stringify(rejected)).toMatch(/quarantine/);
    // legitimate moves between the failure and the retry: a sibling's new branch (runner git) and a moved tag
    const tip = git(out.repo.clone, 'rev-parse', 'refs/heads/main');
    const other = git(out.repo.clone, 'rev-parse', 'refs/heads/other');
    await runnerGit(out.repo.clone, ['branch', 'sibling', other]);
    git(out.repo.clone, 'tag', '-f', 'v1', other);
    // the lock goes; the CAS retry verifies and lifts the quarantine
    rmSync(join(common, 'refs/heads/other.lock'), { force: true });
    const again = await h!.runShift({ stage: 'review', e2eGlobs: ['e2e/**'] });
    expect(JSON.stringify(again.ended)).not.toMatch(/quarantined/);
    const q = JSON.parse(readFileSync(join(h!.dataDir, 'quarantine.json'), 'utf8')) as unknown[];
    expect(q).toHaveLength(0);
    // only the recorded item was put back; the later moves survive the retry
    expect(git(out.repo.clone, 'rev-parse', 'refs/heads/other')).toBe(tip);
    expect(git(out.repo.clone, 'rev-parse', 'refs/heads/sibling')).toBe(other);
    expect(git(out.repo.clone, 'rev-parse', 'refs/tags/v1')).toBe(other);
  }, 180_000);

  it('a runner-made ref move during the shift is accepted', async () => {
    let tip = '';
    const out = await review(async (i, ctl) => {
      // the runner's own git (journaled), as a base sync or a branch removal does
      await runnerGit(i.cwd, ['update-ref', 'refs/heads/other', 'HEAD']);
      tip = git(i.cwd, 'rev-parse', 'HEAD');
      void ctl;
    });
    expect(JSON.stringify(out.post)).toContain('"accepted":true');
    expect(git(out.repo.clone, 'rev-parse', 'refs/heads/other')).toBe(tip);
  }, 120_000);
});
