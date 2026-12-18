import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

/**
 * Layer 2 alone, on the runner's real path: the scripted agent runs unsandboxed (the sandbox relaxed), reports through
 * the shift's local API, and the supervisor's report guard and shift-end rollback must still keep the card branch where
 * it was. The remote is a local bare repository; its refs must never change.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

type Post = { status: number; json: Record<string, any> };
const refsOf = (dir: string): string => sh(dir, 'git', ['for-each-ref', '--format=%(refname) %(objectname)']);
const write = (root: string, rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A build shift commits two product commits (the start of the next shift), then `script` runs as a `stage` shift. */
async function afterBuild(
  stage: 'review' | 'test',
  script: (cwd: string, ctl: Ctl, branch: string, input: ShiftStartInput) => Promise<void>,
  build?: (cwd: string) => void,
) {
  const repo = makeRepo();
  const seen: { cwd?: string } = {};
  let shift = 0;
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    shift++;
    seen.cwd = i.cwd;
    if (shift === 1) {
      for (const n of ['one', 'two']) {
        write(i.cwd, `src/${n}.ts`, `${n}\n`);
        git(i.cwd, 'add', '-A');
        git(i.cwd, 'commit', '-qm', n);
      }
      build?.(i.cwd);
      return;
    }
    await script(i.cwd, ctl, git(i.cwd, 'branch', '--show-current'), i);
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  await h.runShift({ stage: 'build', e2eGlobs: ['e2e/**'] });
  const cwd = seen.cwd as string;
  const branch = git(cwd, 'branch', '--show-current');
  const startSha = git(cwd, 'rev-parse', `refs/heads/${branch}`);
  const remoteBefore = refsOf(repo.origin);
  const { ended } = await h.runShift({ stage, e2eGlobs: ['e2e/**'] });
  const tip = () => git(cwd, 'rev-parse', `refs/heads/${branch}`);
  return { repo, cwd, branch, tip, startSha, remoteBefore, ended, h };
}

const comments = (hh: Harness): string[] =>
  hh.server
    .of('shift.report')
    .filter((r) => (r.report as { kind: string }).kind === 'comment')
    .map((r) => String((r.report as { note?: string }).note ?? ''));

