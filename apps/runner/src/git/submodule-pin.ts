import { join, posix } from 'node:path';
import {
  isSafeGitRef,
  normalizeRemoteUrl,
  type RepoBumpSubmodulePayload,
  type RepoBumpSubmoduleResult,
} from '@aom/shared';
import { appOfPlan, isProtectedBranchRejection, withPushReport } from './gh.ts';
import { git, hasRemote, revParse } from './git.ts';
import {
  AppIdentityError,
  type AppTokenProbe,
  appIdentityWire,
  boundPostAsFor,
  commitEnv,
  NoCommitIdentityError,
  requireCommitIdentity,
} from './identity.ts';
import { integrationBranchName } from './integration.ts';
import {
  bringBack,
  casLocalRef,
  fetchOrigin,
  originTipIn,
  pushFrom,
  signingArgs,
  withMergeRepo,
  withPrivateWorktree,
} from './merge-repo.ts';
import { withRepoLock } from './repo-lock.ts';
import type { GitAuth } from './worktrees.ts';

export interface BumpSubmoduleInput {
  /** This runner's app token probe: a selected app is checked against this runner's own key store (none: fails closed). */
  appProbe?: AppTokenProbe | null;
  payload: RepoBumpSubmodulePayload;
  /** Local clone of the deploy repository (D). */
  repoPath: string;
  /** Directory for the throwaway integration worktree. */
  integrationDir: string;
  auth?: GitAuth;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const fail = (error: string, more: Partial<RepoBumpSubmoduleResult> = {}): RepoBumpSubmoduleResult => ({
  ok: false,
  error,
  ...more,
});

/** A push that lost the race with another push to the same branch (git's own wording, several versions and hosts). */
const isMovedRejection = (why: string): boolean =>
  /non-fast-forward|fetch first|stale info|tip of your current branch is behind|failed to update ref/i.test(
    why,
  );

/**
 * A relative submodule url (`./x`, `../core.git`) resolved against the superproject's raw origin url, the way git does:
 * each `..` drops one path component of the origin url (`https://h/o/r.git` + `../core.git` -> `https://h/o/core.git`;
 * `git@h:o/r.git` + `../core.git` -> `git@h:o/core.git`).
 */
export function resolveRelativeSubmoduleUrl(originRaw: string, rel: string): string {
  let base = originRaw.trim().replace(/\/+$/, '');
  const scp = !/^[a-z][a-z0-9+.-]*:\/\//i.test(base) && /^[^/\s]+:/.test(base);
  const parts = rel.split('/');
  let i = 0;
  for (; i < parts.length; i++) {
    const p = parts[i];
    if (p === '.') continue;
    if (p !== '..') break;
    const slash = base.lastIndexOf('/');
    const colon = scp ? base.indexOf(':') : -1;
    const cut = Math.max(slash, colon);
    // never cut into the scheme and host of a url (`https://h`)
    const schemeEnd = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(base)?.[0].length ?? 0;
    if (cut < schemeEnd || cut < 0) break;
    // scp-like `host:repo`: keep the colon (`git@h:` + `core.git`)
    base = base.slice(0, cut === colon && slash < colon ? cut + 1 : cut);
  }
  const restPath = parts.slice(i).join('/');
  if (!restPath) return base;
  return scp && base.endsWith(':') ? `${base}${restPath}` : `${base}/${restPath}`;
}

/**
 * The submodules a `.gitmodules` file declares: name, path, the clonable url and its normalized form. A relative url
 * (`../core.git`) is resolved against the url of D's own origin, the way git does. With `at`, the file is read from that
 * commit instead of the working tree.
 */
export async function readSubmodules(
  worktree: string,
  originUrl: string,
  opts: {
    at?: string;
    /** Where the read runs (default: git in `worktree`); the release facts read in the private merge repository. */
    run?: (args: string[]) => Promise<{ stdout: string; exitCode: number }>;
  } = {},
): Promise<Array<{ name: string; path: string; url: string; normalized: string }>> {
  // `at`: read the file of that commit (no checkout) instead of the working tree's.
  const source = opts.at ? ['--blob', `${opts.at}:.gitmodules`] : ['--file', '.gitmodules'];
  const args = ['config', ...source, '--list', '-z'];
  const r = opts.run ? await opts.run(args) : await git(worktree, args);
  if (r.exitCode !== 0) return [];
  const byName = new Map<string, { path?: string; url?: string }>();
  for (const entry of r.stdout.split('\0')) {
    const nl = entry.indexOf('\n');
    const key = nl === -1 ? entry : entry.slice(0, nl);
    const value = nl === -1 ? '' : entry.slice(nl + 1);
    const m = /^submodule\.(.+)\.(path|url)$/i.exec(key);
    if (!m?.[1] || !m[2]) continue;
    const cur = byName.get(m[1]) ?? {};
    cur[m[2].toLowerCase() as 'path' | 'url'] = value.trim();
    byName.set(m[1], cur);
  }
  const out: Array<{ name: string; path: string; url: string; normalized: string }> = [];
  for (const [name, s] of byName) {
    if (!s.path || !s.url) continue;
    const relative = /^\.{1,2}\//.test(s.url);
    const url = relative && originUrl ? resolveRelativeSubmoduleUrl(originUrl, s.url) : s.url;
    const normalized = relative
      ? posix.normalize(`${normalizeRemoteUrl(originUrl)}/${s.url}`)
      : normalizeRemoteUrl(s.url);
    out.push({ name, path: s.path, url, normalized: normalizeRemoteUrl(normalized) });
  }
  return out;
}

/**
 * `repo.bump_submodule` (docs/RUNNER.md): points D's submodule pin of X at X's newest merge commit on D's working branch,
 * and pushes. D is the clone at `repoPath`; X is found by url in D's `.gitmodules` on D's working branch, so there is
 * nothing to set up. The pin is written straight into the index (`git update-index --cacheinfo 160000,<sha>,<path>`) in a
 * throwaway integration worktree, so neither X's objects nor an initialised submodule are needed. The commit carries the
 * project's commit identity and a DCO `Signed-off-by` line. Idempotent (a pin that already names the commit makes no
 * commit); never forces a push (origin moved: once more from the new tip); a protected working branch is reported, never
 * worked around with a pull request. Never throws for expected failures.
 */
export async function bumpSubmodule(input: BumpSubmoduleInput): Promise<RepoBumpSubmoduleResult> {
  const { payload: p, repoPath } = input;
  const branch = p.workingBranch;
  if (!isSafeGitRef(branch)) return fail(`refusing unsafe branch name ${JSON.stringify(branch)}`);
  if (p.commit.length < 40) return fail(`the commit ${p.commit} is not a full commit id`);
  if (!(await hasRemote(repoPath))) return fail('cannot update the pin: the repository has no origin remote');
  try {
    return await withRepoLock(repoPath, async () => {
      let last: RepoBumpSubmoduleResult = fail('could not update the pin');
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await attemptBump(input);
        if (r !== 'moved') return r;
        last = fail(`${branch} on origin kept moving while the pin was pushed: try again later`);
      }
      return last;
    });
  } catch (err) {
    if (err instanceof NoCommitIdentityError) return fail(err.message);
    if (err instanceof AppIdentityError) return fail(appIdentityWire(err));
    return fail(errMsg(err));
  }
}

