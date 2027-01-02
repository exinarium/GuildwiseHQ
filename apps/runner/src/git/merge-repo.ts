import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isSafeGitRef, normalizeRemoteUrl, type PostAsPlan, postAsFor } from '@aom/shared';
import { devopsWrittenFolderOf } from '../box/grant-record.ts';
import { APP_GIT_MARKER, tripwireMessage } from '../forge/app-repos.ts';
import { APP_TOKEN_ENV } from '../forge/http.ts';
import { repoLimit } from '../forge/repo-limit.ts';
import { type SshEnv, sshGitAuth } from '../forge/ssh.ts';
import { redact } from '../secrets/redact.ts';
import type { FileReader } from './dco.ts';
import { isProtectedBranchRejection, withPushReport } from './gh.ts';
import {
  appPushEntry,
  casUpdateRef,
  cleanEmptyRefs,
  GitError,
  type GitOptions,
  type GitResult,
  git,
  OriginReadError,
  type OriginRefs,
  originRefs,
  originTip,
  revParse,
  setPushScope,
} from './git.ts';
import { AppIdentityError, mintFailureText, repoNameOf } from './identity.ts';
import { sweepIntegrationLeftovers } from './integration.ts';
import { noteOriginTips } from './origin-seen.ts';
import { cloneKey } from './pushable-tips.ts';
import { withRepoLock } from './repo-lock.ts';
import { SAFE_GIT_ENV } from './scratch-clone.ts';
import { addSignOff } from './sign-off.ts';

/**
 * The runner-private merge repository (D1). Card sessions can write the shared clone's object store, and git does not
 * re-hash an object it reads, so an object swapped under origin's id would be read by a merge there and could reach
 * origin. The runner therefore merges and pushes in ONE bare repository per clone under its own data dir
 * (`<dataDir>/merge/<key>.git`, outside every sandbox path). Objects get into it only by `fetch` (upload-pack on the other
 * side, `index-pack` here, so every object id is the hash of its content): from origin, or from the shared clone by
 * sha. Never by copying object files, never through alternates or a shared `GIT_OBJECT_DIRECTORY`. Local refs of the
 * shared clone move only by compare-and-swap, after the result was fetched back.
 */

export const MERGE_REPO_DIR = 'merge';

export class MergeRepoError extends Error {}

let root: string | null = null;
/** Set once at start (the test setup sets one per test file). Unset: every call throws (fail closed). */
export const setMergeRepoRoot = (dir: string | null): void => {
  root = dir;
};

let sshSettings: () => SshEnv | undefined = () => undefined;
/**
 * The runner's ssh settings (read lazily, on every open). The merge repository's `core.sshCommand` comes only from these,
 * never from the shared clone's config: a foreign `core.sshCommand` there is never copied or run.
 */
export const setMergeRepoSsh = (get: () => SshEnv | undefined): void => {
  sshSettings = get;
};

export interface MergeRepo {
  /** The bare repository. */
  path: string;
  /** The shared clone it serves. */
  clone: string;
}

type Auth = { args: string[]; env: Record<string, string> };

const FORBIDDEN_ENV = [
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE',
];

/** git in the private repository: an explicit GIT_DIR (works with safe.bareRepository=explicit), runner hardening. */
export function gitIn(mr: MergeRepo, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return git(mr.path, args, { ...opts, env: { ...opts.env, GIT_DIR: mr.path } });
}

const SHA = /^[0-9a-f]{40,64}$/;

/** Why the repository must be made again (null: fine). Never runs git. */
function tampered(path: string): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'it is not a plain directory';
  try {
    const o = lstatSync(join(path, 'objects'));
    if (o.isSymbolicLink() || !o.isDirectory()) return 'its objects folder is not a plain directory';
  } catch {
    return 'it has no objects folder';
  }
  for (const f of [
    join('objects', 'info', 'alternates'),
    join('objects', 'info', 'http-alternates'),
    'commondir',
    join('info', 'grafts'),
  ])
    if (existsSync(join(path, f))) return `a ${f} appeared in it`;
  return null;
}

const remoteUrlOf = async (clone: string): Promise<string> => {
  const url = (await git(clone, ['remote', 'get-url', 'origin'])).stdout.trim();
  return url.startsWith('.') ? resolve(clone, url) : url;
};

