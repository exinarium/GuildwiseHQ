import { parseRemote } from '@aom/shared';
import { isRunnerLocalOrigin } from '../git/local-origin.ts';
import {
  type AccessRead,
  type AccessStore,
  type GuardGitHubLimit,
  type HostAccess,
  type LimitMode,
  normHost,
  type RepoId,
  recordCreated,
  sameRepo,
} from './github-access.ts';
import { type PrivateGhPaths, privateCredentialHelper, privateGhEnv } from './private-gh.ts';

export type { LimitMode } from './github-access.ts';

/**
 * The one decision on where the team may work on GitHub. Pure: the record plus the target, no network. Fails closed:
 * when the record cannot be read or the repository cannot be named, the answer is no.
 */

export type RepoOp = 'create' | 'clone' | 'fetch' | 'push' | 'api';

export type LimitCode = 'outside_limit' | 'not_connected' | 'unreadable' | 'unknown_repo';

export type LimitVerdict = { ok: true; legacy?: boolean } | { ok: false; code: LimitCode; message: string };

/** A remote url (https, ssh or scp form), or `owner/name` with its host. */
export type RepoTarget = string | { host: string; fullName: string };

export class RepoLimitError extends Error {
  constructor(
    message: string,
    readonly code: LimitCode,
  ) {
    super(message);
    this.name = 'RepoLimitError';
  }
}

export const CHANGE_LIMIT_WHERE = 'Settings > Code hosting > Guildwise keeps to';

/** The screen words for each limit (fr-17). */
export const LIMIT_LABELS: Record<LimitMode, string> = {
  created: 'Only repositories Guildwise creates',
  chosen: 'Repositories I choose',
  all: 'All my repositories',
};

export function outsideLimitMessage(fullName: string, mode: LimitMode): string {
  return `${fullName} is outside where the team may work on GitHub: ${LIMIT_LABELS[mode]}. Change it in ${CHANGE_LIMIT_WHERE}.`;
}

export function notConnectedMessage(computer: string): string {
  return `GitHub is not connected on ${computer}. Connect it in Settings > Code hosting.`;
}

/** Resolves a target to host and owner/name; null when it is not a two-part GitHub repository. */
export function resolveTarget(target: RepoTarget): { host: string; fullName: string } | null {
  if (typeof target !== 'string') {
    const parts = target.fullName
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean);
    if (parts.length !== 2) return null;
    return { host: normHost(target.host), fullName: parts.join('/') };
  }
  const p = parseRemote(target);
  if (!p || p.namespace.length !== 1) return null;
  return { host: p.host, fullName: `${p.namespace[0]}/${p.name.replace(/\.git$/i, '')}` };
}

/** The host of a target, for the legacy check, when it can be read at all. */
function targetHost(target: RepoTarget): string | null {
  if (typeof target !== 'string') return normHost(target.host);
  const p = parseRemote(target);
  return p ? p.host : null;
}

export interface CheckOptions {
  /** The computer's name, for the not-connected message. */
  computer?: string;
  /** The host to assume when the target has none that parses (fail closed for github.com). */
  defaultHost?: string;
}

/** True when a host entry allows the repository (created always; then the mode). */
function allowedBy(h: HostAccess, fullName: string): boolean {
  if (h.created.some((r) => sameRepo(r.fullName, fullName))) return true;
  if (h.limit.mode === 'all') return true;
  if (h.limit.mode === 'chosen') return h.limit.repos.some((r) => sameRepo(r.fullName, fullName));
  return false;
}

export function checkGitHubRepo(
  read: AccessRead,
  op: RepoOp,
  target: RepoTarget,
  o: CheckOptions = {},
): LimitVerdict {
  if (read.kind === 'none') return { ok: true, legacy: true };
  const host = targetHost(target) ?? (o.defaultHost ? normHost(o.defaultHost) : null);
  if (read.kind === 'ok' && host && !read.access.hosts[host]) return { ok: true, legacy: true };
  if (read.kind === 'unreadable')
    return {
      ok: false,
      code: 'unreadable',
      message: `The GitHub limit on this computer could not be read, so nothing is done on GitHub. Set it again in ${CHANGE_LIMIT_WHERE}.`,
    };
  const resolved = resolveTarget(target);
  const entry = host ? read.access.hosts[host] : undefined;
  if (!resolved || !entry)
    return {
      ok: false,
      code: 'unknown_repo',
      message: `The repository ${typeof target === 'string' ? target : target.fullName} could not be named, so it is refused (Guildwise keeps to a limit on GitHub; see ${CHANGE_LIMIT_WHERE}).`,
    };
  if (!entry.connected)
    return { ok: false, code: 'not_connected', message: notConnectedMessage(o.computer ?? 'this computer') };
  if (op === 'create') {
    const owner = resolved.fullName.split('/')[0] as string;
    const ownerOk =
      entry.limit.mode === 'all'
        ? (entry.owners ?? []).some((x) => x.toLowerCase() === owner.toLowerCase()) ||
          entry.defaultOwner?.toLowerCase() === owner.toLowerCase()
        : entry.defaultOwner?.toLowerCase() === owner.toLowerCase();
    if (!ownerOk)
      return {
        ok: false,
        code: 'outside_limit',
        message: `${resolved.fullName} cannot be created: ${owner} is outside where the team may work on GitHub: ${LIMIT_LABELS[entry.limit.mode]}. Change it in ${CHANGE_LIMIT_WHERE}.`,
      };
    return { ok: true };
  }
  if (allowedBy(entry, resolved.fullName)) return { ok: true };
  return {
    ok: false,
    code: 'outside_limit',
    message: outsideLimitMessage(resolved.fullName, entry.limit.mode),
  };
}

