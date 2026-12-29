import {
  type ConnectableForge,
  type GitConnection,
  type IntegrationStatus,
  SSH_CHECK_LABELS,
} from '@aom/shared';

/** The five code hosts of a computer, in the order the page lists them. */
export const CODE_HOSTS = ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'] as const;
export type CodeHost = (typeof CODE_HOSTS)[number];
export type CodeHostState = 'connected' | 'not_connected' | 'attention' | 'unknown';

export interface CodeHostFact {
  host: CodeHost;
  state: CodeHostState;
  /** Forge: the login. SSH: the key in words. */
  account?: string;
  /** ISO time of the last check. */
  checkedAt?: string;
  /** One sentence when not connected or needing attention. */
  detail?: string;
  /** Hosts or organizations the fact is about when they are not the default one. */
  where?: string[];
  /** Forge: the host refused the saved sign-in (the state is `attention`). */
  refused?: true;
}

type Forge = Exclude<CodeHost, 'ssh'>;
const DEFAULT_HOSTS = new Set(['', 'github.com', 'gitlab.com', 'bitbucket.org', 'dev.azure.com']);
const later = (a?: string, b?: string): boolean => Date.parse(a ?? '') > Date.parse(b ?? '');

function fromStatuses(kind: Forge, list: IntegrationStatus[]): CodeHostFact | undefined {
  const mine = list.filter((s) => s.kind === kind);
  if (mine.length === 0) return undefined;
  const best =
    mine.find((s) => s.state === 'connected') ??
    [...mine].sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0];
  if (!best) return undefined;
  const state: CodeHostState =
    best.state === 'connected'
      ? 'connected'
      : best.state === 'refused' ||
          best.state === 'expired' ||
          best.state === 'needs_sign_in' ||
          best.state === 'unreachable' ||
          best.state === 'unavailable'
        ? 'attention'
        : 'not_connected';
  const where = mine
    .filter((s) => s.state === 'connected')
    .map((s) => s.site || s.instance)
    .filter((h) => !DEFAULT_HOSTS.has(h));
  return {
    host: kind,
    state,
    ...(best.account ? { account: best.account } : {}),
    checkedAt: best.checkedAt,
    ...(best.detail ? { detail: best.detail } : {}),
    ...(where.length ? { where } : {}),
    ...(best.state === 'refused' ? { refused: true as const } : {}),
  };
}

function fromGit(kind: Forge, list: GitConnection[]): CodeHostFact | undefined {
  const mine = list.filter((c) => c.provider === (kind as ConnectableForge));
  if (mine.length === 0) return undefined;
  const best = mine.find((c) => c.state === 'connected') ?? mine[0];
  if (!best) return undefined;
  const state: CodeHostState =
    best.state === 'connected'
      ? 'connected'
      : best.state === 'unavailable' || best.problem === 'token_refused' || best.problem === 'unreachable'
        ? 'attention'
        : 'not_connected';
  const where = mine
    .filter((c) => c.state === 'connected')
    .map((c) => c.host)
    .filter((h) => !DEFAULT_HOSTS.has(h));
  return {
    host: kind,
    state,
    ...(best.account ? { account: best.account } : {}),
    checkedAt: best.checkedAt,
    ...(best.detail ? { detail: best.detail } : {}),
    ...(where.length ? { where } : {}),
    ...(best.state !== 'connected' && best.problem === 'token_refused' ? { refused: true as const } : {}),
  };
}

function forgeFact(
  kind: Forge,
  statuses: IntegrationStatus[] | undefined,
  git: GitConnection[] | undefined,
): CodeHostFact {
  const b = statuses ? fromStatuses(kind, statuses) : undefined;
  const a = git ? fromGit(kind, git) : undefined;
  // both come from the same runner: whichever was refreshed last is the current truth
  const pick = a && b ? (later(a.checkedAt, b.checkedAt) ? a : b) : (a ?? b);
  if (pick) return pick;
  return { host: kind, state: statuses ? 'not_connected' : 'unknown' };
}

const KEY_WORDS = { generated: 'Key made by Guildwise', agent: 'ssh-agent' } as const;

function sshFact(statuses: IntegrationStatus[] | undefined, git: GitConnection[] | undefined): CodeHostFact {
  const withSsh = (git ?? []).filter((c) => c.ssh);
  if (withSsh.length === 0) {
    const b = (statuses ?? []).filter((s) => s.kind === 'ssh');
    if (b.length === 0) return { host: 'ssh', state: statuses ? 'not_connected' : 'unknown' };
    const ok = b.find((s) => s.state === 'connected');
    const s = ok ?? b[0];
    return {
      host: 'ssh',
      state: ok ? 'connected' : 'not_connected',
      ...(s?.checkedAt ? { checkedAt: s.checkedAt } : {}),
      ...(s?.detail ? { detail: s.detail } : {}),
    };
  }
  const using = withSsh.filter((c) => c.ssh?.defaultMethod === 'ssh');
  const checks = withSsh.map((c) => c.ssh?.check?.checkedAt).filter((t): t is string => !!t);
  const checkedAt = checks.sort((x, y) => Date.parse(y) - Date.parse(x))[0];
  const first = using[0] ?? withSsh[0];
  const key = first?.ssh;
  const account = !key
    ? undefined
    : key.key === 'path'
      ? `Key file${key.keyPath ? ` ${key.keyPath}` : ''}`
      : KEY_WORDS[key.key];
  const base = {
    host: 'ssh' as const,
    ...(account ? { account } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
  if (using.length === 0)
    return {
      ...base,
      state: 'not_connected',
      detail: 'A key is ready but new clones use the token or sign-in.',
    };
  const where = using.map((c) => c.host);
  const bad = using.find((c) => c.ssh?.check?.state !== 'ok');
  if (bad) {
    const check = bad.ssh?.check;
    return {
      ...base,
      state: 'attention',
      where,
      detail: check ? (check.detail ?? SSH_CHECK_LABELS[check.state]) : 'SSH has not been checked yet.',
    };
  }
  return { ...base, state: 'connected', where };
}

/** The state of every code host on one computer, merged from the integrations read model and the git report. */
export function codeHostFacts(
  statuses: IntegrationStatus[] | undefined,
  git: GitConnection[] | undefined,
): Record<CodeHost, CodeHostFact> {
  return {
    github: forgeFact('github', statuses, git),
    gitlab: forgeFact('gitlab', statuses, git),
    'bitbucket-cloud': forgeFact('bitbucket-cloud', statuses, git),
    'azure-devops': forgeFact('azure-devops', statuses, git),
    ssh: sshFact(statuses, git),
  };
}

/** The hosts (with their provider) that new clones reach over SSH, for "Stop using SSH". */
export function sshHostsInUse(git: GitConnection[] | undefined): GitConnection[] {
  return (git ?? []).filter((c) => c.ssh?.defaultMethod === 'ssh');
}