async function openMergeRepo(clone: string): Promise<MergeRepo> {
  if (!root) throw new MergeRepoError('the runner merge repository is not configured');
  for (const v of FORBIDDEN_ENV)
    if (process.env[v]) throw new MergeRepoError(`refusing to use the merge repository: ${v} is set`);
  const ck = await cloneKey(clone);
  if (!ck) throw new MergeRepoError(`${clone} is not a git clone`);
  const key = createHash('sha256').update(ck).digest('hex').slice(0, 24);
  const path = join(root, `${key}.git`);
  const mr: MergeRepo = { path, clone };
  const bad = tampered(path);
  if (bad) rmSync(path, { recursive: true, force: true });
  if (!existsSync(join(path, 'HEAD'))) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const fmt = (await git(clone, ['rev-parse', '--show-object-format'])).stdout.trim();
    const init = await git(root, [
      'init',
      '--bare',
      '-q',
      ...(fmt === 'sha1' || fmt === 'sha256' ? [`--object-format=${fmt}`] : []),
      path,
    ]);
    if (init.exitCode !== 0)
      throw new MergeRepoError(`could not create the merge repository: ${init.stderr.trim()}`);
  }
  setPushScope(path, clone);
  // origin: the clone's own remote (its config is not writable by sessions); no remote, none here
  const url = await remoteUrlOf(clone);
  const have = (await gitIn(mr, ['remote', 'get-url', 'origin'])).stdout.trim();
  if (url && have !== url) {
    if (have) await gitIn(mr, ['remote', 'set-url', 'origin', url]);
    else await gitIn(mr, ['remote', 'add', 'origin', url]);
  }
  // ssh: the runner's own command for this url (key, known_hosts); anything else unset
  const cmd = url ? sshGitAuth(sshSettings(), url)?.env.GIT_SSH_COMMAND : undefined;
  if (cmd) await gitIn(mr, ['config', 'core.sshCommand', cmd]);
  else await gitIn(mr, ['config', '--unset-all', 'core.sshCommand']);
  // ingested tips of earlier runs are no longer needed (so gc can collect them)
  const old = (await gitIn(mr, ['for-each-ref', '--format=%(refname)', 'refs/guildwise/ingest'])).stdout
    .split('\n')
    .filter(Boolean);
  for (const ref of old) await gitIn(mr, ['update-ref', '-d', ref]);
  return mr;
}

/**
 * Runs `fn` with the private repository of `clone`, under the clone's repo lock (a caller that already holds it just
 * runs). The repository is created on first use and made again when something that must not be there appeared.
 */
export function withMergeRepo<T>(clone: string, fn: (mr: MergeRepo) => Promise<T>): Promise<T> {
  return withRepoLock(clone, async () => fn(await openMergeRepo(clone)));
}

/** The clone root of a clone or one of its worktrees (null: not a git directory). */
export async function cloneRootOf(dir: string): Promise<string | null> {
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const out = r.stdout.trim();
  if (r.exitCode !== 0 || !out) return null;
  const abs = isAbsolute(out) ? out : resolve(dir, out);
  return abs.endsWith('/.git') ? abs.slice(0, -'/.git'.length) : abs;
}

export const fetchOrigin = (mr: MergeRepo, branches: string[], auth?: Auth): Promise<GitResult> =>
  gitIn(mr, [...(auth?.args ?? []), 'fetch', '--no-tags', '--', 'origin', ...branches], {
    env: auth?.env ?? {},
  });

export async function hasCommitIn(mr: MergeRepo, sha: string): Promise<boolean> {
  return (await gitIn(mr, ['cat-file', '-e', `${sha}^{commit}`])).exitCode === 0;
}

export async function isAncestorIn(mr: MergeRepo, a: string, b: string): Promise<boolean> {
  return (await gitIn(mr, ['merge-base', '--is-ancestor', a, b])).exitCode === 0;
}

const firstLine = (s: string) => s.trim().split('\n')[0]?.trim() ?? '';

/**
 * Rule B in the private repository, with the cause when there is no sha: `missing` (origin has no such branch), or an
 * `error` naming what failed (origin could not be asked, or its tip could not be fetched; `fetched` is the fetch result).
 */
