/**
 * quiet-approvals phase B, S5: the macOS DevOps profiles (`devops-inner.sb`, `devops-outer.sb`) for `sandbox-exec`. Both
 * are `(deny default)` and allow only:
 * - their mount-plan paths (read; write only where the Linux plan is writable);
 * - a `mach-lookup` allowlist, which leaves out launchd job submission, LaunchServices `open`, AppleEvents and
 *   SecurityServer (the keychain);
 * - network to the egress proxy (a loopback port), and the runner's IPC socket.
 * Both deny writes to `~/Library/LaunchAgents`. The outer profile reads git credentials (`~/.ssh`, `~/.gitconfig`), never the
 * AI login (the model proxy adds it); a release prep's outer profile (GWP-584) reads none of the git sign-ins and cannot write
 * the worktree's git pointer. Seatbelt checks the resolved path, so no fd bind is needed there (round 6).
 *
 * Not tested on a Mac here (no Mac on the DevBox): unit tests check the generated text only; Mac QA is required.
 */

import type { Mount } from '../sandbox/harness-sandbox.ts';

export interface MacProfileInput {
  level: 'inner' | 'outer';
  home: string;
  readPaths: string[];
  writePaths: string[];
  proxyPort: number;
  ipcSocket?: string;
  /** The Docker gatekeeper's socket (outer box with Docker allowed): the only Docker the box can reach. */
  dockerSocket?: string;
  /** Folders no process in the box may read (the one list of home secrets, resolved). The outer level still reads `~/.ssh` and `~/.gitconfig`. */
  hiddenReads?: readonly string[];
  /** SBPL regexes for named account folders (`~/.codex-gw-<key>`), also those made later. */
  hiddenReadPatterns?: readonly string[];
  /**
   * GWP-584: a DevOps release prep (outer level only): no git sign-in is readable, and the worktree's git pointer files
   * (`protectedGitPaths` inside the working folder, at least `<worktree>/.git`) are never writable.
   */
  releasePrep?: { gitPointers: readonly string[] };
  /** GWP-600: the outer profile reads the git sign-in (`~/.ssh`, `~/.gitconfig`); false for the CEO read box. Default true. */
  gitCredentials?: boolean;
  /**
   * GWP-600: paths never readable or writable whatever the read list holds (the CEO read box: the secret files and folders
   * the Linux box masks in the project clones, `harnessMounts` ro-null and tmpfs). Denied after every allow (the last rule wins).
   */
  readMasks?: { files: readonly string[]; dirs: readonly string[] };
  /**
   * GWP-665 (DevOps box): files and folders inside a write path that no process in the box may write (the config dir's runner
   * files and code folders, as `roOverlays` on Linux). Denied after the write allow (the last rule wins).
   */
  denyWrite?: { files: readonly string[]; dirs: readonly string[] };
  /**
   * The developer tools folder (`/Library/Developer/CommandLineTools`, else the folder `xcode-select -p` names): readable and
   * startable, so git works in the box (`/usr/bin/git` only hands over to it).
   */
  developerDir?: string;
}

/** The metadata reads the DevOps profile always grants (the root's own entries are read in full). */
const MAC_ALWAYS_METADATA: readonly string[] = ['/', '/private', '/var', '/tmp'];

/**
 * Every folder above the given paths (not `/` and the folders the profile already lists), and `/etc`: node and git `lstat`
 * each parent of a path they open. Literal only: nothing in these folders is listed or read. In the order found, no duplicates.
 */
export function macParentFolders(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const d of paths)
    for (let p = d.slice(0, d.lastIndexOf('/')); p.length > 0; p = p.slice(0, p.lastIndexOf('/'))) out.add(p);
  out.add('/etc');
  return [...out].filter((p) => !MAC_ALWAYS_METADATA.includes(p)).sort();
}

/** GWP-584: the git sign-ins in the owner's home, never readable from a release prep's box (Seatbelt: the last rule wins). */
export const MAC_GIT_SIGN_IN_ENTRIES: readonly string[] = [
  '.ssh',
  '.gitconfig',
  '.git-credentials',
  '.config/git',
  '.netrc',
  '.config/gh',
];

