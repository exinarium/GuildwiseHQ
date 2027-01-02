import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GitHubAccessFacts } from '@aom/shared';
import { z } from 'zod';

/**
 * Where the team may work on GitHub, kept on this computer (`<dataDir>/github-access.json`, mode 0600). It is not a
 * credential and not a GitHub-side permission: the runner checks every GitHub git operation against it
 * (`repo-limit.ts`). With no record for a host the runner stays in legacy mode (behaviour as before).
 */

export const GITHUB_ACCESS_FILE = 'github-access.json';

export const RepoIdSchema = z.object({
  /** owner/name as GitHub spells it. */
  fullName: z.string().min(3),
  /** GitHub's repository id, when known (recognises a renamed repository). */
  id: z.number().int().optional(),
});
export type RepoId = z.infer<typeof RepoIdSchema>;

export const LIMIT_MODES = ['created', 'chosen', 'all'] as const;
export type LimitMode = (typeof LIMIT_MODES)[number];

export const RepoLimitSchema = z.object({
  mode: z.enum(LIMIT_MODES),
  repos: z.array(RepoIdSchema),
});
export type RepoLimit = z.infer<typeof RepoLimitSchema>;

export const DEFAULT_LIMIT: RepoLimit = { mode: 'created', repos: [] };

export const HostAccessSchema = z.object({
  connected: z.boolean(),
  account: z.object({ login: z.string(), id: z.number().int() }).optional(),
  limit: RepoLimitSchema,
  /** Repositories Guildwise created on this host; kept across disconnect. */
  created: z.array(RepoIdSchema),
  /** The account login and the organisations gh can see (for "Create new repositories in"). */
  owners: z.array(z.string()).optional(),
  defaultOwner: z.string().optional(),
  commitAs: z.object({ name: z.string(), email: z.string(), source: z.enum(['profile', 'user']) }).optional(),
  /**
   * The person answered both questions (the limit and the default owner). Missing means not confirmed, so records
   * written before this field load unchanged.
   */
  confirmed: z.boolean().optional(),
  updatedAt: z.string(),
});
export type HostAccess = z.infer<typeof HostAccessSchema>;

export const GitHubAccessSchema = z.object({
  version: z.literal(1),
  hosts: z.record(z.string(), HostAccessSchema),
});
export type GitHubAccess = z.infer<typeof GitHubAccessSchema>;

/** What reading the record gave: no file (legacy), a record, or a file that could not be read (refuse everything). */
export type AccessRead =
  | { kind: 'none' }
  | { kind: 'ok'; access: GitHubAccess }
  | { kind: 'unreadable'; error: string };

export interface AccessStore {
  read(): AccessRead;
  write(access: GitHubAccess): void;
  /** The record's file, for a store kept on disk. */
  readonly file?: string;
}

/**
 * The limit as a session's DevOps guard receives it (`GuardConfig.githubLimit`): the hook runs in its own process, where
 * nothing is bound, so the runner writes the record's file and a snapshot of it into the guard configuration. Present
 * only when the runner keeps a record (absent: legacy mode, no rule).
 */
export interface GuardGitHubLimit {
  /** The record's file: read fresh on every command when the hook can read it. */
  file?: string;
  /** The record when the session started (`null` when it could not be read then: refuse). */
  snapshot: unknown;
  /** The computer's name, for the not-connected message. */
  computer?: string;
}

/**
 * What the guard decides with: the record read fresh from its file, else the snapshot. Fails closed: a section that is
 * not an object, a file that is there but not a valid record, or a snapshot that is not a valid record is `unreadable`.
 * A config section always means a record exists, so it is never `none`.
 */
export function readGuardLimit(section: unknown, readText: (file: string) => string = readUtf8): AccessRead {
  if (!section || typeof section !== 'object')
    return { kind: 'unreadable', error: 'the guard configuration holds no valid GitHub limit' };
  const s = section as Partial<GuardGitHubLimit>;
  if (typeof s.file === 'string' && s.file) {
    let text: string | null = null;
    try {
      text = readText(s.file);
    } catch {
      // the hook may not see the runner's data folder: the snapshot decides
      text = null;
    }
    if (text !== null) return parseAccess(text);
  }
  const r = GitHubAccessSchema.safeParse(s.snapshot);
  if (!r.success)
    return { kind: 'unreadable', error: 'the GitHub limit in the guard configuration is not valid' };
  return { kind: 'ok', access: r.data };
}

function readUtf8(file: string): string {
  return readFileSync(file, 'utf8');
}

