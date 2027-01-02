import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isSecretFileName } from '../adapters/read-only-dirs.ts';
import type { CheckLaunch } from '../checks/run.ts';
import { HOME_SECRET_ENTRIES } from '../devops/home-secrets.ts';
import { type ServiceForwards, startServiceForwards } from '../runs/forward.ts';
import { sandboxEnvArgs } from '../runs/sandbox-env.ts';
import { CHECK_BRIDGE_SCRIPT } from '../shims.ts';
import type { ApprovedProgram } from './programs.ts';

/**
 * The merge-check box: an allow-list bubblewrap root, unlike the run-step sandbox (`runs/sandbox.ts`), which binds `/`
 * and masks a deny list. Only the system folders, the job's checkout, the clone's git entries (read-only, no `config`),
 * the toolchains, the shared package cache and the approved programs are bound; nothing else exists inside, so an owner
 * file, a sign-in or a runner secret opened by a test is `ENOENT`. All namespaces are new, the network too: loopback
 * only, plus the project's declared test services through the same Unix-socket bridge the handoff checks use. No
 * `--disable-userns` and no seccomp filter, so a test may start a nested bubblewrap and listen on Unix sockets.
 * `assertBoxSafe` checks every bind before each launch; a failure refuses the launch.
 */

/** Where the box's bin dir (one link per approved program) is seen inside. */
export const BOX_BIN = '/opt/merge-check/bin';
export const BOX_HOME = '/tmp/home';
export const BOX_TEST_ROOT = '/tmp/test-root';

export interface BoxSpec {
  /** `<job>/box`: `tmp/` becomes /tmp, `bin/` the program links. */
  boxDir: string;
  /** The throw-away checkout (read-write). */
  checkout: string;
  /** The clone's `.git` entries to bind read-only (`scanCloneEntries`: no `config`/`config.worktree`). */
  gitEntries: string[];
  /** Toolchain folders, read-only at the same path. */
  toolchainDirs: string[];
  /** The shared package cache: writable while preparing, read-only for the tests. */
  cacheRoot: string | null;
  mode: 'prepare' | 'suite';
  programs: ApprovedProgram[];
  /** Size of /dev/shm. */
  tmpfsMb: number;
  /** Working folder inside the checkout. */
  cwd: string;
}

/** What may never be bound (or contain a bound path, or be inside one). */
export interface BoxForbidden {
  realHome: string;
  /** The runner's data dir; only `allowedInData` below it may be bound. */
  dataDir: string;
  /** Paths under the data dir that may be bound: the shared cache, the clone git dirs, the job folder. */
  allowedInData: string[];
  /** Agent homes, vaults, the merge-check socket folder, ... */
  extra: string[];
}

const SYSTEM_DIRS = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];

const isLink = (p: string, lstat: typeof lstatSync) => {
  try {
    return lstat(p).isSymbolicLink();
  } catch {
    return null; // missing
  }
};

const inside = (p: string, dir: string) => {
  const r = relative(dir, p);
  return r === '' || (!r.startsWith('..') && !r.startsWith(sep) && r !== '..');
};

/** The bwrap arguments (before `--`). Pure apart from `lstat` of the system folders. */
export function boxArgs(spec: BoxSpec, lstat: typeof lstatSync = lstatSync): string[] {
  const a: string[] = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--hostname',
    'merge-check',
    '--ro-bind',
    '/usr',
    '/usr',
  ];
  for (const d of SYSTEM_DIRS) {
    const l = isLink(d, lstat);
    if (l === null) continue;
    // usr-merged hosts: /bin -> usr/bin
    if (l) a.push('--symlink', `usr${d}`, d);
    else a.push('--ro-bind', d, d);
  }
  a.push(
    '--ro-bind',
    '/etc',
    '/etc',
    '--ro-bind',
    '/sys',
    '/sys',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--size',
    String(Math.max(1, Math.floor(spec.tmpfsMb)) * 1024 * 1024),
    '--tmpfs',
    '/dev/shm',
    '--tmpfs',
    '/run',
    '--tmpfs',
    '/var',
    '--dir',
    '/var/tmp',
    '--bind',
    join(spec.boxDir, 'tmp'),
    '/tmp',
    '--bind',
    spec.checkout,
    spec.checkout,
  );
  for (const e of spec.gitEntries) a.push('--ro-bind', e, e);
  for (const d of spec.toolchainDirs) a.push('--ro-bind', d, d);
  if (spec.cacheRoot)
    a.push(spec.mode === 'prepare' ? '--bind' : '--ro-bind', spec.cacheRoot, spec.cacheRoot);
  for (const p of spec.programs) for (const d of p.dirs) a.push('--ro-bind', d, d);
  a.push('--ro-bind', join(spec.boxDir, 'bin'), BOX_BIN, '--chdir', resolve(spec.checkout, spec.cwd));
  return a;
}

