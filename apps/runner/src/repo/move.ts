import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  normalizeRemoteUrl,
  type RepoMoveToHostPayload,
  type RepoMoveToHostResult,
  repoNameError,
} from '@aom/shared';
import { execa } from 'execa';
import { ghAuthArgs, ghAuthConfig } from '../forge/git-auth.ts';
import {
  noteCreated,
  privateGhFor,
  repoLimit,
  resolveCreateName,
  underDefaultOwner,
} from '../forge/repo-limit.ts';
import { BranchLedger } from '../git/branch-ledger.ts';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import { isRunnerLocalOrigin } from '../git/local-origin.ts';
import { tipStore } from '../git/pushable-tips.ts';
import { withRepoLock } from '../git/repo-lock.ts';
import { ghRepoId } from './gh-repo-id.ts';
import { ownerMayReuse } from './gh-reuse.ts';

type MoveStep = NonNullable<RepoMoveToHostResult['step']>;
/** `limit`: refused by the repository limit, reported as it is (not as a copy failure). */
type MoveFailure = { ok: false; step: MoveStep; error: string; limit?: true };

/** A failure once the repository is on GitHub: it says so, with the real reason. */
function notMoved(fullName: string, step: MoveStep, why: string): RepoMoveToHostResult {
  return {
    ok: false,
    step,
    code: 'created_not_copied',
    error:
      `${fullName} was created on GitHub but the code could not be moved to it: ${why}. Try again.`.slice(
        0,
        500,
      ),
  };
}

/**
 * `repo.move_to_host`: the project's code, kept on this computer, goes to GitHub with its whole history. In order:
 * create (or reuse an empty own) GitHub repository, push every branch and tag plus the card branches that never reached
 * the local origin (never forced), check the host has exactly those refs, and only then point `origin` of the clone at
 * the host (every card worktree shares that config). Any failure before the switch leaves `origin` on the local
 * repository, with nothing lost. The local bare repository stays as a backup.
 *
 * Idempotent per move id (a record answers a move already done).
 */
export class RepoMover {
  private readonly inFlight = new Map<string, Promise<RepoMoveToHostResult>>();

  constructor(
    private readonly deps: {
      dir: string;
      /** The clone of this normalized origin on this computer. */
      findRepo: (normalized: string) => Promise<{ localPath: string } | undefined>;
      /** Where the branch ledger lives (the runner's data folder). */
      dataDir: string;
      ghBin?: string;
      afterMove?: () => Promise<void>;
    },
  ) {}

  run(p: RepoMoveToHostPayload): Promise<RepoMoveToHostResult> {
    const running = this.inFlight.get(p.moveId);
    if (running) return running;
    const job = this.move(p)
      .catch((err): RepoMoveToHostResult => ({ ok: false, error: this.say(err) }))
      .finally(() => this.inFlight.delete(p.moveId));
    this.inFlight.set(p.moveId, job);
    return job;
  }

  private say(e: unknown): string {
    return (e instanceof Error ? e.message : String(e)).slice(0, 500);
  }

  private targetFile(normalized: string): string {
    return join(
      this.deps.dir,
      `move-target-${createHash('sha1').update(normalized).digest('hex').slice(0, 16)}.json`,
    );
  }

  /** The repository this project's move has used (made now, or an empty one), so a retry reuses it. */
  private rememberTarget(normalized: string, fullName: string): void {
    try {
      mkdirSync(this.deps.dir, { recursive: true });
      writeFileSync(this.targetFile(normalized), `${JSON.stringify({ fullName: fullName.toLowerCase() })}\n`);
    } catch {
      /* the retry then needs an empty repository again */
    }
  }

  private ourTarget(normalized: string): string | undefined {
    try {
      return (JSON.parse(readFileSync(this.targetFile(normalized), 'utf8')) as { fullName?: string })
        .fullName;
    } catch {
      return undefined;
    }
  }

  private file(id: string): string {
    return join(this.deps.dir, `move-${id}.json`);
  }

