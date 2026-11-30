import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinalizeExecutePayload, HygieneRepoSpec, RepoClonePayload } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { outerEgress } from '../src/box/egress-allow.ts';
import { hygieneRepo } from '../src/devops/hygiene.ts';
import { executeCompletion } from '../src/git/completion.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { RepoCloner } from '../src/repo/clone.ts';
import { realExecutor } from '../src/toolchain/exec.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

/**
 * card 13 (T13-runner, design review R2-1): removing the agent-side loopback/LAN endpoints from the DevOps outer box
 * must not touch the RUNNER's own git. UAT's test project lives at `ssh://uat-git@127.0.0.1/srv/uat-git/test.git`;
 * through the runner's own code (clone, card worktree, hygiene fetch, the finalize merge and push) that remote is still
 * reached, while `outerEgress` gives the box no endpoint for it.
 *
 * The ssh hop is a `GIT_SSH_COMMAND` stub that checks the account and host and runs `git-upload-pack` /
 * `git-receive-pack` on a local bare repository (no sshd, nothing leaves the machine, runs in every CI).
 */
cleanupTmp();

const UAT = 'ssh://uat-git@127.0.0.1/srv/uat-git/test.git';
const BRANCH = 'aom/toy-1-loopback';
const REPO_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

let saved: string | undefined;
let log = '';
let origin: ReturnType<typeof makeRepo>;

beforeAll(() => {
  origin = makeRepo();
  const dir = tmp('aom-ssh-stub-');
  log = join(dir, 'calls.log');
  const stub = join(dir, 'ssh-stub');
  writeFileSync(
    stub,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
host=""
for a; do case "$a" in -*) ;; *) host="$a"; break ;; esac; done
[ "$host" = "uat-git@127.0.0.1" ] || { echo "unexpected host: $host" >&2; exit 1; }
for last; do :; done
case "$last" in
  "git-upload-pack '/srv/uat-git/test.git'") exec git-upload-pack '${origin.origin}' ;;
  "git-receive-pack '/srv/uat-git/test.git'") exec git-receive-pack '${origin.origin}' ;;
esac
echo "unexpected command: $last" >&2
exit 1
`,
  );
  chmodSync(stub, 0o755);
  saved = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = stub;
});

afterAll(() => {
  if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = saved;
});

describe("card 13: the runner's own git still reaches UAT's loopback ssh remote", () => {
  it('clone, card worktree, hygiene fetch and the finalize merge and push all go to ssh://uat-git@127.0.0.1', async () => {
    // 1. repo.clone (RepoCloner): probe and clone over the stubbed ssh
    const root = tmp('aom-loop-root-');
    const cloner = new RepoCloner({
      repoRoots: () => [root],
      exec: realExecutor,
      findExisting: async () => undefined,
      creator: { run: async () => ({ ok: false }) },
    });
    const p: RepoClonePayload = {
      requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
      repoId: REPO_ID,
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b2',
      projectKey: 'TOY',
      projectName: 'Toy',
      name: 'test',
      remoteUrl: UAT,
    };
    const cloned = await cloner.run(p);
    expect(cloned).toMatchObject({ ok: true, state: 'cloned' });
    const clone = cloned.localPath as string;
    expect(sh(clone, 'git', ['remote', 'get-url', 'origin'])).toBe(UAT);
    expect(existsSync(join(clone, 'README.md'))).toBe(true);

    // origin moves on (another person's push): the runner's fetches must see it
    const other = join(tmp(), 'other');
    sh(origin.root, 'git', ['clone', '-q', origin.origin, other]);
    writeFileSync(join(other, 'theirs.txt'), 't\n');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-qm', 'theirs']);
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    const theirs = sh(other, 'git', ['rev-parse', 'HEAD']);

    // 2. the card worktree (ensureWorktree fetches the base from origin first)
    const wt = join(tmp(), 'wt');
    const w = await ensureWorktree({
      repoPath: clone,
      roots: ['/'],
      spec: {
        mode: 'create',
        repoId: REPO_ID,
        remoteUrlNormalized: 'x',
        baseBranch: 'main',
        branchName: BRANCH,
      },
      defaultPath: wt,
    });
    expect(w.added).toBe(true);
    expect(sh(clone, 'git', ['rev-parse', 'origin/main'])).toBe(theirs);

    // 3. the hygiene fetch (DevOps tidy-up, runner code)
    const spec: HygieneRepoSpec = {
      repoId: REPO_ID,
      projectId: p.projectId,
      projectKey: 'TOY',
      projectName: 'Toy',
      name: 'test',
      localPath: clone,
      remoteUrl: UAT,
      workingBranch: 'main',
      branchSource: 'repo',
      branchPrefix: 'aom/',
      finishedBranches: [],
      mainBranch: null,
      finishedCards: [],
    };
    const hy = await hygieneRepo(spec);
    expect(hy.result.problem).toBeNull();

    // 4. the card's work, then the finalize merge and push (executeCompletion)
    writeFileSync(join(wt, 'card.txt'), 'card\n');
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-qm', 'card work']);
    const payload: FinalizeExecutePayload = {
      cardId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
      ref: 'TOY-1',
      title: 'Loopback card',
      projectKey: 'TOY',
      action: 'merge',
      repoId: REPO_ID,
      remoteUrlNormalized: 'x',
      baseBranch: 'main',
      branchName: BRANCH,
      worktreePath: wt,
    };
    const res = await executeCompletion({
      payload,
      repoPath: clone,
      worktreePath: wt,
      worktreesDir: '/',
      integrationDir: join(tmp(), 'integration'),
      pr: {
        create: async () => {
          throw new Error('no pull request for a merge');
        },
      },
    });
    expect(res.ok, res.error).toBe(true);
    // origin's main ends at the merged sha, with the other person's commit and the card's work in it
    const originMain = sh(origin.origin, 'git', ['rev-parse', 'main']);
    expect(originMain).toBe(res.mergeCommit);
    expect(sh(origin.origin, 'git', ['merge-base', '--is-ancestor', theirs, 'main'])).toBe('');
    expect(sh(origin.origin, 'git', ['ls-tree', '--name-only', 'main'])).toContain('card.txt');

    // every hop went through the ssh stub to uat-git@127.0.0.1: fetches and the push
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain("uat-git@127.0.0.1 git-upload-pack '/srv/uat-git/test.git'");
    expect(calls).toContain("uat-git@127.0.0.1 git-receive-pack '/srv/uat-git/test.git'");
  });

  it('while the DevOps outer box gets no endpoint for that remote (agent-side egress only)', () => {
    expect(outerEgress([UAT], [])).toEqual({ hosts: [], endpoints: [], privateEndpoints: [] });
  });
});