/** Throws {@link RepoLimitError} when refused. */
export function assertGitHubRepo(
  read: AccessRead,
  op: RepoOp,
  target: RepoTarget,
  o: CheckOptions = {},
): void {
  const v = checkGitHubRepo(read, op, target, o);
  if (!v.ok) throw new RepoLimitError(v.message, v.code);
}

/** The repo-limit check bound to a store (what the clone, create and push code receive). */
export type RepoLimitCheck = (op: RepoOp, target: RepoTarget) => LimitVerdict;

/**
 * The runner's record, bound once at start (`bindRepoLimit`). Unbound (tests of other code, tools that do not start a
 * runner) means no record: legacy mode.
 */
let bound: { store: AccessStore; computer?: string; gh?: PrivateGhPaths; runner?: string[] } | null = null;

/** Binds the runner's record, its name and its private gh (at start). `null` unbinds (tests). */
export function bindRepoLimit(
  store: AccessStore | null,
  computer?: string,
  gh?: PrivateGhPaths,
  /** The runner's own command: clones then get `guildwise-runner git-credential`, which checks the limit first. */
  runner?: string[],
): void {
  bound = store
    ? { store, ...(computer ? { computer } : {}), ...(gh ? { gh } : {}), ...(runner ? { runner } : {}) }
    : null;
}

/** The bound record (none when unbound). */
export function boundAccess(): AccessRead {
  return bound ? bound.store.read() : { kind: 'none' };
}

/**
 * The limit section of a session's DevOps guard configuration (the hook runs in its own process, where nothing is
 * bound). Undefined in legacy mode (no record): the guard then has no rule, as before. An unreadable record still gives
 * a section (snapshot null), so the hook refuses.
 */
export function guardGitHubLimit(): GuardGitHubLimit | undefined {
  if (!bound) return undefined;
  const r = bound.store.read();
  if (r.kind === 'none') return undefined;
  return {
    ...(bound.store.file ? { file: bound.store.file } : {}),
    snapshot: r.kind === 'ok' ? r.access : null,
    ...(bound.computer ? { computer: bound.computer } : {}),
  };
}

/** The "Commit as" kept for a connected host (from the GitHub profile or set by the user); null when none. */
export function boundCommitAs(
  host = 'github.com',
  read: AccessRead = boundAccess(),
): { name: string; email: string } | null {
  if (read.kind !== 'ok') return null;
  const h = read.access.hosts[normHost(host)];
  if (!h?.connected || !h.commitAs) return null;
  return { name: h.commitAs.name, email: h.commitAs.email };
}

/** Records a repository Guildwise created (no-op in legacy mode). */
export function noteCreated(host: string, repo: RepoId): void {
  if (bound) recordCreated(bound.store, host, repo);
}

/** True when `owner/name` is under the host's default owner in the bound record (false in legacy mode or when unreadable). */
export function underDefaultOwner(
  fullName: string,
  host = 'github.com',
  read: AccessRead = boundAccess(),
): boolean {
  if (read.kind !== 'ok') return false;
  const entry = read.access.hosts[normHost(host)];
  const owner = fullName.split('/')[0];
  return !!entry?.defaultOwner && !!owner && entry.defaultOwner.toLowerCase() === owner.toLowerCase();
}

/**
 * Which gh serves a host: the private gh (binary, environment, credential helper) when the host has a record, else
 * null (legacy: the system gh, exactly as before). An unreadable record still means the private gh: never fall back.
 */
export function privateGhFor(
  host: string,
): { bin: string; env: Record<string, string>; helper: string } | null {
  if (!bound?.gh) return null;
  const r = bound.store.read();
  if (r.kind === 'none') return null;
  if (r.kind === 'ok' && !r.access.hosts[normHost(host)]) return null;
  return {
    bin: bound.gh.bin,
    env: privateGhEnv(bound.gh.configDir),
    helper: privateCredentialHelper(bound.gh, bound.runner),
  };
}

/**
 * The full name a GitHub create uses: `owner/name` as given, else the default owner of the host. In legacy mode a bare
 * name is returned unchanged (the name check then asks for `owner/repo`, as before).
 */
export function resolveCreateName(
  name: string,
  host = 'github.com',
  read: AccessRead = boundAccess(),
): { ok: true; name: string } | { ok: false; message: string } {
  if (name.includes('/')) return { ok: true, name };
  if (read.kind !== 'ok') return { ok: true, name };
  const entry = read.access.hosts[normHost(host)];
  if (!entry) return { ok: true, name };
  if (!entry.defaultOwner)
    return { ok: false, message: 'Pick where new repositories are created in Settings > Code hosting.' };
  return { ok: true, name: `${entry.defaultOwner}/${name}` };
}

/** The check against the bound record. */
export function repoLimit(op: RepoOp, target: RepoTarget, o: CheckOptions = {}): LimitVerdict {
  if (!bound) return { ok: true, legacy: true };
  // the runner's own local origin is not a GitHub target, whatever the access record says
  if (typeof target === 'string' && isRunnerLocalOrigin(target)) return { ok: true, legacy: true };
  return checkGitHubRepo(bound.store.read(), op, target, {
    ...(bound.computer ? { computer: bound.computer } : {}),
    ...o,
  });
}

/** Throws {@link RepoLimitError} when the bound record refuses the operation. */
export function assertLimit(op: RepoOp, target: RepoTarget): void {
  const v = repoLimit(op, target);
  if (!v.ok) throw new RepoLimitError(v.message, v.code);
}
