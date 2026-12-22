import { dirname, join, relative, resolve, sep } from 'node:path';
import { forwardDir } from '../runs/forward.ts';

/**
 * The runner's browser box (docs/RUNNER.md, "Runner browser tool"): Chromium in bubblewrap with the harness box's namespace
 * flags, a read-only browser folder, a runner-private session folder (launcher, profile, proxy socket, forward sockets) and
 * no network but its own egress proxy and the shift's forwards. Nothing the agent can write is bound: no worktree, home,
 * caches, IPC socket, toolchains or secrets.
 */
export interface BrowserBoxInput {
  /** The runner-private 0700 session folder (`mkdtemp(tmpdir(), 'aom-br-')`), never a folder the agent can write. */
  sessionDir: string;
  /** The pinned Chromium build folder (bound read-only). */
  browserDir: string;
  /** The Chromium executable inside `browserDir`. */
  executable: string;
  /** The browser's own egress proxy socket, inside `sessionDir`. */
  proxySocket: string;
  /** Loopback ports of the environment, forwarded into the box from `<sessionDir>/env/<port>.sock` (startForwards). */
  ports: number[];
  /** Loopback ports of allowed test services, reached through the browser's own egress proxy (its testServices list). */
  servicePorts?: number[];
}

/** System folders the browser needs to start (read-only); the same base as the harness box. */
const RO_SYSTEM = [
  '/usr',
  '/lib',
  '/lib64',
  '/lib32',
  '/bin',
  '/sbin',
  '/etc/fonts',
  '/etc/ssl',
  '/etc/ca-certificates',
];

export const BROWSER_PROXY_PORT = 3128;

const within = (parent: string, child: string): boolean => {
  const r = relative(resolve(parent), resolve(child));
  return r === '' || (!r.startsWith('..') && !r.startsWith(sep) && r !== '..');
};

/** True when `dir` is inside one of the agent's folders (the launcher must never be there: it runs outside any sandbox). */
export const insideAny = (dir: string, agentDirs: readonly string[]): boolean =>
  agentDirs.some((a) => within(a, dir) || within(dir, a));

export function browserBoxArgs(i: BrowserBoxInput, exists: (p: string) => boolean): string[] {
  if (!within(i.browserDir, i.executable))
    throw new Error('the browser executable is outside the browser folder');
  if (!within(i.sessionDir, i.proxySocket)) throw new Error('the proxy socket is outside the session folder');
  const args = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--unshare-net',
    '--die-with-parent',
    '--new-session',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
  ];
  for (const d of RO_SYSTEM) if (exists(d)) args.push('--ro-bind', d, d);
  args.push('--ro-bind', i.browserDir, i.browserDir);
  // the private session folder: profile, sockets (the launcher's folder too, read-only inside)
  args.push('--bind', i.sessionDir, i.sessionDir);
  args.push('--setenv', 'HOME', join(i.sessionDir, 'home'), '--chdir', i.sessionDir);
  return args;
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The script Playwright starts as `executablePath`: bubblewrap, then inside the box the proxy bridge and one listener per
 * forwarded port, then Chromium. Every background socat closes fds 3 and 4 (Playwright's `--remote-debugging-pipe`), so
 * Chromium's exit is seen.
 */
export function chromeLauncherScript(
  i: BrowserBoxInput,
  bwrapArgs: string[],
  bins: { bwrap: string; socat: string },
): string {
  const inner = [
    `${q(bins.socat)} TCP-LISTEN:${BROWSER_PROXY_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${q(i.proxySocket)} 3>&- 4>&- &`,
    ...i.ports.map(
      (p) =>
        `${q(bins.socat)} TCP-LISTEN:${p},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${q(join(forwardDir(i.sessionDir), `${p}.sock`))} 3>&- 4>&- &`,
    ),
    ...(i.servicePorts ?? [])
      .filter((p) => !i.ports.includes(p))
      .map(
        (p) =>
          `${q(bins.socat)} TCP-LISTEN:${p},bind=127.0.0.1,fork,reuseaddr PROXY:127.0.0.1:127.0.0.1:${p},proxyport=${BROWSER_PROXY_PORT} 3>&- 4>&- &`,
      ),
    `exec ${q(i.executable)} "$@"`,
  ].join('\n');
  return [
    '#!/bin/sh',
    `exec ${q(bins.bwrap)} ${bwrapArgs.map(q).join(' ')} /bin/sh -c ${q(inner)} chrome "$@"`,
    '',
  ].join('\n');
}

/** Where the launcher goes: in the session folder, which is checked to be outside every agent folder. */
export function launcherPath(sessionDir: string, agentDirs: readonly string[]): string {
  if (insideAny(sessionDir, agentDirs))
    throw new Error('the browser session folder must not be a folder the agent can write');
  return join(sessionDir, 'chrome-launcher.sh');
}

export const browserDirOf = (executable: string, levels = 2): string => {
  let d = executable;
  for (let n = 0; n < levels; n++) d = dirname(d);
  return d;
};