/** Every host path the box binds. */
export function boundPaths(spec: BoxSpec): string[] {
  return [
    join(spec.boxDir, 'tmp'),
    join(spec.boxDir, 'bin'),
    spec.checkout,
    ...spec.gitEntries,
    ...spec.toolchainDirs,
    ...(spec.cacheRoot ? [spec.cacheRoot] : []),
    ...spec.programs.flatMap((p) => p.dirs),
  ].map((p) => resolve(p));
}

/**
 * Why the box may not bind this host path (a credential folder of the real home or a folder holding one, the real home or
 * a folder holding it, an extra forbidden folder, the runner data dir outside the allowed folders); null when it may.
 */
export function boxBindRefusal(path: string, f: BoxForbidden): string | null {
  const p = resolve(path);
  if (p === '/') return 'the box would show the whole file system';
  const home = resolve(f.realHome);
  const data = resolve(f.dataDir);
  for (const e of HOME_SECRET_ENTRIES) {
    const s = resolve(f.realHome, e);
    if (inside(p, s) || inside(s, p)) return `the box would show the credential folder ${s}`;
  }
  if (inside(home, p)) return `the box would show the home folder ${home}`;
  for (const x of f.extra.map((q) => resolve(q)))
    if (inside(p, x) || inside(x, p)) return `the box would show ${x}`;
  if (inside(data, p)) return `the box would show the runner data folder ${data}`;
  if (inside(p, data) && !f.allowedInData.some((ok) => inside(p, resolve(ok))))
    return `the box would show ${p} in the runner data folder`;
  return null;
}

/**
 * The toolchains as the box sees them: their bin and read folders bound read-only at the same path (only the existing
 * folders `boxBindRefusal` allows; a refused one is named in `refused`), the bin folders in front of PATH, their variables.
 */
export function boxToolchains(
  tc: { pathDirs: string[]; readDirs: string[]; env: Record<string, string> },
  f: BoxForbidden,
  exists: (p: string) => boolean = existsSync,
): { toolchainDirs: string[]; pathDirs: string[]; env: Record<string, string>; refused: string[] } {
  const refused: string[] = [];
  const ok = (d: string) => {
    if (!d || !exists(d)) return false;
    const why = boxBindRefusal(d, f);
    if (why && !refused.includes(d)) refused.push(d);
    return !why;
  };
  const toolchainDirs = [...tc.pathDirs, ...tc.readDirs]
    .map((d) => resolve(d))
    .filter((d, i, a) => a.indexOf(d) === i)
    .filter(ok);
  const pathDirs = tc.pathDirs.map((d) => resolve(d)).filter((d) => toolchainDirs.includes(d));
  return { toolchainDirs, pathDirs, env: { ...tc.env }, refused };
}

/**
 * The approved programs the box may bind: a program with a folder `boxBindRefusal` refuses (for example one installed
 * under a credential folder of the real home) is left out and named in `refused`, so it cannot stop every launch.
 */
export function boxPrograms(
  programs: ApprovedProgram[],
  f: BoxForbidden,
): { programs: ApprovedProgram[]; refused: string[] } {
  const refused: string[] = [];
  const kept = programs.filter((p) => {
    const bad = p.dirs.find((d) => boxBindRefusal(d, f));
    if (bad) refused.push(`${p.id} (${bad})`);
    return !bad;
  });
  return { programs: kept, refused };
}

/**
 * Refuses a box that would show a secret: a bound path equal to, inside or holding a credential folder of the real home,
 * the real home itself, the runner data dir (except the allowed folders), or an extra forbidden folder; a bound program
 * folder holding a secret-looking file. Throws with the reason.
 */