  private git(cwd: string, args: string[], env: Record<string, string> = {}) {
    return execa('git', hardenedGitArgs(args), {
      cwd,
      reject: false,
      stdin: 'ignore',
      timeout: 600_000,
      env: { ...process.env, ...GIT_HARDEN_ENV, ...env },
    });
  }

  private async gh(args: string[]) {
    const own = privateGhFor('github.com');
    const r = await execa(own?.bin ?? this.deps.ghBin ?? 'gh', args, {
      reject: false,
      stdin: 'ignore',
      timeout: 120_000,
      ...(own
        ? { env: own.env, extendEnv: false }
        : { env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }),
    });
    if (r.failed && (r as { code?: string }).code === 'ENOENT')
      throw new Error('gh is not installed on this computer');
    return r;
  }

  /** The reason a git command failed, in the host's own words (first useful line, no credentials). */
  private reason(r: { stderr?: unknown; stdout?: unknown }): string {
    const text = String(r.stderr || r.stdout || '')
      .replace(/\/\/[^/@\s]*@/g, '//***@')
      .trim();
    const line = text.split('\n').find((l) => /rejected|denied|error|fatal|remote:/i.test(l)) ?? text;
    return line.slice(0, 500);
  }

  private async refs(cwd: string, args: string[]): Promise<Map<string, string>> {
    const r = await this.git(cwd, args);
    const out = new Map<string, string>();
    for (const line of String(r.stdout).split('\n')) {
      const m = /^([0-9a-f]{40,64})\s+(\S+)$/.exec(line.trim());
      if (m?.[1] && m[2]) out.set(m[2], m[1]);
    }
    return out;
  }

  private async move(p: RepoMoveToHostPayload): Promise<RepoMoveToHostResult> {
    try {
      const done = JSON.parse(readFileSync(this.file(p.moveId), 'utf8')) as RepoMoveToHostResult;
      if (done.ok) return done;
    } catch {
      /* not done yet */
    }
    const repo = await this.deps.findRepo(p.remoteUrlNormalized);
    if (!repo) return { ok: false, error: 'the clone of this project was not found on this computer' };
    return withRepoLock(repo.localPath, () => this.moveLocked(p, repo.localPath));
  }