async function attemptBump(input: BumpSubmoduleInput): Promise<RepoBumpSubmoduleResult | 'moved'> {
  const { payload: p, repoPath } = input;
  const branch = p.workingBranch;
  const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
  const a = input.auth && url ? await input.auth(url, p.forge) : { args: [], env: {} };
  const fetched = await git(repoPath, [...a.args, 'fetch', '--', 'origin', branch], { env: a.env });
  if (fetched.exitCode !== 0)
    return fail(
      `could not fetch ${branch} from origin: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`,
    );
  // D1: the pin commit is made in the runner's private repository from origin's tip (Rule B, a sha) fetched into it:
  // nothing is read from the shared clone's object store
  return withMergeRepo(repoPath, async (mr) => {
    await fetchOrigin(mr, [branch], a);
    const startPoint = await originTipIn(mr, branch, a);
    if (!startPoint) return fail(`the working branch '${branch}' does not exist on origin`);

    const tempBranch = integrationBranchName(`pin-${p.repoId.slice(0, 8)}`);
    const dir = join(input.integrationDir, `pin-${p.repoId.slice(0, 8)}`);
    const expectedOld = await revParse(repoPath, `refs/heads/${branch}`);
    const sig = await signingArgs(repoPath);
    const result = await withPrivateWorktree(
      mr,
      startPoint,
      async (wt): Promise<RepoBumpSubmoduleResult | 'moved'> => {
        const found = (await readSubmodules(wt, url)).find(
          (s) => s.normalized === p.submoduleRemoteUrlNormalized,
        );
        if (!found)
          return fail(
            `${p.remoteUrlNormalized} does not contain ${p.submoduleRemoteUrlNormalized} as a submodule on ${branch}`,
            { notSubmodule: true },
          );
        const entry = (await git(wt, ['ls-tree', 'HEAD', '--', found.path])).stdout.trim();
        const m = /^160000 commit ([0-9a-f]{40,64})\t/.exec(entry);
        if (!m?.[1])
          return fail(`${found.path} is named in .gitmodules but is not a submodule in the ${branch} tree`, {
            path: found.path,
          });
        const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
        if (m[1] === p.commit || m[1].startsWith(p.commit))
          return { ok: true, unchanged: true, commit: head, path: found.path };

        const id = await requireCommitIdentity(
          repoPath,
          p.commitAs,
          boundPostAsFor(p.postAs, p.remoteUrlNormalized, input.appProbe),
        );
        const env = commitEnv(id);
        const set = await git(wt, [
          'update-index',
          '--add',
          '--cacheinfo',
          `160000,${p.commit},${found.path}`,
        ]);
        if (set.exitCode !== 0)
          return fail(`could not set the pin: ${(set.stderr || set.stdout).trim().slice(0, 300)}`, {
            path: found.path,
          });
        const commit = await git(
          wt,
          [
            ...sig.conf,
            ...(sig.sign ? ['-c', 'commit.gpgsign=true'] : []),
            'commit',
            '--no-verify',
            '-m',
            `chore: pin ${found.path} to ${p.commit.slice(0, 10)}`,
            '-m',
            `Points ${found.path} at the merge commit ${p.commit} of ${p.submoduleRemoteUrlNormalized}.`,
            '-m',
            `Signed-off-by: ${id.name} <${id.email}>`,
          ],
          { env },
        );
        if (commit.exitCode !== 0)
          return fail(`could not commit the pin: ${(commit.stderr || commit.stdout).trim().slice(0, 300)}`, {
            path: found.path,
          });
        const newHead = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
        const push = await pushFrom(mr, newHead, `refs/heads/${branch}`, { auth: async () => a });
        if (push.exitCode !== 0) {
          const why = (push.stderr || push.stdout).trim();
          // checked first: a host that declines a push through a hook words the lost race the same way
          if (isMovedRejection(why)) return 'moved';
          if (isProtectedBranchRejection(why))
            return fail(
              withPushReport(
                `${branch} refused the push of the pin: ${why.slice(0, 300)}`,
                why,
                appOfPlan(p.postAs, p.remoteUrlNormalized),
              ),
              {
                protectedBranch: true,
                path: found.path,
              },
            );
          return fail(
            withPushReport(
              `pushing ${branch} failed: ${why.slice(0, 300)}`,
              why,
              appOfPlan(p.postAs, p.remoteUrlNormalized),
            ),
            { path: found.path },
          );
        }
        return { ok: true, commit: newHead, path: found.path };
      },
      { dir, sweep: { root: input.integrationDir, tempBranch } },
    ).catch((err: unknown) =>
      fail(
        errMsg(err).replace(
          /^could not make a private worktree/,
          'could not create the integration worktree',
        ),
      ),
    );
    if (result !== 'moved' && result.ok && result.commit && !result.unchanged && expectedOld) {
      // the local branch follows only by compare-and-swap (best effort), once the commit was fetched back
      if ((await bringBack(mr, result.commit)).exitCode === 0)
        await casLocalRef(mr, branch, result.commit, expectedOld, 'submodule pin');
    }
    return result;
  });
}
