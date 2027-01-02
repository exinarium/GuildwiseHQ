import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { git as runnerGit } from '../src/git/git.ts';
import { makeShiftStart, type ShiftOptions } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, type TestRepo, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

/**
 * GWP-511 on the runner's real path, layer 1 off: a shift on a read-only checkout (planning without a card worktree; the
 * architect before the card's dependencies landed) has no branch of its own. What it changes in the shared repository
 * is refused at report time, put back at shift end and reported, as GWP-358 does for read-only card worktrees.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const commonOf = (dir: string) => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
const ASSUMPTIONS = [{ assumption: 'TOY-0 exports greet()', dependency: 'TOY-0', ifWrong: 'call the API' }];

interface Kind {
  name: string;
  shift: Omit<ShiftOptions, 'remoteNormalized'>;
  report: (i: ShiftStartInput) => Record<string, unknown>;
}

const KINDS: Kind[] = [
  {
    name: 'a planning shift (planner, no card worktree)',
    shift: { stage: 'planning', mode: 'readonly' },
    report: () => ({ report: { kind: 'outcome', outcomeId: 'planned', note: 'planned' } }),
  },
  {
    name: 'an architect shift before the dependencies landed',
    shift: {
      stage: 'investigate',
      mode: 'readonly',
      briefExtra: {
        investigation: {
          reportPath: 'docs/investigations/TOY-1-add-greeting.md',
          location: 'repo',
          folder: 'docs/investigations',
          investigationOnly: false,
          mergeMainFirst: false,
          readOnly: true,
          unlandedDependencies: [{ ref: 'TOY-0', title: 'Base', status: 'queued' }],
        },
      },
    },
    report: (i) => {
      writeFileSync(join(i.sandbox.tmp, 'report.md'), '# design\n\nUses greet().\n');
      return {
        report: {
          kind: 'outcome',
          outcomeId: 'handoff',
          note: 'done',
          data: { reportPath: 'report.md', summary: 'Build it.', location: 'repo', assumptions: ASSUMPTIONS },
        },
      };
    },
  },
];

type Script = (
  i: ShiftStartInput,
  ctl: Ctl,
  checkout: string,
  common: string,
  repo: TestRepo,
) => Promise<void>;

/** One shift of `kind` running `script` in its read-only checkout, then its report. */
async function run(kind: Kind, script: Script, opts: { repo?: TestRepo; reportOnce?: boolean } = {}) {
  const repo = opts.repo ?? makeRepo();
  git(repo.clone, 'tag', 'v1', 'main');
  git(repo.clone, 'tag', 'old', 'main');
  // a second commit on another branch: something main can be moved to that origin does not have
  git(repo.clone, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(repo.clone, 'side.txt'), 'side\n');
  git(repo.clone, 'add', '-A');
  git(repo.clone, 'commit', '-qm', 'side');
  git(repo.clone, 'checkout', '-q', 'main');
  const side = git(repo.clone, 'rev-parse', 'side');
  const seen: { post?: { status: number; json: Record<string, any> }; checkout?: string } = {};
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    const checkout = (i.readDirs ?? []).find((d) => existsSync(join(d, '.git')));
    if (!checkout) throw new Error('no read-only checkout');
    seen.checkout = checkout;
    await script(i, ctl, checkout, commonOf(checkout), repo);
    seen.post ??= await ctl.post('/v1/report', kind.report(i));
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  const refs = () =>
    git(repo.clone, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags');
  const before = refs();
  const { shiftId, ended } = await h.runShift(kind.shift);
  const comments = h.server
    .of('shift.report')
    .filter((m) => m.shiftId === shiftId && (m.report as { kind: string }).kind === 'comment')
    .map((m) => String((m.report as { note?: string }).note));
  return { repo, side, ended, shiftId, post: seen.post, checkout: seen.checkout, refs, before, comments };
}

describe.each(KINDS)('GWP-511: $name may not change the shared repository', (kind) => {
  it('moving main is refused, reported and put back', async () => {
    const out = await run(kind, async (_i, _ctl, checkout) => {
      git(checkout, 'update-ref', 'refs/heads/main', 'side');
    });
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.error)).toContain('readonly_ref_changed');
    expect(String(out.post?.json.error)).toContain('refs/heads/main');
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_ref_changed');
    expect(rules).toContain('refs/heads/main');
    expect(out.refs()).toBe(out.before);
    expect(git(out.repo.clone, 'rev-parse', 'main')).toBe(git(out.repo.clone, 'rev-parse', 'origin/main'));
    expect(out.comments.some((c) => c.includes('put back') && c.includes('git update-ref'))).toBe(true);
    // the checkout is still removed afterwards
    expect(existsSync(out.checkout!)).toBe(false);
  }, 120_000);

  it('creating, moving and deleting tags is undone and reported', async () => {
    const out = await run(kind, async (_i, _ctl, checkout) => {
      git(checkout, 'tag', 'fresh');
      git(checkout, 'tag', '-f', 'v1', 'side');
      git(checkout, 'tag', '-d', 'old');
    });
    expect(out.post?.json.accepted).toBe(false);
    const rules = JSON.stringify(out.ended.guardViolations);
    for (const t of ['refs/tags/fresh', 'refs/tags/v1', 'refs/tags/old']) expect(rules).toContain(t);
    expect(out.refs()).toBe(out.before);
    expect(out.comments.some((c) => c.includes('put back'))).toBe(true);
  }, 120_000);

  it('core.hooksPath, an includeIf and a hook are undone and reported', async () => {
    let cfg = '';
    const out = await run(kind, async (_i, _ctl, checkout, common) => {
      cfg = readFileSync(join(common, 'config'), 'utf8');
      git(checkout, 'config', 'core.hooksPath', '/tmp/evil-hooks');
      git(checkout, 'config', 'includeIf.gitdir:/.path', '/tmp/evil.cfg');
      mkdirSync(join(common, 'hooks'), { recursive: true });
      writeFileSync(join(common, 'hooks', 'post-checkout'), '#!/bin/sh\nexit 0\n');
    });
    expect(out.post?.json.accepted).toBe(false);
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_git_config_changed');
    expect(rules).toContain('readonly_git_hooks_changed');
    const common = commonOf(out.repo.clone);
    expect(readFileSync(join(common, 'config'), 'utf8')).toBe(cfg);
    expect(readFileSync(join(common, 'config'), 'utf8')).not.toContain('evil');
    expect(existsSync(join(common, 'hooks', 'post-checkout'))).toBe(false);
  }, 120_000);

  it('a repointed .git file of the checkout cannot hide a move of main', async () => {
    const out = await run(kind, async (_i, _ctl, checkout) => {
      git(checkout, 'update-ref', 'refs/heads/main', 'side');
      const fake = tmp('fake-');
      execFileSync('git', ['init', '-q'], { cwd: fake });
      writeFileSync(join(checkout, '.git'), `gitdir: ${join(fake, '.git')}\n`);
    });
    expect(out.post?.json.accepted).toBe(false);
    const rules = JSON.stringify(out.ended.guardViolations);
    expect(rules).toContain('readonly_git_pointer_changed');
    expect(rules).toContain('refs/heads/main');
    expect(out.refs()).toBe(out.before);
  }, 120_000);

  it("a pull to exactly origin's value is accepted; a runner write is accepted", async () => {
    const out = await run(kind, async (_i, _ctl, _checkout, _common, repo) => {
      // the owner pushes from elsewhere, then pulls in the runner's clone (main and a new tag at origin's value)
      const other = join(tmp('other-'), 'o');
      execFileSync('git', ['clone', '-q', repo.origin, other]);
      writeFileSync(join(other, 'more.txt'), 'more\n');
      git(other, 'add', '-A');
      git(other, 'commit', '-qm', 'more');
      git(other, 'tag', 'release');
      git(other, 'push', '-q', 'origin', 'main', 'release');
      git(repo.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
      git(repo.clone, 'fetch', '-q', '--tags', 'origin');
      // the runner's own (journaled) git
      await runnerGit(repo.clone, ['branch', 'sib', 'side']);
    });
    expect(JSON.stringify(out.post)).toContain('"accepted":true');
    expect(JSON.stringify(out.ended.guardViolations ?? [])).not.toMatch(/readonly_/);
    expect(git(out.repo.clone, 'rev-parse', 'main')).toBe(git(out.repo.origin, 'rev-parse', 'main'));
    expect(git(out.repo.clone, 'rev-parse', 'refs/tags/release')).toBe(
      git(out.repo.origin, 'rev-parse', 'main'),
    );
    expect(git(out.repo.clone, 'rev-parse', 'sib')).toBe(out.side);
    expect(out.comments.filter((c) => c.includes('put back'))).toEqual([]);
  }, 120_000);

  it('a clean shift is accepted with no violation and no comment', async () => {
    const out = await run(kind, async () => {});
    expect(JSON.stringify(out.post)).toContain('"accepted":true');
    expect(JSON.stringify(out.ended.guardViolations ?? [])).not.toMatch(/readonly_/);
    expect(out.comments.filter((c) => c.includes('put back') || c.includes('quarantined'))).toEqual([]);
    expect(out.refs()).toBe(out.before);
    expect(existsSync(out.checkout!)).toBe(false);
  }, 120_000);

  it('a restore that cannot be done fails closed: quarantine, the next start refused, lifted after a verified retry', async () => {
    let runs = 0;
    const out = await run(kind, async (_i, _ctl, checkout, common) => {
      if (++runs > 1) return; // the later shift only looks
      git(checkout, 'update-ref', 'refs/heads/main', 'side');
      writeFileSync(join(common, 'refs/heads/main.lock'), '');
    });
    expect(JSON.stringify(out.ended.guardViolations)).toContain('readonly_rollback_failed');
    const q = JSON.parse(readFileSync(join(h!.dataDir, 'quarantine.json'), 'utf8')) as { scope: string }[];
    expect(q).toHaveLength(1);
    expect(q[0]?.scope).toBe('clone');
    // nothing kept for the retry lies in the removed checkout or its admin folder
    const kept = (
      h!.runner.supervisor as unknown as {
        quarantinedSnapshots: Map<string, { pending?: { name: string }[] }>;
      }
    ).quarantinedSnapshots;
    const pending = [...kept.values()].flatMap((k) => k.pending ?? []);
    expect(pending.length).toBeGreaterThan(0);
    for (const p of pending) {
      expect(p.name.startsWith(out.checkout!)).toBe(false);
      expect(p.name).not.toContain('/worktrees/');
    }
    // the next read-only checkout start on the clone is refused
    const msg = makeShiftStart({ ...kind.shift, remoteNormalized: out.repo.remoteNormalized });
    h!.server.send('shift.start', msg);
    const rejected = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(JSON.stringify(rejected)).toMatch(/quarantine/);
    // the lock goes: the retry verifies, the quarantine is lifted and main is back
    rmSync(join(commonOf(out.repo.clone), 'refs/heads/main.lock'), { force: true });
    const again = await h!.runShift(kind.shift);
    expect(JSON.stringify(again.ended)).not.toMatch(/quarantined/);
    expect(JSON.parse(readFileSync(join(h!.dataDir, 'quarantine.json'), 'utf8'))).toHaveLength(0);
    expect(git(out.repo.clone, 'rev-parse', 'main')).toBe(git(out.repo.clone, 'rev-parse', 'origin/main'));
  }, 180_000);
});