/** Services a CLI and its tools need; nothing that starts jobs, opens apps, sends AppleEvents or reaches the keychain. */
export const MACH_ALLOW: readonly string[] = [
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.SystemConfiguration.configd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.FSEvents',
  'com.apple.logd',
  'com.apple.diagnosticd',
];

/** Never allowed, whatever the input says (checked by the tests). */
export const MACH_NEVER: readonly string[] = [
  'com.apple.launchd',
  'com.apple.coreservices.launchservicesd',
  'com.apple.coreservices.appleevents',
  'com.apple.SecurityServer',
  'com.apple.securityd',
];

/** A path as an SBPL string literal. */
export const lit = (p: string): string => JSON.stringify(p);

/** SBPL filters: `(subpath "a") (subpath "b")` and `(literal "a") ...`. Shared by every macOS profile generator. */
export const subpaths = (paths: readonly string[]): string =>
  paths.map((p) => `(subpath ${lit(p)})`).join(' ');
export const literals = (paths: readonly string[]): string =>
  paths.map((p) => `(literal ${lit(p)})`).join(' ');

/**
 * The system folders both profiles let every process read (`/dev` apart). devops-box-access: also the system part of the boxed
 * session's working directories on macOS (`boxWorkDirs`).
 */
export const MAC_SYSTEM_READ: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library/Apple',
  '/private/etc',
  '/private/var/db/timezone',
];

/** The folder of the links `/bin/sh` follows to pick its shell; the DevOps box reads it (no shell starts without it). */
export const MAC_DEVOPS_SHELL_SELECT = '/private/var/select';

/** The extra deny of the DevOps profile (Seatbelt: the last matching rule wins, so what the level reads on purpose stays out). */
function devopsHiddenReads(i: MacProfileInput): string[] {
  const keep = i.level === 'outer' ? [`${i.home}/.ssh`, `${i.home}/.gitconfig`] : [];
  const paths = (i.hiddenReads ?? []).filter((p) => !keep.some((k) => p === k || p.startsWith(`${k}/`)));
  const items = [
    ...paths.map((p) => `(subpath ${lit(p)})`),
    ...(i.hiddenReadPatterns ?? []).map((p) => `(regex #"${p.replaceAll('"', '\\"')}")`),
  ];
  return items.length ? [`(deny file-read* ${items.join(' ')})`] : [];
}