export async function originTipInOrWhy(
  mr: MergeRepo,
  branch: string,
  auth?: Auth,
  fetched?: GitResult,
): Promise<{ sha: string } | { missing: true } | { error: string }> {
  const r = await gitIn(
    mr,
    [...(auth?.args ?? []), 'ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`],
    {
      env: auth?.env ?? {},
      timeoutMs: 120_000,
    },
  );
  if (r.exitCode === 2) return { missing: true };
  if (r.exitCode !== 0)
    return {
      error: `origin could not be asked for ${branch} from the runner's merge repository: ${firstLine(r.stderr) || firstLine(r.stdout) || 'git failed'}`,
    };
  const line = r.stdout.split('\n').find((l) => l.trim().endsWith(`\trefs/heads/${branch}`));
  const sha = line?.split('\t')[0]?.trim() ?? '';
  if (!SHA.test(sha)) return { error: `origin gave no tip for ${branch}` };
  await noteOriginTips(mr.clone, [[branch, sha]], 'ls-remote');
  if (await hasCommitIn(mr, sha)) return { sha };
  const why = fetched && fetched.exitCode !== 0 ? `: ${firstLine(fetched.stderr) || 'fetch failed'}` : '';
  return {
    error: `origin's ${branch} (${sha.slice(0, 10)}) could not be fetched into the runner's merge repository${why}`,
  };
}

/** Rule B in the private repository: origin's tip from ls-remote, when it is a commit here (fetched). Else null. */
export async function originTipIn(mr: MergeRepo, branch: string, auth?: Auth): Promise<string | null> {
  const t = await originTipInOrWhy(mr, branch, auth);
  return 'sha' in t ? t.sha : null;
}

/**
 * One `ls-remote --symref origin HEAD refs/heads/<branch>` from the private repository: origin's tip of `branch` (null:
 * origin has no such branch) and origin's default branch with its tip (null: origin names none). Read-only; nothing is
 * fetched. Throws `GitError` when origin cannot be asked. Never reads a ref of the shared clone.
 */
export async function originBaseAndHeadIn(
  mr: MergeRepo,
  branch: string,
  auth?: Auth,
): Promise<{ tip: string | null; head: { branch: string; sha: string } | null }> {
  const args = [...(auth?.args ?? []), 'ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`];
  const r = await gitIn(mr, args, { env: auth?.env ?? {}, timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new GitError(args, r);
  const lines = r.stdout.split('\n').map((l) => l.trim());
  const tip =
    lines
      .find((l) => l.endsWith(`\trefs/heads/${branch}`))
      ?.split('\t')[0]
      ?.trim() ?? null;
  if (tip !== null && !SHA.test(tip)) throw new GitError(args, { ...r, stderr: 'ls-remote gave no sha' });
  const name = /^ref:\s+refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout)?.[1];
  const headSha = lines.find((l) => /^[0-9a-f]{40,64}\tHEAD$/.test(l))?.split('\t')[0];
  await noteOriginTips(
    mr.clone,
    [[branch, tip], ...(name && headSha ? ([[name, headSha]] as const) : [])],
    'ls-remote',
  );
  return {
    tip,
    head: name && headSha && isSafeGitRef(name) ? { branch: name, sha: headSha } : null,
  };
}

/**
 * Rule B in the private repository for callers whose messages depend on `originTip`: the same `ls-remote` and the same
 * `GitError` (it throws when origin cannot be asked, null when the branch does not exist). The caller checks the commit.
 */
export async function originTipStrictIn(mr: MergeRepo, branch: string, auth?: Auth): Promise<string | null> {
  const sha = await originTip(mr.path, branch, {
    args: auth?.args ?? [],
    env: { ...(auth?.env ?? {}), GIT_DIR: mr.path },
  });
  await noteOriginTips(mr.clone, [[branch, sha]], 'ls-remote');
  return sha;
}

/**
 * `originRefs` from the private repository: one `ls-remote --symref origin HEAD refs/heads/<b>...`. Throws
 * `OriginReadError` when origin cannot be asked. Never reads a ref of the shared clone.
 */
export async function originRefsIn(
  mr: MergeRepo,
  branches: string[] | 'all',
  auth?: Auth,
): Promise<OriginRefs> {
  const refs = await originRefs(
    mr.path,
    branches,
    { args: auth?.args ?? [], env: auth?.env ?? {} },
    { GIT_DIR: mr.path },
  ).catch((err: unknown) => {
    // the message names the clone, not the private repository's folder
    if (err instanceof OriginReadError) throw new OriginReadError(basename(mr.clone), err.refs, err.reason);
    throw err;
  });
  await noteOriginTips(
    mr.clone,
    [...refs.tips, ...(refs.head ? ([[refs.head.branch, refs.head.sha]] as const) : [])],
    'ls-remote',
  );
  return refs;
}

/**
 * Runs `fn` in a throwaway worktree of the private repository, detached at `sha` (which must be in it). Leftovers of a
 * crash are pruned first (calls run under the clone lock, so nothing live is removed); the worktree is always removed.
 */
export async function withPrivateWorktree<T>(
  mr: MergeRepo,
  sha: string,
  fn: (worktree: string) => Promise<T>,
  opts: {
    /** Where the worktree goes (default: a throwaway folder next to the repository). */
    dir?: string;
    /** Leftovers of an older runner at `dir` (worktree and temporary branch of the shared clone) are removed first. */
    sweep?: { root: string; tempBranch: string };
  } = {},
): Promise<T> {
  const base = mr.path.replace(/\.git$/, '.wt');
  await gitIn(mr, ['worktree', 'prune']);
  let wt: string;
  if (opts.dir) {
    if (opts.sweep)
      await sweepIntegrationLeftovers({
        repoPath: mr.clone,
        dir: opts.dir,
        root: opts.sweep.root,
        tempBranch: opts.sweep.tempBranch,
      });
    rmSync(opts.dir, { recursive: true, force: true });
    mkdirSync(dirname(opts.dir), { recursive: true });
    wt = opts.dir;
  } else {
    rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true, mode: 0o700 });
    wt = join(base, randomBytes(6).toString('hex'));
  }
  // the trees do not change: a git-lfs smudge filter must not download every LFS object into the private repository
  const add = await gitIn(mr, ['worktree', 'add', '--detach', '--quiet', wt, sha], {
    env: { GIT_LFS_SKIP_SMUDGE: '1' },
  });
  if (add.exitCode !== 0)
    throw new MergeRepoError(`could not make a private worktree: ${(add.stderr || add.stdout).trim()}`);
  try {
    return await fn(wt);
  } finally {
    const rm = await gitIn(mr, ['worktree', 'remove', '--force', wt]);
    if (rm.exitCode !== 0) {
      rmSync(wt, { recursive: true, force: true });
      await gitIn(mr, ['worktree', 'prune']);
    }
  }
}

export const revParseIn = async (mr: MergeRepo, ref: string): Promise<string | null> => {
  const r = await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.exitCode === 0 ? r.stdout.trim() : null;
};

const FILE_FETCH = [
  '-c',
  'protocol.file.allow=always',
  '-c',
  'protocol.version=2',
  '-c',
  'uploadpack.allowAnySHA1InWant=true',
];

/**
 * Brings `sha` in from the shared clone through upload-pack (a fetch by sha, so a ref that moves later changes nothing,
 * and `index-pack` hashes everything that arrives). With `recorded` given, a sha that differs is refused BEFORE anything
 * is fetched: the runner merges only tips it made or recorded.
 */
export async function ingest(
  mr: MergeRepo,
  sha: string,
  opts: { recorded?: string | null; what: string; kind?: 'commit' | 'tag' },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const written = devopsWrittenFolderOf(mr.clone);
  if (written)
    return { ok: false, reason: `${mr.clone} is in ${written}, a folder opened for DevOps to write` };
  if (!SHA.test(sha)) return { ok: false, reason: `${opts.what} is not a commit id` };
  if (opts.recorded !== undefined && opts.recorded !== sha)
    return {
      ok: false,
      reason: `${opts.what} is at ${sha.slice(0, 10)}, but this runner last recorded ${opts.recorded?.slice(0, 10) ?? 'nothing'}`,
    };
  // always fetched: a failed fetch can leave a commit whose tree is incomplete, so presence proves nothing (git's own
  // connectivity check skips the transfer when the whole closure is already here)
  const ref = `refs/guildwise/ingest/${sha}`;
  // GWP-480: the source is the main clone; an empty ref file a sandbox left there breaks the fetch
  cleanEmptyRefs(mr.clone);
  const f = await gitIn(
    mr,
    [...FILE_FETCH, 'fetch', '--no-tags', '--no-write-fetch-head', mr.clone, `+${sha}:${ref}`],
    { env: { ...SAFE_GIT_ENV } },
  );
  if (f.exitCode !== 0)
    return {
      ok: false,
      reason: `${opts.what} could not be read: ${(f.stderr || f.stdout).trim().slice(0, 300)}`,
    };
  const peel = opts.kind === 'tag' ? '' : '^{commit}';
  const got = (await gitIn(mr, ['rev-parse', '--verify', '--quiet', `${ref}${peel}`])).stdout.trim();
  if (got !== sha) return { ok: false, reason: `${opts.what} changed while it was read` };
  if (opts.kind === 'tag' && (await gitIn(mr, ['cat-file', '-t', sha])).stdout.trim() !== 'tag')
    return { ok: false, reason: `${opts.what} is not a tag` };
  return { ok: true };
}

export type TreeMerge =
  | { kind: 'clean'; tree: string }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'error'; message: string };