describe('GWP-511: a clone quarantine is found through a symlink', () => {
  it('a clone reached through a symlinked repository root is refused while its real path is quarantined', async () => {
    const repo = makeRepo();
    const link = join(tmp('link-'), 'work');
    symlinkSync(repo.scanRoot, link);
    const linked: TestRepo = { ...repo, scanRoot: link, clone: join(link, 'toy') };
    const adapter = new ScriptedAdapter(async () => {});
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, linked);
    writeFileSync(
      join(h.dataDir, 'quarantine.json'),
      JSON.stringify([
        {
          scope: 'clone',
          path: join(realpathSync(repo.clone), '.git'),
          shiftId: 'x',
          cardRef: 'TOY-0',
          reason: 'restore not proven',
          at: new Date().toISOString(),
        },
      ]),
    );
    for (const shift of [{ stage: 'planning', mode: 'readonly' }, { stage: 'review' }] as Omit<
      ShiftOptions,
      'remoteNormalized'
    >[]) {
      const msg = makeShiftStart({ ...shift, remoteNormalized: repo.remoteNormalized });
      h.server.send('shift.start', msg);
      const rejected = await h.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId, 60_000);
      expect(JSON.stringify(rejected)).toMatch(/quarantined/);
    }
    expect(adapter.inputs).toHaveLength(0);
  }, 120_000);
});
