import { isSshRemote, type RepoClonePayload } from '@aom/shared';
import { forgeForUrl } from '../forge/index.ts';
import { privateGhFor } from '../forge/repo-limit.ts';
import { sshGitAuth } from '../forge/ssh.ts';
import type { ForgeEnv, GitAuth } from '../forge/types.ts';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import type { Executor } from '../toolchain/exec.ts';

export interface RemoteAccessDeps {
  exec: Executor;
  ghBin?: string;
  /** The machine seam of the forge adapters. Without it only gh's login is tried. */
  forge?: () => ForgeEnv;
}

/**
 * How this computer reaches a git remote with the user's own access (ssh key, forge sign-in, gh's login) and whether the
 * remote exists. Shared by the real clone (`RepoCloner`) and the read-only repository inspection. The credential never
 * leaves the computer.
 */
export class RemoteAccess {
  constructor(private readonly deps: RemoteAccessDeps) {}

  /** The credential for the repository's host: its forge adapter's (gh login, saved token), else gh's login for https. */
  async authFor(url: string, forge?: RepoClonePayload['forge']): Promise<GitAuth | null> {
    const env = this.deps.forge?.();
    // An ssh remote uses this workstation's key (GIT_SSH_COMMAND), never a token.
    const viaSsh = sshGitAuth(env?.ssh, url);
    if (viaSsh) return viaSsh;
    if (isSshRemote(url)) return null;
    if (env) {
      const hit = forgeForUrl(env, url, forge);
      if (hit && hit.forge.kind !== 'git') {
        const a = await hit.forge.gitAuth(url);
        return a.args.length || Object.keys(a.env).length ? a : null;
      }
    }
    if (!/^https?:\/\//.test(url)) return null;
    const host = new URL(url).host;
    return {
      args: [
        '-c',
        `credential.https://${host}.helper=`,
        '-c',
        `credential.https://${host}.helper=${privateGhFor(host)?.helper ?? `!${this.deps.ghBin ?? 'gh'} auth git-credential`}`,
        // the limit check of the runner's helper needs the repository path
        ...(privateGhFor(host) ? ['-c', `credential.https://${host}.useHttpPath=true`] : []),
      ],
      env: {},
    };
  }

  git(args: string[], cwd?: string, timeoutMs = 600_000, env: Record<string, string> = {}) {
    return this.deps.exec.run('git', hardenedGitArgs(args), {
      ...(cwd ? { cwd } : {}),
      timeoutMs,
      env: { ...GIT_HARDEN_ENV, ...env },
    });
  }

  /** `exists` plus the credential that was needed (null: none). */
  async probe(
    url: string,
    forge?: RepoClonePayload['forge'],
  ): Promise<{ exists: boolean; auth: GitAuth | null; error: string }> {
    if (isSshRemote(url)) {
      // ssh would ask about an unknown host key on a terminal there is none of: always go through the pinned known_hosts.
      const a = await this.authFor(url, forge);
      const r = await this.git([...(a?.args ?? []), 'ls-remote', '--', url], undefined, 60_000, a?.env);
      return r.exitCode === 0
        ? { exists: true, auth: a, error: '' }
        : { exists: false, auth: null, error: (r.stderr || r.stdout).trim().slice(0, 400) };
    }
    const plain = await this.git(['ls-remote', '--', url], undefined, 60_000);
    if (plain.exitCode === 0) return { exists: true, auth: null, error: '' };
    const auth = await this.authFor(url, forge);
    if (auth) {
      const viaAuth = await this.git([...auth.args, 'ls-remote', '--', url], undefined, 60_000, auth.env);
      if (viaAuth.exitCode === 0) return { exists: true, auth, error: '' };
    }
    return { exists: false, auth: null, error: (plain.stderr || plain.stdout).trim().slice(0, 400) };
  }
}