export function accessFile(dataDir: string): string {
  return join(dataDir, GITHUB_ACCESS_FILE);
}

/** Parses the record text; anything that is not a valid record is `unreadable` (fail closed). */
export function parseAccess(text: string): AccessRead {
  try {
    const r = GitHubAccessSchema.safeParse(JSON.parse(text));
    if (!r.success) return { kind: 'unreadable', error: r.error.issues[0]?.message ?? 'invalid record' };
    return { kind: 'ok', access: r.data };
  } catch (err) {
    return { kind: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }
}

/** The file store: atomic write, mode 0600. */
export function fileAccessStore(dataDir: string): AccessStore {
  const file = accessFile(dataDir);
  return {
    file,
    read() {
      if (!existsSync(file)) return { kind: 'none' };
      try {
        return parseAccess(readFileSync(file, 'utf8'));
      } catch (err) {
        return { kind: 'unreadable', error: err instanceof Error ? err.message : String(err) };
      }
    },
    write(access) {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(GitHubAccessSchema.parse(access), null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    },
  };
}

/** An in-memory store (tests). */
export function memoryAccessStore(
  initial: AccessRead = { kind: 'none' },
): AccessStore & { current: AccessRead } {
  const s = {
    current: initial,
    read: () => s.current,
    write(access: GitHubAccess) {
      s.current = { kind: 'ok', access: GitHubAccessSchema.parse(access) };
    },
  };
  return s;
}

export const normHost = (host: string): string => host.trim().toLowerCase();
export const sameRepo = (a: string, b: string): boolean =>
  a.replace(/\.git$/i, '').toLowerCase() === b.replace(/\.git$/i, '').toLowerCase();

function emptyHost(now: string): HostAccess {
  return {
    connected: false,
    limit: { ...DEFAULT_LIMIT, repos: [] },
    created: [],
    confirmed: false,
    updatedAt: now,
  };
}

/** Reads, changes and writes one host's entry. Refuses (throws) when the record is unreadable. */
export function updateHost(
  store: AccessStore,
  host: string,
  change: (h: HostAccess) => HostAccess,
  now: () => string = () => new Date().toISOString(),
): HostAccess {
  const r = store.read();
  if (r.kind === 'unreadable') throw new Error(`the GitHub limit could not be read: ${r.error}`);
  const access: GitHubAccess = r.kind === 'ok' ? r.access : { version: 1, hosts: {} };
  const key = normHost(host);
  const next = { ...change(access.hosts[key] ?? emptyHost(now())), updatedAt: now() };
  store.write({ ...access, hosts: { ...access.hosts, [key]: next } });
  return next;
}

/** Records a repository Guildwise created (limit "only repositories Guildwise creates" recognises it). */
export function recordCreated(store: AccessStore, host: string, repo: RepoId): void {
  const r = store.read();
  if (r.kind !== 'ok' || !r.access.hosts[normHost(host)]) return; // legacy: nothing to keep
  updateHost(store, host, (h) => {
    const created = h.created.filter(
      (c) => !(sameRepo(c.fullName, repo.fullName) || (repo.id && c.id === repo.id)),
    );
    return { ...h, created: [...created, repo] };
  });
}

/**
 * Sign-in finished: connected, account, the default limit when new, the default owner when none. A new host is not
 * confirmed. A re-sign-in keeps an earlier confirmed choice only for the same account and while the default owner is
 * still one the sign-in can see; otherwise the answers are not the person's any more. A different account than the
 * stored one resets the host to the safe limit (only repositories Guildwise creates, no chosen repositories), the new
 * account as default owner, not confirmed: a sign-in never widens access.
 */
export function recordSignIn(
  store: AccessStore,
  host: string,
  account: { login: string; id: number },
  owners: string[],
  commitAs?: { name: string; email: string },
): HostAccess {
  return updateHost(store, host, (h) => {
    if (h.account && h.account.id !== account.id) {
      return {
        ...h,
        connected: true,
        account,
        owners,
        limit: { ...DEFAULT_LIMIT, repos: [] },
        defaultOwner: account.login,
        confirmed: false,
        ...(h.commitAs ? {} : commitAs ? { commitAs: { ...commitAs, source: 'profile' as const } } : {}),
      };
    }
    const keepOwner =
      !!h.defaultOwner && owners.some((o) => o.toLowerCase() === h.defaultOwner?.toLowerCase());
    const sameAccount = h.account?.id === account.id;
    return {
      ...h,
      connected: true,
      account,
      owners,
      defaultOwner: keepOwner ? h.defaultOwner : account.login,
      confirmed: h.confirmed === true && keepOwner && sameAccount,
      ...(h.commitAs ? {} : commitAs ? { commitAs: { ...commitAs, source: 'profile' as const } } : {}),
    };
  });
}

/**
 * Disconnect: not connected, the limit back to the default, no default owner, not confirmed; a profile identity is
 * dropped.
 */
export function recordDisconnect(store: AccessStore, host: string): HostAccess | null {
  const r = store.read();
  if (r.kind === 'none' || (r.kind === 'ok' && !r.access.hosts[normHost(host)])) return null;
  return updateHost(store, host, (h) => {
    const { defaultOwner: _o, account: _a, commitAs, ...rest } = h;
    return {
      ...rest,
      connected: false,
      limit: { ...DEFAULT_LIMIT, repos: [] },
      confirmed: false,
      ...(commitAs && commitAs.source === 'user' ? { commitAs } : {}),
    };
  });
}

/** "Commit as" from the GitHub profile: name (or login), email (or the noreply address when it is private). */
export function profileCommitAs(p: {
  login: string;
  id: number;
  name?: string | null;
  email?: string | null;
}): {
  name: string;
  email: string;
} {
  return {
    name: p.name?.trim() || p.login,
    email: p.email?.trim() || `${p.id}+${p.login}@users.noreply.github.com`,
  };
}

/** The facts the computer reports for a connected host (no token, no path): what the screens show. */
export function accessFacts(read: AccessRead, host = 'github.com'): GitHubAccessFacts | undefined {
  if (read.kind !== 'ok') return undefined;
  const h = read.access.hosts[normHost(host)];
  if (!h) return undefined;
  return {
    limit: { mode: h.limit.mode, repos: h.limit.repos.map((r) => r.fullName).slice(0, 200) },
    createdCount: h.created.length,
    ...(h.defaultOwner ? { defaultOwner: h.defaultOwner } : {}),
    owners: (h.owners ?? []).slice(0, 50),
    ...(h.commitAs ? { commitAs: h.commitAs } : {}),
    connectedVia: 'private',
    confirmed: h.confirmed === true,
  };
}

/** True when the change lets the team reach more than before (logged). */
export function widensLimit(before: RepoLimit, after: RepoLimit): boolean {
  const rank = { created: 0, chosen: 1, all: 2 } as const;
  if (rank[after.mode] !== rank[before.mode]) return rank[after.mode] > rank[before.mode];
  return after.repos.some((r) => !before.repos.some((b) => sameRepo(b.fullName, r.fullName)));
}

/**
 * `github.access`: a new limit and/or default owner. Refused when the host is not connected or the owner is not one the
 * sign-in can see. Repositories keep their known GitHub ids when they stay chosen. A change that carries both the limit
 * and the default owner confirms the record; a change that carries only one leaves the confirmed state as it is.
 */
export function applyAccessChange(
  store: AccessStore,
  host: string,
  change: { limit?: { mode: LimitMode; repos: string[] }; defaultOwner?: string },
): { ok: true; entry: HostAccess; widened: boolean } | { ok: false; error: string } {
  const r = store.read();
  if (r.kind === 'unreadable') return { ok: false, error: `the GitHub limit could not be read: ${r.error}` };
  const h = r.kind === 'ok' ? r.access.hosts[normHost(host)] : undefined;
  if (!h?.connected) return { ok: false, error: 'GitHub is not connected on this computer.' };
  if (
    change.defaultOwner &&
    !(h.owners ?? []).some((o) => o.toLowerCase() === change.defaultOwner?.toLowerCase())
  )
    return {
      ok: false,
      error: `${change.defaultOwner} is not an account or organisation this sign-in can see.`,
    };
  let widened = false;
  const entry = updateHost(store, host, (cur) => {
    const limit: RepoLimit | undefined = change.limit
      ? {
          mode: change.limit.mode,
          repos:
            change.limit.mode === 'chosen'
              ? change.limit.repos.map(
                  (n) => cur.limit.repos.find((x) => sameRepo(x.fullName, n)) ?? { fullName: n },
                )
              : [],
        }
      : undefined;
    if (limit) widened = widensLimit(cur.limit, limit);
    const answersBoth = !!limit && !!change.defaultOwner;
    return {
      ...cur,
      ...(limit ? { limit } : {}),
      ...(change.defaultOwner ? { defaultOwner: change.defaultOwner } : {}),
      ...(answersBoth ? { confirmed: true } : {}),
    };
  });
  return { ok: true, entry, widened };
}