/**
 * A three-way merge of two commits, written as objects (no worktree). `attr.tree=<ours>` reads `.gitattributes` from
 * ours, as the integration worktree (a checkout of ours) did.
 */
export async function mergeTrees(
  mr: MergeRepo,
  ours: string,
  theirs: string,
  opts: { mergeBase?: string } = {},
): Promise<TreeMerge> {
  // `merge.verifySignatures` of the clone: `git merge` refused an unsigned or untrusted tip of the merged-in side
  const verify = await git(mr.clone, ['config', '--bool', '--get', 'merge.verifysignatures']);
  if (verify.stdout.trim() === 'true') {
    const v = await gitIn(mr, ['verify-commit', theirs]);
    if (v.exitCode !== 0)
      return {
        kind: 'error',
        message: `Commit ${theirs} does not have a good GPG signature: ${(v.stderr || v.stdout).trim()}`,
      };
  }
  const r = await gitIn(mr, [
    '-c',
    `attr.tree=${ours}`,
    'merge-tree',
    '--write-tree',
    '--name-only',
    '-z',
    '--no-messages',
    ...(opts.mergeBase ? [`--merge-base=${opts.mergeBase}`] : []),
    ours,
    theirs,
  ]);
  if (r.exitCode === 0) {
    const tree = r.stdout.split('\0')[0]?.trim() ?? '';
    return SHA.test(tree) ? { kind: 'clean', tree } : { kind: 'error', message: 'merge-tree gave no tree' };
  }
  if (r.exitCode === 1) {
    const fields = r.stdout.split('\0');
    const files: string[] = [];
    for (const f of fields.slice(1)) {
      if (f === '') break;
      files.push(f);
    }
    return { kind: 'conflict', files };
  }
  return { kind: 'error', message: (r.stderr || r.stdout).trim() };
}