export function macDevopsProfile(i: MacProfileInput): string {
  // fail closed: the narrowing exists for the outer box only
  if (i.releasePrep && i.level !== 'outer') throw new Error('release prep runs only in the outer box');
  // the order of the profile text is unchanged: `/dev` stays where it was in the list
  const sys = [...MAC_SYSTEM_READ.slice(0, 6), '/dev', ...MAC_SYSTEM_READ.slice(6)];
  const read = [
    ...sys,
    // /bin/sh picks the shell it starts through the links in this folder
    MAC_DEVOPS_SHELL_SELECT,
    ...i.readPaths,
    // the box reads back what it writes: its own work folder and the request folder
    ...i.writePaths,
    ...(i.level === 'outer' && !i.releasePrep && i.gitCredentials !== false
      ? [`${i.home}/.ssh`, `${i.home}/.gitconfig`]
      : []),
    ...(i.developerDir ? [i.developerDir] : []),
  ];
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec (subpath "/usr") (subpath "/bin") (subpath "/sbin"))',
    // programs the box builds or installs in its work folder start from there
    ...[...i.readPaths, ...i.writePaths, ...(i.developerDir ? [i.developerDir] : [])].map(
      (p) => `(allow process-exec (subpath ${lit(p)}))`,
    ),
    '(allow sysctl-read)',
    '(allow signal (target same-sandbox))',
    `(allow file-read* ${read.map((p) => `(subpath ${lit(p)})`).join(' ')})`,
    // no program starts without reading the root folder itself
    '(allow file-read* (literal "/"))',
    '(allow file-read-metadata (literal "/") (literal "/private") (literal "/var") (literal "/tmp"))',
    `(allow file-read-metadata ${literals(macParentFolders([...read, ...i.writePaths]))})`,
    `(allow file-write* ${i.writePaths.map((p) => `(subpath ${lit(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/tty"))`,
    `(deny file-write* (subpath ${lit(`${i.home}/Library/LaunchAgents`)}))`,
    // GWP-584: the worktree's git pointer is read-only (also a `.git` folder made after an unlink), after the write allow
    ...(i.releasePrep?.gitPointers.length
      ? [`(deny file-write* ${subpaths(i.releasePrep.gitPointers)})`]
      : []),
    // GWP-665: the config dir's runner files and code folders are read-only for the turn (by path: a recreated name matches again)
    ...(i.denyWrite && i.denyWrite.files.length + i.denyWrite.dirs.length
      ? [
          `(deny file-write* ${[literals(i.denyWrite.files), subpaths(i.denyWrite.dirs)].filter(Boolean).join(' ')})`,
        ]
      : []),
    `(deny file-read* (subpath ${lit(`${i.home}/.claude`)}) (literal ${lit(`${i.home}/.claude.json`)}) (subpath ${lit(`${i.home}/Library/Keychains`)}))`,
    ...devopsHiddenReads(i),
    // GWP-584, GWP-600: no git sign-in is readable in a release prep or the CEO read box, whatever the read list holds
    ...(i.releasePrep || i.gitCredentials === false
      ? [`(deny file-read* ${subpaths(MAC_GIT_SIGN_IN_ENTRIES.map((e) => `${i.home}/${e}`))})`]
      : []),
    // GWP-600: the masked secret files of the CEO read box's clones (the bubblewrap masks of the same plan)
    ...(i.readMasks && (i.readMasks.files.length || i.readMasks.dirs.length)
      ? [
          `(deny file-read* file-write* ${[literals(i.readMasks.files), subpaths(i.readMasks.dirs)].filter(Boolean).join(' ')})`,
        ]
      : []),
    `(allow mach-lookup ${MACH_ALLOW.map((n) => `(global-name ${lit(n)})`).join(' ')})`,
    `(allow network-outbound (remote ip "localhost:${i.proxyPort}"))`,
    ...(i.ipcSocket ? [`(allow network-outbound (literal ${lit(i.ipcSocket)}))`] : []),
    ...(i.dockerSocket ? [`(allow network-outbound (literal ${lit(i.dockerSocket)}))`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

/** Where a path-limited session may start programs from besides its mounted paths: the system and the developer tools. */
export const MAC_SCOPED_EXEC: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library/Apple',
  '/Library/Developer/CommandLineTools',
];

/** The devices every session writes to (its output, the terminal, the null device). */
const MAC_SCOPED_DEVICES: readonly string[] = [
  '/dev/null',
  '/dev/tty',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/dtracehelper',
];

export interface MacScopedProfileInput {
  /**
   * `harnessMounts(plan)` of the session, every dest already turned into its real path (Seatbelt checks the resolved path).
   * The same list the Linux box is built from: one source of what is visible and what is writable.
   */
  mounts: Mount[];
  /** Mount dests that are regular files (a write rule names the file itself, not a folder below it). */
  fileDests?: readonly string[];
  /** Hidden from reads unless a mount re-opens them: the runner's data directory, the owner's secret paths. */
  hiddenReads: readonly string[];
  /** GWP-570: SBPL regexes (anchored paths) hidden the same way, for folders that do not exist yet (named login accounts). */
  hiddenReadPatterns?: readonly string[];
  /** The owner's home (`~/Library/LaunchAgents` write deny; `~/.claude`, `~/.claude.json`, the keychains read deny). */
  home: string;
  /** The egress proxy's loopback port (an agent's session). Exactly one of `proxyPort` and `network` is set. */
  proxyPort?: number;
  /** A run box's own network (steps, services, checks): in place of the egress proxy. */
  network?: MacRunNetwork;
  /** bubblewrap's read-only root: a program may start from any path it may read (the hidden reads excepted). */
  execAnywhere?: boolean;
  ipcSocket?: string;
}

/**
 * The network of a run box (the Seatbelt counterpart of the Linux run sandbox): `host` for steps and services (Linux: the
 * host network), `loopback` for checks (Linux: `--unshare-net`; Seatbelt has no private network stack, so the loopback is
 * the computer's own).
 */
export interface MacRunNetwork {
  ip: 'host' | 'loopback';
  /** Folders a Unix socket may be created and reached in: the box's own writable folders (resolved). */
  unixSocketDirs: readonly string[];
  /** Single sockets the box may reach (host only: the DNS resolver). */
  unixSockets?: readonly string[];
  /** Container runtime sockets and folders: never bound or reached, whatever the lines before allow (emitted last). */
  deniedSockets: readonly string[];
}

/** The macOS DNS resolver socket a run box with the host network reaches. */
export const MAC_RESOLVER_SOCKET = '/private/var/run/mDNSResponder';

/** Container runtime folders in the owner's home (Docker Desktop, Colima, OrbStack, Rancher Desktop): never reachable. */
export const MAC_CONTAINER_SOCKET_DIRS: readonly string[] = [
  '.docker',
  '.colima',
  '.orbstack',
  '.rd',
  'Library/Containers/com.docker.docker',
];

/**
 * The folders above the shown paths that lie in a hidden path (a worktree below the hidden runner root): a process in the box
 * must `lstat` them to resolve the shown path (node, git, `/usr/bin/env`), so they get `file-read-metadata` on the folder itself
 * only (a literal: nothing else in them is listed or read). In the order found, parents first per shown path, no duplicates.
 */
export function hiddenParentsOf(shown: readonly string[], hidden: readonly string[]): string[] {
  const inHidden = (p: string): boolean => hidden.some((h) => p === h || p.startsWith(`${h}/`));
  const out = new Set<string>();
  for (const d of shown) {
    const up: string[] = [];
    for (let p = d.slice(0, d.lastIndexOf('/')); p.length > 0; p = p.slice(0, p.lastIndexOf('/')))
      up.unshift(p);
    for (const p of up) if (inHidden(p)) out.add(p);
  }
  return [...out];
}

/** The network lines of a run box. */
function macRunNetworkLines(n: MacRunNetwork): string[] {
  const ip = n.ip === 'host' ? '*:*' : 'localhost:*';
  return [
    `(allow network-outbound (remote ip ${lit(ip)}))`,
    `(allow network-bind network-inbound (local ip ${lit(ip)}))`,
    ...(n.unixSocketDirs.length
      ? [`(allow network-bind network-inbound network-outbound ${subpaths(n.unixSocketDirs)})`]
      : []),
    ...(n.unixSockets?.length ? [`(allow network-outbound ${literals(n.unixSockets)})`] : []),
    ...(n.deniedSockets.length ? [`(deny network-bind network-outbound ${subpaths(n.deniedSockets)})`] : []),
  ];
}

/**
 * GWP-487: the Seatbelt profile of a path-limited edit session (the architect, the writer) on macOS, the counterpart of the
 * bubblewrap box on Linux (docs/RUNNER.md, "Path-limited edit"). Seatbelt applies the LAST matching rule, so:
 * - reads: the whole filesystem, minus `hiddenReads` and the owner's Claude login and keychains, re-opened for every path the
 *   plan mounts, minus the masked secret files of the reference repositories; the folders above a mounted path that lie in a
 *   hidden one get metadata reads of the folder itself only (`hiddenParentsOf`), so the mounted path resolves;
 * - writes: the mounts in the order bubblewrap binds them (parents first, by dest length): a `bind` allows, a `ro-bind` or a
 *   mask denies, so a read-only child (a protected git path, the ref fence, the session's own settings) wins over its writable
 *   parent, and a writable scope folder wins over the read-only working folder. Nothing else is writable apart from the
 *   standard devices (no shared `/tmp`: the session's temp folder is one of the mounts);
 * - programs only from the system, the developer tools and the mounted paths; signals and process info only within the box;
 * - network only to the egress proxy's loopback port and the runner's IPC socket; the `mach-lookup` allowlist of the DevOps
 *   profile (no launchd jobs, LaunchServices, AppleEvents or keychain).
 * Pure: unit tested on Linux by its text; Mac QA is required.
 */
export function macScopedProfile(i: MacScopedProfileInput): string {
  // fail closed: a profile with no network rule or with two of them is a mistake of the caller
  if ((i.proxyPort === undefined) === (i.network === undefined))
    throw new Error('a macOS profile needs exactly one of proxyPort and network');
  const files = new Set(i.fileDests ?? []);
  const shown = [
    ...new Set(i.mounts.filter((m) => m.kind === 'bind' || m.kind === 'ro-bind').map((m) => m.dest)),
  ];
  const nullMasks = i.mounts.filter((m) => m.kind === 'ro-null').map((m) => m.dest);
  const dirMasks = i.mounts.filter((m) => m.kind === 'tmpfs').map((m) => m.dest);
  const target = (d: string): string => (files.has(d) ? `(literal ${lit(d)})` : `(subpath ${lit(d)})`);
  // bubblewrap's order: parents before children (a stable sort), duplicates dropped
  const ordered = [...i.mounts].sort((a, b) => a.dest.length - b.dest.length);
  const seen = new Set<string>();
  const writes: string[] = [];
  for (const m of ordered) {
    const key = `${m.kind}:${m.dest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (m.kind === 'bind') writes.push(`(allow file-write* ${target(m.dest)})`);
    else if (m.kind === 'ro-bind') writes.push(`(deny file-write* ${target(m.dest)})`);
    else if (m.kind === 'ro-null') writes.push(`(deny file-write* (literal ${lit(m.dest)}))`);
    else writes.push(`(deny file-write* (subpath ${lit(m.dest)}))`);
  }
  const hidden = [
    ...i.hiddenReads.map((p) => `(subpath ${lit(p)})`),
    ...(i.hiddenReadPatterns ?? []).map((p) => `(regex #"${p.replaceAll('"', '\\"')}")`),
    `(subpath ${lit(`${i.home}/.claude`)})`,
    `(literal ${lit(`${i.home}/.claude.json`)})`,
    `(subpath ${lit(`${i.home}/Library/Keychains`)})`,
  ];
  const hiddenParents = hiddenParentsOf(shown, [
    ...i.hiddenReads,
    `${i.home}/.claude`,
    `${i.home}/Library/Keychains`,
  ]);
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    ...(i.execAnywhere
      ? [
          '(allow process-exec)',
          `(deny process-exec ${hidden.join(' ')})`,
          // the shown paths inside a hidden one (a worktree below the runner root) start programs again
          ...(shown.length ? [`(allow process-exec ${shown.map(target).join(' ')})`] : []),
          ...(nullMasks.length || dirMasks.length
            ? [`(deny process-exec ${[literals(nullMasks), subpaths(dirMasks)].filter(Boolean).join(' ')})`]
            : []),
        ]
      : [`(allow process-exec ${subpaths([...MAC_SCOPED_EXEC, ...shown])})`]),
    '(allow sysctl-read)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow file-read*)',
    `(deny file-read* ${hidden.join(' ')})`,
    ...(shown.length ? [`(allow file-read* ${shown.map(target).join(' ')})`] : []),
    ...(hiddenParents.length ? [`(allow file-read-metadata ${literals(hiddenParents)})`] : []),
    ...(nullMasks.length || dirMasks.length
      ? [`(deny file-read* ${[literals(nullMasks), subpaths(dirMasks)].filter(Boolean).join(' ')})`]
      : []),
    ...writes,
    `(allow file-write* ${literals(MAC_SCOPED_DEVICES)})`,
    `(deny file-write* (subpath ${lit(`${i.home}/Library/LaunchAgents`)}))`,
    `(allow mach-lookup ${MACH_ALLOW.map((n) => `(global-name ${lit(n)})`).join(' ')})`,
    ...(i.network
      ? macRunNetworkLines(i.network)
      : [`(allow network-outbound (remote ip "localhost:${i.proxyPort}"))`]),
    ...(i.ipcSocket ? [`(allow network-outbound (literal ${lit(i.ipcSocket)}))`] : []),
  ];
  return `${lines.join('\n')}\n`;
}
