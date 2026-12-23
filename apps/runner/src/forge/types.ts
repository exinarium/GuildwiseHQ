import type {
  ForgeKind,
  GitConnection,
  MergedChange,
  OpenChange,
  PostAsAppIdentity,
  PrRepoVisibility,
  RepoRef,
} from '@aom/shared';
import type { Executor } from '../toolchain/exec.ts';
import type { SshEnv } from './ssh.ts';
import type { StatusTokenStore } from './status-tokens.ts';
import type { TokenStore } from './tokens.ts';

/** Everything an adapter needs from the machine. Tests inject fakes: nothing talks to a real forge from tests. */
export interface ForgeEnv {
  exec: Executor;
  fetch: typeof fetch;
  tokens: TokenStore;
  /** Tokens that post commit statuses (the hard size check). Absent: no status can be posted. */
  statusTokens?: StatusTokenStore;
  ghBin?: string;
  glabBin?: string;
  azBin?: string;
  /** The process environment (`AZURE_*` service principal settings); defaults to `process.env`. */
  processEnv?: Record<string, string | undefined>;
  /** SSH access (key choice, known_hosts). Absent: ssh remotes use the user's own ssh setup. */
  ssh?: SshEnv;
  now?: () => Date;
  /**
   * The app a repository posts as (host and lower-cased `owner/name`), or null for today's credentials. Set only by a
   * payload's actor scope (`app-actor.ts`); absent everywhere else.
   */
  app?: (host: string, fullName: string) => AppActor | null;
}

/** A selected app acting on one repository. */
export interface AppActor {
  app: PostAsAppIdentity;
  /** `owner/name`, lower-cased. */
  repoName: string;
  /** A current token for this repository; `AppIdentityError` on any failure. Never cached by the caller. */
  token(): Promise<string>;
  /** Drops `rejected` (a token GitHub refused) so the next `token()` mints a fresh one. Errors as `token()`. */
  renew?(rejected: string): Promise<void>;
}

export interface CommitStatusInput {
  sha: string;
  state: 'success' | 'failure' | 'pending';
  context: string;
  description: string;
  targetUrl?: string;
}
export type CommitStatusOutcome =
  | { ok: true }
  | {
      ok: false;
      code: 'no_token' | 'forbidden' | 'not_found' | 'invalid_sha' | 'app_identity_failed' | 'error';
      error: string;
    };

/** Where a repository is on its forge. */
export interface RemoteRepo {
  kind: ForgeKind;
  host: string;
  /** `owner/repo`, `group/sub/repo`, `org/project/repo`. */
  fullName: string;
  url: string;
}

/** Credential use for git itself (clone, ls-remote, push). Secrets only ever sit in `env` of the git process. */
export interface GitAuth {
  /** Extra `git -c key=value` pairs that hold no secret. */
  args: string[];
  /** Environment for the git process (may hold a token; never logged, never exported to agents). */
  env: Record<string, string>;
}

export interface BranchRules {
  /** A direct push to the branch is allowed for this user. */
  directPushAllowed: boolean;
  /** Changes must come in through a pull request / merge request. */
  requiresChange: boolean;
}

export interface OpenChangeInput {
  base: string;
  head: string;
  title: string;
  body: string;
}

export interface ForgeRelease {
  url: string;
  draft?: boolean;
}

export interface CreateReleaseInput {
  tag: string;
  title: string;
  notes: string;
  /** Marked as the latest release. */
  latest: boolean;
  prerelease: boolean;
}

export type ChangeState = 'open' | 'merged' | 'closed';

export interface CreateRepoInput {
  /** The full name made by `createNameFor`. */
  fullName: string;
  private: boolean;
  description?: string;
}

/**
 * One git host (docs/design/cloud-workstations-and-forges.md section 2.3), bound to the host of a repository.
 * Optional members are the capabilities the plain-git fallback lacks (`caps`).
 */
export interface Forge {
  /** GitHub only: a read-only API call for one repository, as text (GWP-385: Actions runs and job logs). */
  apiGet?(fullName: string, path: string): Promise<string>;
  readonly kind: ForgeKind;
  readonly host: string;
  readonly caps: {
    listRepos: boolean;
    createRepo: boolean;
    openChange: boolean;
    branchRules: boolean;
    /** Release pages (GitHub, GitLab). Without them the tag is the release. */
    releases: boolean;
  };
  /** Connected or not, from this workstation's login. Never returns a secret. */
  status?(): Promise<GitConnection>;
  gitAuth(url: string): Promise<GitAuth>;
  listRepos?(q: { search?: string }): Promise<RepoRef[]>;
  /** Creates the repository; returns the clone urls. */
  createRepo?(r: CreateRepoInput): Promise<RepoRef>;
  /** The repository's default branch, or null when it cannot be told. */
  defaultBranch(repo: RemoteRepo): Promise<string | null>;
  openChange?(repo: RemoteRepo, c: OpenChangeInput): Promise<{ id: string; url: string }>;
  changeState?(repo: RemoteRepo, id: string): Promise<ChangeState>;
  /** Null when the rules cannot be read (not connected, no permission): callers then assume a direct push may work. */
  branchRules?(repo: RemoteRepo, branch: string): Promise<BranchRules | null>;
  /** The release page of a tag; null when there is none. Never creates anything. */
  findRelease?(repo: RemoteRepo, tag: string): Promise<ForgeRelease | null>;
  /** Creates the release page for an existing, pushed tag. An existing release is returned, never edited. */
  createRelease?(repo: RemoteRepo, r: CreateReleaseInput): Promise<ForgeRelease>;
  /** The commit a merged change landed as on its base branch (squash and rebase merges); null when unknown. */
  changeMergeCommit?(repo: RemoteRepo, id: string): Promise<string | null>;
  /**
   * The open pull requests of the repository, at most `limit` (read-only; PR-only review). `complete` is false when
   * there were more. Absent: the git host is not supported for PR-only review yet.
   */
  listOpenChanges?(repo: RemoteRepo, limit: number): Promise<{ changes: OpenChange[]; complete: boolean }>;
  /**
   * The visibility of the repository as the git host reports it (read-only; PR-only review decides from it whether a
   * fork pull request may be linked to a card). Null when it cannot be read.
   */
  repoVisibility?(repo: RemoteRepo): Promise<PrRepoVisibility | null>;
  /** The most recently merged pull requests, newest first, at most `limit` (read-only; the 20-PR replay). */
  listMergedChanges?(repo: RemoteRepo, limit: number): Promise<MergedChange[]>;
  /** The head of a branch and the pull request it is the merge commit of (read-only); null when it cannot be read. */
  branchHead?(repo: RemoteRepo, branch: string): Promise<{ headSha: string; mergedPr: number | null } | null>;
  /**
   * The head and base commits of an open pull request right now (read-only; reviewer runs). Absent: the git host is
   * not supported for reviews.
   */
  changeHeads?(repo: RemoteRepo, id: string): Promise<{ headSha: string; baseSha: string }>;
  /**
   * The description of a pull request and its first closing issue of the same repository (read-only; reviewer runs).
   * Absent: the host cannot tell, and the reviewer reads both as not available.
   */
  changeIntent?(
    repo: RemoteRepo,
    id: string,
  ): Promise<{ body: string; issue: { title: string; body: string } | null }>;
  /**
   * Sets a commit status with the size check status token (never the CLI login). Absent: not supported on this host.
   */
  setCommitStatus?(repo: RemoteRepo, s: CommitStatusInput): Promise<CommitStatusOutcome>;
}