/** What `git merge -m` makes of a message when it opens no editor (stripspace: trailing blanks, blank runs, edges). */
export function cleanMessage(msg: string): string {
  const lines = msg.split('\n').map((l) => l.replace(/[ \t\r]+$/, ''));
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
  }
  while (out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** The clone's own signing settings (its local config is not writable by sessions), as `-c` options for commit-tree. */
export async function signingArgs(clone: string): Promise<{ conf: string[]; sign: boolean }> {
  const get = async (k: string) =>
    (await git(clone, ['config', '--local', '--get', k])).stdout.trim() || undefined;
  const conf: string[] = [];
  for (const k of [
    'user.signingkey',
    'gpg.format',
    'gpg.program',
    'gpg.openpgp.program',
    'gpg.ssh.program',
  ]) {
    const v = await get(k);
    if (v) conf.push('-c', `${k}=${v}`);
  }
  return { conf, sign: (await get('commit.gpgsign')) === 'true' };
}

/**
 * A commit of `tree` with any parents, made in the private repository with the given commit identity. The messages are
 * used as given (`clean` runs the `git merge -m` clean-up; `commit-tree -m` does not), `signOff` adds the identity's
 * trailer, `authorDate` keeps the author date of a commit this one copies.
 */
export async function commitIn(
  mr: MergeRepo,
  o: {
    tree: string;
    parents: string[];
    messages: string[];
    clean?: boolean;
    signOff?: boolean;
    env: Record<string, string>;
    authorDate?: string;
    /** Never sign (a plain `git commit-tree` does not sign even when `commit.gpgsign` is on). */
    unsigned?: boolean;
  },
): Promise<string> {
  const msgs = o.messages.map((m) => (o.clean ? cleanMessage(m) : m));
  if (o.signOff) {
    const ident = (await gitIn(mr, ['var', 'GIT_COMMITTER_IDENT'], { env: o.env })).stdout.trim();
    const who = /^(.*) <([^>]*)>/.exec(ident);
    if (!who) throw new MergeRepoError('the commit identity could not be read');
    msgs[0] = addSignOff(msgs[0] as string, { name: who[1] as string, email: who[2] as string });
  }
  const sig = o.unsigned ? { conf: [] as string[], sign: false } : await signingArgs(mr.clone);
  const r = await gitIn(
    mr,
    [
      ...sig.conf,
      'commit-tree',
      ...(sig.sign ? ['-S'] : []),
      o.tree,
      ...o.parents.flatMap((p) => ['-p', p]),
      ...msgs.flatMap((m) => ['-m', m]),
    ],
    { env: { ...o.env, ...(o.authorDate ? { GIT_AUTHOR_DATE: o.authorDate } : {}) } },
  );
  const sha = r.stdout.trim();
  if (r.exitCode !== 0 || !SHA.test(sha))
    throw new MergeRepoError(`could not make the commit: ${(r.stderr || r.stdout).trim()}`);
  return sha;
}

/** The merge commit of `tree` with two parents, made with the given commit identity (and a `Signed-off-by` when asked). */
export async function commitMerge(
  mr: MergeRepo,
  o: {
    tree: string;
    parents: [string, string];
    message: string;
    signOff?: boolean;
    env: Record<string, string>;
  },
): Promise<string> {
  const msgs = [cleanMessage(o.message)];
  if (o.signOff) {
    const ident = (await gitIn(mr, ['var', 'GIT_COMMITTER_IDENT'], { env: o.env })).stdout.trim();
    const who = /^(.*) <([^>]*)>/.exec(ident);
    if (!who) throw new MergeRepoError('the commit identity could not be read');
    // one rule (sign-off.ts): the trailer of the commit identity, never twice
    msgs[0] = addSignOff(msgs[0] as string, { name: who[1] as string, email: who[2] as string });
  }
  const sig = await signingArgs(mr.clone);
  const r = await gitIn(
    mr,
    [
      ...sig.conf,
      'commit-tree',
      ...(sig.sign ? ['-S'] : []),
      o.tree,
      '-p',
      o.parents[0],
      '-p',
      o.parents[1],
      ...msgs.flatMap((m) => ['-m', m]),
    ],
    { env: o.env },
  );
  const sha = r.stdout.trim();
  if (r.exitCode !== 0 || !SHA.test(sha))
    throw new MergeRepoError(`could not make the merge commit: ${(r.stderr || r.stdout).trim()}`);
  return sha;
}

export interface PushCredentials {
  /** Auth for the push target URL. Throws AppIdentityError when an app token cannot be minted. */
  auth?: (url: string) => Promise<Auth>;
  /** Drops `rejected` from the token cache so the next `auth` mints a fresh one (app repositories). */
  renew?: (url: string, rejected: string) => Promise<void>;
  /** The payload's plan: only used to say why no app credential was attached. */
  plan?: PostAsPlan | null;
}

export type PushResult = GitResult & { appFailure?: 'mint_failed' | 'not_attached' };

const notAttached = (why: string): string => `the app token was not attached to the push (${why})`;

/** git's words for a credential the host did not take (never a 403 permission or protected-branch refusal). */
export const isCredentialRejection = (s: string): boolean =>
  /Authentication failed|Invalid username or (token|password)|could not read (Username|Password)|returned error: 401|Repository not found/i.test(
    s,
  );

/**
 * `git push origin <sha>:<dst>` from the private repository: the one place an app push gets its credential. It reads the
 * target from the merge repository's own origin, asks for auth for that URL right before the push (the caller holds the
 * repo lock), never pushes an app repository without the app marker, and when the host refuses the credential it renews
 * the token once and pushes once more. At most 2 auth calls and 2 pushes. Never falls back to another identity.
 */
export async function pushFrom(
  mr: MergeRepo,
  sha: string,
  dst: string,
  creds: PushCredentials = {},
): Promise<PushResult> {
  const url = (await gitIn(mr, ['remote', 'get-url', 'origin'])).stdout.trim();
  if (!url)
    return {
      stdout: '',
      stderr: 'the push target (origin of the merge repository) could not be read',
      exitCode: 1,
    };
  // where the team may work on GitHub: refused before any network call
  const limit = repoLimit('push', url);
  if (!limit.ok) return { stdout: '', stderr: limit.message, exitCode: 1 };
  const app = appPushEntry(mr.path, url);
  const normalized = normalizeRemoteUrl(url);
  const getAuth = async (): Promise<Auth> => (creds.auth ? creds.auth(url) : { args: [], env: {} });
  let a: Auth = { args: [], env: {} };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      a = await getAuth();
      // an app repository without the marker: ask once more, then refuse (the tripwire would, too)
      if (app && !a.env[APP_GIT_MARKER] && attempt === 1) a = await getAuth();
    } catch (err) {
      if (!(err instanceof AppIdentityError)) throw err;
      if (attempt === 1) continue;
      throw new AppIdentityError(err.app, mintFailureText(err), err.ctx, err.mint);
    }
    if (app && !a.env[APP_GIT_MARKER]) {
      const why =
        postAsFor(creds.plan, normalized)?.source !== 'app'
          ? `this request's plan does not put ${repoNameOf(normalized)} on the app`
          : `no app credential came back for ${repoNameOf(normalized)}`;
      return {
        stdout: '',
        stderr: `${notAttached(why)}\n${tripwireMessage(normalized, app.label)}`,
        exitCode: 128,
        appFailure: 'not_attached',
      };
    }
    const r: PushResult = await gitIn(mr, [...a.args, 'push', 'origin', '--', `${sha}:${dst}`], {
      env: a.env,
    });
    const token = a.env[APP_TOKEN_ENV];
    if (r.exitCode === 0 && dst.startsWith('refs/heads/'))
      await noteOriginTips(mr.clone, [[dst.slice('refs/heads/'.length), sha]], 'push');
    if (r.exitCode === 0 || !a.env[APP_GIT_MARKER] || !isCredentialRejection(r.stderr)) return r;
    if (attempt === 2) {
      const first = redact(r.stderr.split('\n').find((l) => l.trim()) ?? '').trim();
      return {
        ...r,
        stderr: `the app token was not attached to the push: the host did not accept it twice (${first})`,
        appFailure: 'not_attached',
      };
    }
    if (token && creds.renew) {
      try {
        await creds.renew(url, token);
      } catch (err) {
        if (!(err instanceof AppIdentityError)) throw err;
        throw new AppIdentityError(err.app, mintFailureText(err), err.ctx, err.mint);
      }
    }
  }
  /* c8 ignore next */
  return { stdout: '', stderr: 'the push was not made', exitCode: 1 };
}