  private async moveLocked(p: RepoMoveToHostPayload, clone: string): Promise<RepoMoveToHostResult> {
    const originR = await this.git(clone, ['remote', 'get-url', 'origin']);
    const bare = String(originR.stdout).trim();
    if (originR.exitCode !== 0 || !isRunnerLocalOrigin(bare))
      return { ok: false, error: 'this project is not kept on this computer', step: 'create' };

    // 1. GitHub signed in on this computer (the runner's own sign-in when it has one)
    const who = await this.gh(['api', 'user', '--jq', '.login']);
    if (who.exitCode !== 0)
      return {
        ok: false,
        step: 'create',
        error: `GitHub is not connected on this computer: ${this.reason(who)}`,
      };
    const login = String(who.stdout).trim();

    // 2. an empty repository of the user's own (created now, or left by an earlier try)
    const named = resolveCreateName(p.name);
    if (!named.ok) return { ok: false, step: 'create', error: named.message };
    const fullName = named.name;
    const bad = repoNameError(fullName);
    if (bad) return { ok: false, step: 'create', error: bad };
    const limit = repoLimit('create', { host: 'github.com', fullName });
    if (!limit.ok) return { ok: false, step: 'create', error: limit.message };
    const view = await this.gh(['repo', 'view', fullName, '--json', 'url,sshUrl,isEmpty,owner']);
    let url: string;
    let sshUrl: string | undefined;
    let noted = false;
    let recordName = fullName;
    if (view.exitCode === 0) {
      const v = JSON.parse(String(view.stdout)) as {
        url: string;
        sshUrl?: string;
        isEmpty?: boolean;
        owner?: { login?: string };
      };
      // empty, or left by an earlier try of this same move (pushes are never forced, so a diverged ref still fails)
      // of the signed-in account, or of the owner this request named when GitHub says the account may push there
      const ours = await ownerMayReuse((a) => this.gh(a), { fullName, owner: v.owner?.login, login });
      if (!(ours && (v.isEmpty || this.ourTarget(p.remoteUrlNormalized) === fullName.toLowerCase())))
        return {
          ok: false,
          step: 'create',
          error: `${fullName} already exists on GitHub and is not an empty repository of ${login}, so it was not touched`,
        };
      url = v.url;
      sshUrl = v.sshUrl;
      this.rememberTarget(p.remoteUrlNormalized, fullName);
      // an empty repository of this account under the default owner is what this move would have made (an earlier try
      // created it and stopped): the limit "only repositories Guildwise creates" knows it from now on, before the push
      if (v.isEmpty && underDefaultOwner(fullName)) {
        const failed = this.note(fullName, { fullName });
        if (failed) return failed;
        noted = true;
      }
    } else if (!/could not resolve|not found|404/i.test(String(view.stderr))) {
      return { ok: false, step: 'create', error: `could not check ${fullName}: ${this.reason(view)}` };
    } else {
      const made = await this.gh([
        'repo',
        'create',
        fullName,
        p.visibility === 'public' ? '--public' : '--private',
      ]);
      if (made.exitCode !== 0)
        return {
          ok: false,
          step: 'create',
          error: `GitHub refused to create ${fullName}: ${this.reason(made)}`,
        };
      // limit "only repositories Guildwise creates" recognises it from now on (first, before anything that can fail)
      const failed = this.note(fullName, { fullName });
      if (failed) return failed;
      noted = true;
      this.rememberTarget(p.remoteUrlNormalized, fullName);
      const again = await this.gh(['repo', 'view', fullName, '--json', 'url,sshUrl,nameWithOwner']);
      if (again.exitCode !== 0)
        return notMoved(fullName, 'create', `its address could not be read: ${this.reason(again)}`);
      try {
        const m = JSON.parse(String(again.stdout)) as {
          url: string;
          sshUrl?: string;
          nameWithOwner?: string;
        };
        url = m.url;
        sshUrl = m.sshUrl;
        if (m.nameWithOwner) recordName = m.nameWithOwner;
      } catch {
        return notMoved(fullName, 'create', 'its address could not be read');
      }
    }
    if (noted) {
      // the numeric id makes the record rename-proof; it is optional (the entry with the name is already there)
      const id = await ghRepoId((a) => this.gh(a), recordName);
      if (id !== undefined) this.note(fullName, { fullName: recordName, id });
    }
    // from here the repository is on GitHub: every failure says so, with the real reason
    const moved = await this.pushAndSwitch(p, clone, bare, url, sshUrl).catch(
      (err): MoveFailure => ({ ok: false, step: 'push', error: this.say(err) }),
    );
    if (!moved.ok)
      return moved.limit
        ? { ok: false, step: moved.step, error: moved.error }
        : notMoved(fullName, moved.step, moved.error);
    const { remoteUrl, want } = moved;

    // 6. the runner's own records follow the origin
    const from = normalizeRemoteUrl(bare);
    const to = normalizeRemoteUrl(remoteUrl);
    BranchLedger.forRoot(this.deps.dataDir).rekey(from, to);
    try {
      tipStore()?.rekey(from, to);
    } catch {
      /* a damaged store fails closed elsewhere */
    }
    await this.deps.afterMove?.().catch(() => {});

    const result: RepoMoveToHostResult = {
      ok: true,
      remoteUrl,
      pushed: {
        branches: [...want.keys()].filter((r) => r.startsWith('refs/heads/')).map((r) => r.slice(11)),
        tags: [...want.keys()].filter((r) => r.startsWith('refs/tags/')).length,
      },
    };
    mkdirSync(this.deps.dir, { recursive: true });
    writeFileSync(this.file(p.moveId), `${JSON.stringify(result)}\n`);
    return result;
  }