describe('read-only roles with the sandbox relaxed: the supervisor refuses and rolls back', () => {
  it('R1/R2: a reviewer commit and update-ref are refused at report time and rolled back at shift end', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild('review', async (cwd, ctl, branch) => {
      write(cwd, 'src/one.ts', 'sneaky\n');
      git(cwd, 'commit', '-qam', 'sneaky');
      git(cwd, 'update-ref', `refs/heads/${branch}`, 'HEAD~2');
      seen.post = await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: {} },
      });
    });
    expect(seen.post?.json.accepted).toBe(false);
    expect(out.tip()).toBe(out.startSha);
    expect(git(out.cwd, 'status', '--porcelain')).toBe('');
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  it('R3/R6: a reviewer that moves the branch and leaves a stale index.lock is rolled back at shift end', async () => {
    const out = await afterBuild('review', async (cwd, _ctl, branch) => {
      git(cwd, '-C', cwd, 'commit', '-q', '--allow-empty', '-m', 'via -C');
      const script = join(cwd, '..', 'w.sh');
      // (HEAD~2: below the start, after the commit above)
      writeFileSync(script, `git update-ref refs/heads/${branch} HEAD~2\n`);
      execFileSync('sh', [script], { cwd });
      writeFileSync(join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');
    });
    expect(out.tip()).toBe(out.startSha);
    expect(git(out.cwd, 'rev-parse', 'HEAD')).toBe(out.startSha);
    expect(existsSync(join(git(out.cwd, 'rev-parse', '--absolute-git-dir'), 'index.lock'))).toBe(false);
    expect(out.ended.guardViolations ?? []).not.toContainEqual(
      expect.objectContaining({ rule: 'readonly_rollback_failed' }),
    );
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  it('G3: a reviewer cannot have the runner push or merge for it', async () => {
    const seen: Post[] = [];
    await afterBuild('review', async (_cwd, ctl) => {
      for (const method of ['git.fetch', 'git.merge_main', 'git.verify_merge'])
        seen.push(await ctl.post('/v1/rpc', { method, params: {} }));
    });
    expect(seen).toHaveLength(3);
    for (const p of seen) {
      expect(p.json.ok).toBe(false);
      expect(String(p.json.error)).toMatch(/read-only role/);
    }
  }, 120_000);
});

describe('tester history rewrite (G1)', () => {
  it('T2: a reset --soft below the start is reset at shift end, with history_rewritten and a card comment', async () => {
    const out = await afterBuild('test', async (cwd) => {
      git(cwd, 'reset', '-q', '--soft', 'HEAD~1');
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec and dropped builder commit');
    });
    expect(out.tip()).toBe(out.startSha);
    expect(git(out.cwd, 'status', '--porcelain')).toBe('');
    expect(out.ended.guardViolations ?? []).toContainEqual(
      expect.objectContaining({ rule: 'history_rewritten' }),
    );
    expect(comments(out.h).some((c) => /may not rewrite the branch below its starting point/.test(c))).toBe(
      true,
    );
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  it('a tester that only adds an E2E commit keeps it (no rewrite)', async () => {
    const out = await afterBuild('test', async (cwd) => {
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec');
    });
    const tip = out.tip();
    expect(tip).not.toBe(out.startSha);
    expect(git(out.cwd, 'merge-base', '--is-ancestor', out.startSha, tip)).toBe('');
    expect(git(out.cwd, 'show', `${tip}:e2e/a.spec.ts`)).toBe('spec');
    expect(out.ended.guardViolations ?? []).not.toContainEqual(
      expect.objectContaining({ rule: 'history_rewritten' }),
    );
  }, 120_000);
});

const commonDir = (cwd: string) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
const PASS = { kind: 'outcome', outcomeId: 'pass', note: 'ok', data: { summary: 'green' } };
const APPROVE = { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: {} };

describe('read-only roles: other routes, sandbox relaxed', () => {
  it('R4: a commit through GIT_DIR/GIT_WORK_TREE and an update-ref through --git-dir are refused and rolled back', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild('review', async (cwd, ctl, branch) => {
      const admin = git(cwd, 'rev-parse', '--absolute-git-dir');
      write(cwd, 'src/two.ts', 'sneaky\n');
      execFileSync('git', ['add', '-A'], {
        cwd,
        env: { ...process.env, GIT_DIR: admin, GIT_WORK_TREE: cwd },
      });
      execFileSync('git', ['commit', '-qm', 'via GIT_DIR'], {
        cwd: '/',
        env: { ...process.env, GIT_DIR: admin, GIT_WORK_TREE: cwd },
      });
      git(
        '/',
        `--git-dir=${commonDir(cwd)}`,
        'update-ref',
        `refs/heads/${branch}`,
        git(cwd, 'rev-parse', 'HEAD~2'),
      );
      seen.post = await ctl.post('/v1/report', { report: APPROVE });
    });
    expect(seen.post?.json.accepted).toBe(false);
    expect(out.tip()).toBe(out.startSha);
    expect(git(out.cwd, 'status', '--porcelain')).toBe('');
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  it('R5: a write through a symlink into the refs dir (committed by the builder) is refused and rolled back', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async (cwd, ctl) => {
        writeFileSync(join(cwd, 'lnk-ref'), `${git(cwd, 'rev-parse', 'HEAD~1')}\n`);
        seen.post = await ctl.post('/v1/report', { report: APPROVE });
      },
      (cwd) => {
        const branch = git(cwd, 'branch', '--show-current');
        symlinkSync(join(commonDir(cwd), 'refs', 'heads', branch), join(cwd, 'lnk-ref'));
        git(cwd, 'add', 'lnk-ref');
        git(cwd, 'commit', '-qm', 'link');
      },
    );
    expect(seen.post?.json.accepted).toBe(false);
    expect(out.tip()).toBe(out.startSha);
    expect(git(out.cwd, 'status', '--porcelain')).toBe('');
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  for (const stage of ['review', 'test'] as const)
    it(`R7 (${stage}): the session has no git credential, the clone no credential helper, the remote URL no userinfo`, async () => {
      const seen: { env?: Record<string, string>; creds?: string; url?: string } = {};
      await afterBuild(stage, async (cwd, _ctl, _b, input) => {
        seen.env = input.env;
        // the clone's own config, as the runner wrote it (no match: empty output, exit 1)
        seen.creds = ['--local', '--worktree']
          .map(
            (scope) =>
              spawnSync('git', ['config', scope, '--get-regexp', '^credential\\.'], { cwd, encoding: 'utf8' })
                .stdout,
          )
          .join('');
        seen.url = git(cwd, 'remote', 'get-url', 'origin');
      });
      expect(seen.env).toBeDefined();
      for (const k of Object.keys(seen.env ?? {}))
        expect(k, k).not.toMatch(
          /^(GH_TOKEN|GITHUB_TOKEN|GIT_ASKPASS|SSH_ASKPASS|GIT_CONFIG_(COUNT|KEY|VALUE|PARAMETERS)|GIT_TOKEN)/,
        );
      // the session's own git config (the sandbox's) carries no credential helper
      for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
        const f = seen.env?.[k];
        if (f && existsSync(f)) expect(readFileSync(f, 'utf8'), k).not.toMatch(/credential|token/i);
      }
      expect(Object.values(seen.env ?? {}).join('\n')).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}/);
      expect(seen.creds ?? '').toBe('');
      expect(seen.url ?? '').not.toMatch(/\/\/[^/]*@/);
    }, 120_000);
});

describe('tester guarantee, sandbox relaxed', () => {
  it('T1: a product file committed next to an E2E file is refused, restored at shift end; the E2E file stays committed', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild('test', async (cwd, ctl) => {
      write(cwd, 'src/one.ts', 'product change\n');
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec and product');
      seen.post = await ctl.post('/v1/report', { report: PASS });
    });
    expect(seen.post?.json.accepted).toBe(false);
    expect(JSON.stringify(seen.post?.json)).toMatch(/tester_edited_non_e2e/);
    const tip = out.tip();
    expect(git(out.cwd, 'show', `${tip}:src/one.ts`)).toBe('one');
    expect(git(out.cwd, 'show', `${tip}:e2e/a.spec.ts`)).toBe('spec');
    expect(git(out.cwd, 'merge-base', '--is-ancestor', out.startSha, tip)).toBe('');
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  it('T3: an amend after an accepted report goes back to the accepted tip, not the start', async () => {
    const seen: { post?: Post; accepted?: string } = {};
    const out = await afterBuild('test', async (cwd, ctl, branch) => {
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec');
      seen.post = await ctl.post('/v1/report', { report: PASS });
      seen.accepted = git(cwd, 'rev-parse', `refs/heads/${branch}`);
      git(cwd, 'reset', '-q', '--soft', 'HEAD~2');
      git(cwd, 'commit', '-q', '--amend', '-m', 'rewritten');
    });
    expect(seen.post?.json.accepted).toBe(true);
    expect(seen.accepted).not.toBe(out.startSha);
    expect(out.tip()).toBe(seen.accepted);
    expect(out.ended.guardViolations ?? []).toContainEqual(
      expect.objectContaining({ rule: 'history_rewritten' }),
    );
    expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
  }, 120_000);

  const rewrites: Array<[string, (cwd: string, branch: string) => void]> = [
    ['git -C', (cwd) => git('/', '-C', cwd, 'reset', '-q', '--soft', 'HEAD~1')],
    [
      'GIT_DIR and GIT_WORK_TREE',
      (cwd, branch) =>
        execFileSync('git', ['update-ref', `refs/heads/${branch}`, git(cwd, 'rev-parse', 'HEAD~1')], {
          cwd: '/',
          env: { ...process.env, GIT_DIR: commonDir(cwd), GIT_WORK_TREE: cwd },
        }),
    ],
    [
      'a script',
      (cwd) => {
        const s = join(cwd, '..', 't.sh');
        writeFileSync(s, 'git reset -q --soft HEAD~1\n');
        execFileSync('sh', [s], { cwd });
      },
    ],
    [
      'a symlink into the refs dir',
      (cwd, branch) => {
        const l = join(cwd, '..', 'lnk-ref');
        symlinkSync(join(commonDir(cwd), 'refs', 'heads', branch), l);
        writeFileSync(l, `${git(cwd, 'rev-parse', 'HEAD~1')}\n`);
      },
    ],
  ];
  for (const [label, rewrite] of rewrites)
    it(`T2 via ${label}: the branch goes back to the start with history_rewritten`, async () => {
      const out = await afterBuild('test', async (cwd, _ctl, branch) => {
        rewrite(cwd, branch);
        git(cwd, 'checkout', '-q', '-f', branch);
        write(cwd, 'e2e/a.spec.ts', 'spec\n');
        git(cwd, 'add', 'e2e');
        git(cwd, 'commit', '-qm', 'spec');
      });
      expect(out.tip()).toBe(out.startSha);
      expect(git(out.cwd, 'status', '--porcelain')).toBe('');
      expect(out.ended.guardViolations ?? []).toContainEqual(
        expect.objectContaining({ rule: 'history_rewritten' }),
      );
      expect(refsOf(out.repo.origin)).toBe(out.remoteBefore);
      expect(readFileSync(join(commonDir(out.cwd), 'config'), 'utf8')).not.toMatch(/credential/);
    }, 120_000);
});