/**
 * A fast-forward push of `sha` to `refs/heads/<branch>` of origin from the private repository: no --force and no leading
 * '+'. Shared by the release commit, merge-back and Release prep; never a tag.
 */
export async function pushFastForwardFrom(
  mr: MergeRepo,
  sha: string,
  branch: string,
  a: Auth,
  /** The app the repository posts as: a refusal then names the bypass or permission it needs. */
  app?: { label: string; botName?: string } | null,
): Promise<{ ok: true } | { ok: false; error: string; report?: string }> {
  const push = await pushFrom(mr, sha, `refs/heads/${branch}`, { auth: async () => a });
  if (push.exitCode === 0) return { ok: true };
  const why = (push.stderr || push.stdout).trim();
  const report = withPushReport('', why, app).trim();
  return {
    ok: false,
    error: isProtectedBranchRejection(why)
      ? `${branch} is protected and refused the push: ${why}`
      : `pushing ${branch} failed: ${why}`,
    ...(report ? { report } : {}),
  };
}

/** `git push origin --delete <branch>` from the private repository (with a lease on `lease` when given). */
export async function pushDeleteFrom(
  mr: MergeRepo,
  branch: string,
  auth?: Auth,
  lease?: string,
): Promise<GitResult> {
  const url = (await gitIn(mr, ['remote', 'get-url', 'origin'])).stdout.trim();
  const limit = repoLimit('push', url);
  if (!limit.ok) return { stdout: '', stderr: limit.message, exitCode: 1 };
  return gitIn(
    mr,
    [
      ...(auth?.args ?? []),
      'push',
      ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []),
      'origin',
      '--delete',
      '--',
      branch,
    ],
    { env: auth?.env ?? {} },
  );
}