  /** Push every branch and tag, check the host has them, then point origin at it (undone on a failure). */
  private async pushAndSwitch(
    p: RepoMoveToHostPayload,
    clone: string,
    bare: string,
    url: string,
    sshUrl: string | undefined,
  ): Promise<MoveFailure | { ok: true; remoteUrl: string; want: Map<string, string> }> {
    const host = new URL(url).host;
    const proto = String((await this.gh(['config', 'get', 'git_protocol', '-h', host])).stdout).trim();
    const useSsh = proto === 'ssh' && !!sshUrl;
    const remoteUrl = useSsh ? (sshUrl as string) : url.endsWith('.git') ? url : `${url}.git`;
    const auth = useSsh ? [] : ghAuthArgs(host, this.deps.ghBin);

    // 3. push everything, never forced
    const pushLimit = repoLimit('push', remoteUrl);
    if (!pushLimit.ok) return { ok: false, step: 'push', error: pushLimit.message, limit: true };
    const bareHeads = await this.refs(bare, [
      'for-each-ref',
      '--format=%(objectname) %(refname)',
      'refs/heads',
      'refs/tags',
    ]);
    const push = await this.git(bare, [
      ...auth,
      'push',
      '--no-verify',
      remoteUrl,
      'refs/heads/*:refs/heads/*',
      'refs/tags/*:refs/tags/*',
    ]);
    if (push.exitCode !== 0) return { ok: false, step: 'push', error: this.reason(push) };
    // the card branches that only exist in the clone
    const cloneHeads = await this.refs(clone, [
      'for-each-ref',
      '--format=%(objectname) %(refname)',
      'refs/heads',
    ]);
    const extra: string[] = [];
    for (const [ref, sha] of cloneHeads) {
      if (!p.branchPrefix || !ref.startsWith(`refs/heads/${p.branchPrefix}`) || bareHeads.get(ref) === sha)
        continue;
      const r = await this.git(clone, [...auth, 'push', '--no-verify', remoteUrl, `${ref}:${ref}`]);
      if (r.exitCode !== 0) return { ok: false, step: 'push', error: this.reason(r) };
      extra.push(ref);
    }

    // 4. the host has exactly what we pushed
    const remote = await this.refs(bare, [...auth, 'ls-remote', remoteUrl]);
    const want = new Map<string, string>(bareHeads);
    for (const ref of extra) want.set(ref, cloneHeads.get(ref) as string);
    for (const [ref, sha] of want) {
      if (remote.get(ref) !== sha)
        return {
          ok: false,
          step: 'verify',
          error: `${ref.replace(/^refs\/(heads|tags)\//, '')} is not on GitHub as expected`,
        };
    }

    // 5. switch origin (every card worktree shares this config); undo on any failure
    const set = await this.git(clone, ['remote', 'set-url', 'origin', remoteUrl]);
    if (set.exitCode !== 0) return { ok: false, step: 'switch', error: this.reason(set) };
    if (!useSsh)
      for (const [key, value] of ghAuthConfig(host, this.deps.ghBin))
        await this.git(clone, ['config', key, value]);
    const fetch = await this.git(clone, [...auth, 'fetch', 'origin']);
    if (fetch.exitCode !== 0) {
      await this.git(clone, ['remote', 'set-url', 'origin', bare]);
      await this.git(clone, ['config', '--unset-all', `credential.https://${host}.helper`]);
      await this.git(clone, ['config', '--unset-all', `credential.https://${host}.useHttpPath`]);
      return { ok: false, step: 'switch', error: this.reason(fetch) };
    }

    return { ok: true, remoteUrl, want };
  }

  /** Records a repository on GitHub as made by Guildwise; a failure ends the move (the repository exists either way). */
  private note(fullName: string, repo: { fullName: string; id?: number }): RepoMoveToHostResult | null {
    try {
      noteCreated('github.com', repo);
      return null;
    } catch (err) {
      return notMoved(fullName, 'create', `it could not be recorded as made by Guildwise: ${this.say(err)}`);
    }
  }
}
