import { FORGE_LABELS, type GitConnection, type SshCheckState } from '@aom/shared';
import { type Evaluated, single } from '../types.ts';

export const GIT_HOST_TITLE = 'Code hosting';

export interface GitHostInput {
  /** `gitConnections()`: one per provider and host (default hosts included). */
  connections: GitConnection[];
  /** The remote URLs of the scanned clones. */
  remotes: string[];
  /** A live `ssh -T git@<host>` (the old way: keys in ~/.ssh). Only asked for hosts with ssh remotes and no recorded check. */
  liveSsh(host: string): Promise<SshCheckState>;
  /**
   * The runner's own gh for github.com, when it has an access record (signed in from the web page); null or absent: the
   * old way, unchanged. `detail` is one sentence with the reason when `ok` is false.
   */
  github?: () => Promise<PrivateGitHubState | null>;
}

/** The runner's own gh, as the doctor sees it. */
export interface PrivateGitHubState {
  ok: boolean;
  detail: string;
}

/** The host and transport of a remote URL; null for a local path or anything unparsable. */
export function remoteHost(url: string): { host: string; ssh: boolean } | null {
  const u = url.trim();
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)/.exec(u);
  if (scp?.[1]) return { host: scp[1].toLowerCase(), ssh: true };
  try {
    const p = new URL(u);
    if (!p.hostname || (p.protocol !== 'https:' && p.protocol !== 'ssh:' && p.protocol !== 'http:'))
      return null;
    return { host: p.hostname.toLowerCase(), ssh: p.protocol === 'ssh:' };
  } catch {
    return null;
  }
}

interface HostView {
  host: string;
  label: string;
  conn: GitConnection | undefined;
  sshRemote: boolean;
  ssh?: SshCheckState;
  /** Set for github.com signed in through the runner's own gh: this decides, not the connection state. */
  priv?: PrivateGitHubState;
}

/** Is the runner signed in to the git hosts it uses? A runner set up with SSH keys only is ok. */
export async function gitHostCheck(input: GitHostInput): Promise<Evaluated> {
  const ev = (
    state: 'ok' | 'needs_you' | 'failed' | 'waiting',
    detail: string,
    fixId?: 'connect-code-hosting' | 'add-ssh-key',
  ) => single('git-host-sign-in', GIT_HOST_TITLE, 'code hosting', state, detail, fixId);
  const hosts = new Map<string, HostView>();
  const view = (host: string): HostView => {
    const key = host.toLowerCase();
    let v = hosts.get(key);
    if (!v) {
      const conn =
        input.connections.find((c) => c.host.toLowerCase() === key && c.state === 'connected') ??
        input.connections.find((c) => c.host.toLowerCase() === key);
      v = { host: key, label: conn ? FORGE_LABELS[conn.provider] : key, conn, sshRemote: false };
      hosts.set(key, v);
    }
    return v;
  };
  for (const r of input.remotes) {
    const h = remoteHost(r);
    if (h) view(h.host).sshRemote ||= h.ssh;
  }
  for (const c of input.connections)
    if (c.state === 'connected' || c.method === 'token' || c.problem === 'token_refused' || c.ssh?.check)
      view(c.host);
  const priv = input.github
    ? await input
        .github()
        .catch((): PrivateGitHubState => ({ ok: false, detail: 'GitHub sign-in could not be checked.' }))
    : null;
  if (priv) view('github.com').priv = priv;
  if (hosts.size === 0) return ev('needs_you', 'No code hosting is connected yet.', 'connect-code-hosting');

  for (const v of hosts.values()) {
    if (v.priv || v.conn?.state === 'connected') continue;
    const recorded = v.conn?.ssh?.check?.state;
    if (recorded && recorded !== 'unknown') v.ssh = recorded;
    else if (v.sshRemote) v.ssh = await input.liveSsh(v.host).catch((): SshCheckState => 'unknown');
  }
  const signedIn = (v: HostView) => (v.priv ? v.priv.ok : v.conn?.state === 'connected' || v.ssh === 'ok');
  const all = [...hosts.values()];
  if (all.every(signedIn))
    return ev(
      'ok',
      all
        .map((v) =>
          v.priv
            ? v.priv.detail
            : v.conn?.state === 'connected'
              ? `${v.label} connected${v.conn.account ? ` as ${v.conn.account}` : ''}.`
              : `${v.host} connected over SSH.`,
        )
        .join(' '),
    );
  const bad = all.filter((v) => !signedIn(v));
  const hostKey = bad.find((v) => v.ssh === 'host_key');
  if (hostKey)
    return ev(
      'failed',
      `The SSH host key of ${hostKey.host} changed. Check with the host before you trust the new key.`,
    );
  const unreachable = bad.find((v) => v.ssh === 'unreachable' || v.conn?.problem === 'unreachable');
  if (unreachable && bad.every((v) => v.ssh === 'unreachable' || v.conn?.problem === 'unreachable'))
    return ev('waiting', `${unreachable.host} could not be reached; check again.`);
  const sentence = (v: HostView) =>
    v.priv
      ? v.priv.detail
      : `${v.label === v.host ? v.host : `${v.label} (${v.host})`} is not connected.${v.conn?.detail ? ` ${v.conn.detail}` : ''}`;
  const detail = bad.map(sentence).join(' ');
  // Signed in from the web page: a missing, signed-out or expired runner gh is a failure with the reason.
  if (bad.some((v) => v.priv)) return ev('failed', detail, 'connect-code-hosting');
  if (bad.every((v) => v.ssh === 'no_key' || v.ssh === 'not_authorized'))
    return ev('needs_you', detail, 'add-ssh-key');
  return ev('needs_you', detail, 'connect-code-hosting');
}
