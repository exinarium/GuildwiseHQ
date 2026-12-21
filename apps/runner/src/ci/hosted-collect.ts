import type { HostedCiEvidence } from '@aom/shared';
import { type ForgeEnv, forgeForUrl } from '../forge/index.ts';
import { git } from '../git/git.ts';
import { collectHostedCiEvidence } from './hosted-evidence.ts';
import { workspacePackages } from './workspace-packages.ts';

/**
 * Collects the GitHub Actions evidence for a commit with the runner's own forge credentials (never in an agent's sandbox).
 * Any other forge, a missing remote or an API problem gives an `unavailable` result, which files cards as before.
 */
export async function collectHostedForShift(
  env: ForgeEnv,
  i: { remoteUrl: string | undefined; commit: string; worktree: string; onlyFiles: string[] },
): Promise<HostedCiEvidence> {
  const none = (detail: string): HostedCiEvidence => ({
    source: 'hosted',
    state: 'unavailable',
    commit: i.commit,
    detail,
    jobs: [],
  });
  if (!i.remoteUrl) return none('the repository has no remote on this workstation');
  const hit = forgeForUrl(env, i.remoteUrl);
  if (!hit || hit.forge.kind !== 'github' || !hit.forge.apiGet)
    return none('GitHub Actions results are read for GitHub repositories only');
  const forge = hit.forge;
  const fullName = hit.repo.fullName;
  return collectHostedCiEvidence({
    api: {
      json: async (path) => JSON.parse(await forge.apiGet!(fullName, path)),
      text: (path) => forge.apiGet!(fullName, path),
      isAncestor: async (base) =>
        (await git(i.worktree, ['merge-base', '--is-ancestor', base, i.commit])).exitCode === 0,
    },
    fullName,
    commit: i.commit,
    packages: workspacePackages(i.worktree),
    onlyFiles: i.onlyFiles,
  });
}
