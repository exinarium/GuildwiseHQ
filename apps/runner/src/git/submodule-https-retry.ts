import { isSshRemote, parseRemote, remoteUrlForMethod, settingsHostFor } from '@aom/shared';
import type { SshEnv } from '../forge/ssh.ts';
import { git } from './git.ts';
import type { GitAuth } from './worktrees.ts';

/** Hosted forges whose ssh and https urls name the same repository (never plain git or Bitbucket Data Center). */
const HOSTED = new Set(['github', 'gitlab', 'bitbucket-cloud', 'azure-devops']);

/**
 * card 22: the https url a submodule fill retries ONCE after its ssh url failed (`fillSubmodules`' `httpsRetry`), else
 * undefined. A retry is offered only when ALL hold:
 *
 * - the url is ssh (`git@host:path` or `ssh://`);
 * - its host is a hosted forge (GitHub, GitLab, Bitbucket Cloud, Azure DevOps): never plain git, never a `/scm/`
 *   (Bitbucket Data Center) result, never a port form;
 * - this workstation has no ssh setting for the host (an owner who set up ssh for it keeps ssh);
 * - `git ls-remote` of the https url with `auth(<https url>)` succeeds (the login is real, e.g. gh is logged in).
 *
 * Host and path are kept; nothing is written to any config. Wired only where an `auth` is passed (never deploy fills).
 */
export async function httpsRetryFor(
  url: string,
  deps: { ssh?: SshEnv | undefined; auth: GitAuth; timeoutMs?: number },
): Promise<string | undefined> {
  if (!isSshRemote(url)) return undefined;
  const p = parseRemote(url);
  if (!p || !HOSTED.has(p.kind)) return undefined;
  if (/^ssh:\/\/[^/]*:\d+\//i.test(url.trim())) return undefined;
  if (deps.ssh?.settings.get(settingsHostFor(p.host))) return undefined;
  const https = remoteUrlForMethod(url, 'https');
  if (!https || !/^https:\/\//.test(https) || /\/scm\//.test(https)) return undefined;
  const a = await deps.auth(https).catch(() => null);
  // no credential at all (no gh login, no token): nothing to prove, even for a public repository (pre-review 2)
  if (!a || (a.args.length === 0 && Object.keys(a.env).length === 0)) return undefined;
  // outside any repository: no repository config (insteadOf, includes) takes part
  const r = await git('/', [...a.args, 'ls-remote', '--', https], {
    env: { ...a.env, GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: deps.timeoutMs ?? 60_000,
  }).catch(() => null);
  return r?.exitCode === 0 ? https : undefined;
}