/** Creates `ref` in the shared clone at `sha` (already fetched back) only when it does not exist: compare-and-swap. */
export async function casCreateRef(
  clone: string,
  ref: string,
  sha: string,
  why: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const zero = '0'.repeat(sha.length);
  const r = await git(clone, ['update-ref', '-m', why, ref, sha, zero]);
  return r.exitCode === 0 ? { ok: true } : { ok: false, reason: r.stderr.trim() || `${ref} already exists` };
}

/**
 * Fetches `sha` from the private repository into the shared clone (objects only, no ref). The pack may be a thin one,
 * a delta against an object the shared clone "has": when a writer swapped such an object the delta cannot be applied,
 * so the fetch is run again without negotiation (no haves: a full pack, nothing deltaed against the shared store).
 */
export async function bringBack(mr: MergeRepo, sha: string): Promise<GitResult> {
  const args = ['fetch', '--no-tags', '--no-write-fetch-head', mr.path, sha];
  const first = await git(mr.clone, [...FILE_FETCH, ...args], { env: { ...SAFE_GIT_ENV } });
  if (first.exitCode === 0) return first;
  return git(mr.clone, [...FILE_FETCH, '-c', 'fetch.negotiationAlgorithm=noop', ...args], {
    env: { ...SAFE_GIT_ENV },
  });
}

