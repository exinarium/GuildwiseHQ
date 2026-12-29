import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { NO_COMMIT_IDENTITY_MESSAGE, type RepoCreateLocalPayload, type RepoCreateResult } from '@aom/shared';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import { commitEnv, resolveCommitIdentity } from '../git/identity.ts';
import { localOriginsRoot } from '../git/local-origin.ts';
import { cliHint } from '../policy/local-command.ts';

/**
 * `repo.create_local`: the project's code starts in a git repository on this computer, with no git host. A bare
 * repository is made in the runner's private data folder (`<dataDir>/local-origins/`) and cloned into the first
 * repository root like any other repository, so worktrees, merges and finalize see an ordinary `origin`. Nothing here
 * can reach a network (`GIT_ALLOW_PROTOCOL=file`) and no gh is ever started.
 *
 * Idempotent per request: a record file answers a request already done; a retry reuses the bare repository and the
 * clone a partial run left.
 */
export class LocalRepoCreator {
  private readonly inFlight = new Map<string, Promise<RepoCreateResult>>();

  constructor(
    private readonly deps: {
      /** Where records live (the runner's private `outbound` dir). */
      dir: string;
      repoRoots: () => string[];
      /** Reread the repositories after the clone, so the project binds to it at once. */
      afterClone?: () => Promise<void>;
    },
  ) {}

  run(p: RepoCreateLocalPayload): Promise<RepoCreateResult> {
    const running = this.inFlight.get(p.requestId);
    if (running) return running;
    const job = this.create(p)
      .catch(
        (err): RepoCreateResult => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => this.inFlight.delete(p.requestId));
    this.inFlight.set(p.requestId, job);
    return job;
  }

  private file(id: string): string {
    return join(this.deps.dir, `repo-local-${id}.json`);
  }

  private git(cwd: string, args: string[], env: Record<string, string> = {}) {
    return execa('git', hardenedGitArgs(args), {
      cwd,
      reject: false,
      stdin: 'ignore',
      timeout: 120_000,
      env: { ...process.env, ...GIT_HARDEN_ENV, GIT_ALLOW_PROTOCOL: 'file', ...env },
    });
  }

  private async create(p: RepoCreateLocalPayload): Promise<RepoCreateResult> {
    try {
      const done = JSON.parse(readFileSync(this.file(p.requestId), 'utf8')) as RepoCreateResult;
      if (done.ok && done.remoteUrl && existsSync(done.remoteUrl)) return done;
    } catch {
      /* not done yet */
    }
    const originsRoot = localOriginsRoot();
    if (!originsRoot) return { ok: false, error: 'this Guildwise app has no folder for local repositories' };
    const root = this.deps.repoRoots()[0];
    if (!root)
      return {
        ok: false,
        error: `this computer has no repository root: run \`${cliHint('repos add <path>')}\` first`,
      };
    if (!existsSync(root)) return { ok: false, error: `the repository root ${root} does not exist` };
    const realRoot = realpathSync(root);
    const slug = p.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '') || 'project';
    const target = resolve(realRoot, slug);
    const rel = relative(realRoot, target);
    if (!rel || rel.startsWith('..') || rel.includes(sep))
      return { ok: false, error: 'the clone path is outside the repository root' };

    // The bare repository: one folder per request, so a retry finds its own.
    mkdirSync(originsRoot, { recursive: true, mode: 0o700 });
    const bare = join(originsRoot, `${slug}-${p.requestId.slice(0, 6)}.git`);
    const bareReal = () => realpathSync(bare);
    if (!existsSync(bare)) {
      const init = await this.git(originsRoot, ['init', '--bare', '-b', p.branch, bare]);
      if (init.exitCode !== 0)
        return { ok: false, error: `git init failed: ${String(init.stderr || init.stdout).trim()}` };
    }
    const remoteUrl = bareReal();

    if (existsSync(target)) {
      const origin = await this.git(target, ['remote', 'get-url', 'origin']);
      const same = origin.exitCode === 0 && String(origin.stdout).trim() === remoteUrl;
      if (!same)
        return {
          ok: false,
          error: `${target} already exists and is not the clone of this project`,
          code: 'folder_exists',
        };
    } else {
      const clone = await this.git(realRoot, ['clone', remoteUrl, target]);
      if (clone.exitCode !== 0)
        return { ok: false, error: `git clone failed: ${String(clone.stderr || clone.stdout).trim()}` };
    }

    const published = await this.git(target, ['ls-remote', '--heads', 'origin', p.branch]);
    if (p.firstCommit !== false && !String(published.stdout).trim()) {
      const head = await this.git(target, ['symbolic-ref', 'HEAD', `refs/heads/${p.branch}`]);
      if (head.exitCode !== 0)
        return { ok: false, error: `git could not switch to ${p.branch}: ${String(head.stderr).trim()}` };
      const readme = join(target, 'README.md');
      if (!existsSync(readme)) writeFileSync(readme, `# ${p.projectName}\n`);
      await this.git(target, ['add', 'README.md']);
      const who = await resolveCommitIdentity(target, p.commitAs, null);
      if (!who) return { ok: false, error: NO_COMMIT_IDENTITY_MESSAGE };
      const commit = await this.git(
        target,
        [
          '-c',
          `user.name=${who.name}`,
          '-c',
          `user.email=${who.email}`,
          'commit',
          '-m',
          'Initial commit',
          '--allow-empty',
        ],
        commitEnv(who),
      );
      if (commit.exitCode !== 0)
        return { ok: false, error: `git commit failed: ${String(commit.stderr || commit.stdout).trim()}` };
      const push = await this.git(target, ['push', '-u', 'origin', p.branch]);
      if (push.exitCode !== 0)
        return { ok: false, error: `git push failed: ${String(push.stderr || push.stdout).trim()}` };
    }

    const result: RepoCreateResult = { ok: true, remoteUrl, localPath: realpathSync(target) };
    mkdirSync(this.deps.dir, { recursive: true });
    writeFileSync(this.file(p.requestId), `${JSON.stringify(result)}\n`);
    await this.deps.afterClone?.().catch(() => {});
    return result;
  }
}