export function assertBoxSafe(
  spec: BoxSpec,
  f: BoxForbidden,
  readdir: (p: string) => string[] = (p) => readdirSync(p),
): void {
  for (const p of boundPaths(spec)) {
    const why = boxBindRefusal(p, f);
    if (why) throw new Error(why);
  }
  for (const p of spec.programs)
    for (const d of p.dirs) {
      let names: string[] = [];
      try {
        names = readdir(d);
      } catch {
        continue;
      }
      const bad = names.find((n) => isSecretFileName(n));
      if (bad) throw new Error(`the program folder ${d} holds ${bad}, which looks like a secret`);
    }
}

/** The environment inside the box (goes in over fd 3; never on the command line). */
export function boxEnv(o: {
  pathDirs: string[];
  /** The toolchains' variables (DOTNET_ROOT, ...); the cache, offline and box variables win over them. */
  toolchainEnv?: Record<string, string>;
  cacheEnv: Record<string, string>;
  offline: Record<string, string>;
  host: Record<string, string>;
  runId?: string;
}): Record<string, string> {
  const path = [BOX_BIN, ...o.pathDirs, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter((x, i, a) => x && a.indexOf(x) === i)
    .join(':');
  return {
    ...o.host,
    ...(o.toolchainEnv ?? {}),
    ...o.cacheEnv,
    ...o.offline,
    PATH: path,
    HOME: BOX_HOME,
    TMPDIR: '/tmp',
    AOM_TEST_TMP: BOX_TEST_ROOT,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
    ...(o.runId ? { AOM_TEST_RUN_ID: o.runId } : {}),
  };
}

/** Lays out `<job>/box`: an empty tmp with home and test root, and the program links. */
export function prepareBoxDir(boxDir: string, programs: ApprovedProgram[]): void {
  rmSync(boxDir, { recursive: true, force: true });
  for (const d of ['tmp/home', 'tmp/test-root', 'bin'])
    mkdirSync(join(boxDir, d), { recursive: true, mode: 0o700 });
  for (const p of programs)
    for (const l of p.links) {
      if (!/^[A-Za-z0-9._-]+$/.test(l.name)) continue;
      symlinkSync(l.target, join(boxDir, 'bin', l.name));
    }
}

/**
 * The launch of one command in the box: `sh` puts itself into the job cgroup, then execs bwrap (env over fd 3), which
 * runs the bridge for the declared services (when any) and then the command. The forwarders' sockets live in the box's
 * /tmp (`/tmp/svc/<port>.sock` inside).
 */
export async function boxLaunch(o: {
  spec: BoxSpec;
  forbidden: BoxForbidden;
  env: Record<string, string>;
  argv: string[];
  services: ReadonlyArray<{ name: string; host: string; port: number }>;
  /** Wraps the argv so the process enters the job cgroup first. */
  wrap: (argv: string[]) => string[];
  bwrap?: string;
  startForwards?: typeof startServiceForwards;
}): Promise<CheckLaunch> {
  assertBoxSafe(o.spec, o.forbidden);
  let argv = o.argv;
  let forwards: ServiceForwards | undefined;
  if (o.services.length) {
    forwards = await (o.startForwards ?? startServiceForwards)(
      join(o.spec.boxDir, 'tmp'),
      o.services,
      '/tmp',
    );
    if (forwards.forwards.length)
      argv = ['bash', '-c', CHECK_BRIDGE_SCRIPT, 'aom-check-bridge', forwards.spec, ...argv];
    else {
      forwards.close();
      forwards = undefined;
    }
  }
  let fdArgs: string[];
  try {
    fdArgs = sandboxEnvArgs(o.env);
  } catch (err) {
    forwards?.close();
    throw err;
  }
  const full = o.wrap([o.bwrap ?? '/usr/bin/bwrap', '--args', '3', ...boxArgs(o.spec), '--', ...argv]);
  return {
    cmd: full[0] as string,
    args: full.slice(1),
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    fdArgs,
    sandbox: 'sandboxed',
    ...(forwards ? { forwards } : {}),
  };
}