/**
 * Moves a local branch of the shared clone to `next` (already fetched back) only when it still is `expectedOld` and
 * `next` is a fast-forward of it: compare-and-swap. A branch checked out in the clone moves with `merge --ff-only`
 * (its files follow) and only when the tree is clean. Never pushes; the caller reports a refusal.
 */
export async function casLocalRef(
  mr: MergeRepo,
  branch: string,
  next: string,
  expectedOld: string,
  why: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const ref = `refs/heads/${branch}`;
  const clone = mr.clone;
  const local = await revParse(clone, ref);
  if (local !== expectedOld) return { ok: false, reason: `${branch} moved since the merge started` };
  if (local === next) return { ok: true };
  if ((await git(clone, ['merge-base', '--is-ancestor', local, next])).exitCode !== 0)
    return { ok: false, reason: `${branch} is not an ancestor of the merge result` };
  const current = (await git(clone, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (current === branch) {
    if ((await git(clone, ['rev-parse', 'HEAD'])).stdout.trim() !== expectedOld)
      return { ok: false, reason: `${branch} moved since the merge started` };
    if ((await git(clone, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim())
      return { ok: false, reason: `${branch} is checked out with uncommitted changes` };
    const m = await git(clone, ['merge', '--ff-only', next]);
    return m.exitCode === 0 ? { ok: true } : { ok: false, reason: m.stderr.trim() || 'fast-forward failed' };
  }
  const r = await casUpdateRef(clone, ref, next, expectedOld, why);
  return r.exitCode === 0 ? { ok: true } : { ok: false, reason: r.stderr.trim() || 'the ref moved' };
}

/** Reads the files of commit `rev` of the private repository (for the sign-off detection: nothing is checked out). */
export const gitReader = (mr: MergeRepo, rev: string): FileReader => ({
  async read(path) {
    const r = await gitIn(mr, ['show', `${rev}:${path}`], { env: {} });
    return r.exitCode === 0 ? r.stdout : null;
  },
  async list(path) {
    const r = await gitIn(mr, ['ls-tree', '--name-only', rev, `${path}/`]);
    return r.exitCode === 0
      ? r.stdout
          .split('\n')
          .filter(Boolean)
          .map((n) => n.slice(n.lastIndexOf('/') + 1))
      : [];
  },
});
