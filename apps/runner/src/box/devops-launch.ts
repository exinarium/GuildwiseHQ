import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { sandboxMissing } from '../adapters/claude-policy.ts';
import { probeDevopsBox, probeHarnessSandbox } from '../adapters/harness-session.ts';
import type { DevopsGuardInput, ShiftStartInput, ToolchainWrite } from '../adapters/types.ts';
import { classifyCommand, deleteRootsFor, type GuardConfig, grantFolder, realBase } from '../devops/guard.ts';
import { captureSignInEnv, movedSignInDirs, ownerSignInDirs } from '../devops/home-secrets.ts';
import { guardGitHubLimit } from '../forge/repo-limit.ts';
import type { RunnerPaths } from '../paths.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import { guardShellPaths, realShellPath } from '../sandbox/harness-sandbox.ts';
import { selfCommand } from '../shims.ts';
import { detectionRoots } from '../toolchain/registry.ts';
import { accountHome } from '../toolchain/user-install.ts';
import { probeBwrap } from './bwrap.ts';
import { type DockerProxy, startDockerProxy } from './docker-proxy.ts';
import {
  type GrantContext,
  type NeverListContext,
  type OpenedFolder,
  openCheckedFolder,
  openGrantFolder,
} from './folder-check.ts';
import { recordGrantFolder } from './grant-record.ts';
import { addToolchainWriter, removeToolchainWriter, TreePins } from './tool-box.ts';

/**
 * The DevOps safety box's runtime-neutral pieces (the runner builds the box; any CLI runs in it). Claude Code keeps its own
 * launch and calls these; the harness runtimes (opencode) launch their CLI in the same box with them. None of them reads or
 * writes a runtime's own settings: the box, the fd grants and the grant record hold the guarantees.
 */

/** A write grant folder the box binds by its checked fd. */
export type OpenedGrant = OpenedFolder & { writable: boolean };

/** The grant folders a box opened: once (re-derived from approved commands), Always, refused, and the ones that existed. */
export interface OpenedGrants {
  once: OpenedGrant[];
  always: OpenedGrant[];
  refused: Array<{ g: string; reason: string }>;
  existed: string[];
}

/**
 * Why the DevOps box cannot start on this computer (Linux: bubblewrap 0.8+, the harness sandbox's self-test, the box
 * itself with its read-only root), or null. The same probe sequence as Claude Code's `boxMissing` before its model check.
 */
export function devopsBoxProbe(platform?: NodeJS.Platform, pathVar?: string): string | null {
  const missing = sandboxMissing(platform, pathVar);
  if (missing) return missing;
  const bw = probeBwrap();
  if (!bw.ok) return bw.reason;
  const hs = probeHarnessSandbox(platform);
  if (!hs.ok) return hs.reason;
  const db = probeDevopsBox(platform);
  if (!db.ok) return db.reason;
  return null;
}

const isRegularFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * GWP-519: why the DevOps guard shell cannot be put in front of the box's bash on this computer (fail closed), or null. The
 * same facts the outer launch needs: a bash the shim can cover, the real bash it runs, and the runner's `aom` command it calls.
 */
export function devopsGuardShellProbe(
  facts: { covered: () => string[]; realShell: () => string; aom: () => string[] } = {
    covered: guardShellPaths,
    realShell: realShellPath,
    aom: () => selfCommand('aom'),
  },
): string | null {
  if (!facts.covered().length) return 'no bash on this computer that the guard shell can cover';
  const real = facts.realShell();
  if (real === '/bin/sh' || !isRegularFile(real)) return 'the real bash the guard shell runs is missing';
  const aom = facts.aom();
  // the node binary and the script (from source the words between are node's import flags)
  const [node, script] = [aom[0], aom.at(-1)];
  if (!node || !script || !isRegularFile(node) || !isRegularFile(script))
    return "the runner's aom command the guard shell calls is missing";
  return null;
}

/**
 * gate-fixes-3: every spelling of a path under the account home the guard may see: as given (passwd home), its real path,
 * and under the home the guard resolves `~` with.
 */
export function pathSpellings(p: string, realHome: string): string[] {
  const out = new Set([resolve(p)]);
  try {
    out.add(realpathSync(p));
  } catch {
    /* not there yet */
  }
  const rel = relative(accountHome(), p);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out.add(join(realHome, rel));
  return [...out];
}

/**
 * gate-fixes-5 (S7): folders outside the home folder a write grant never opens: the real node prefix and the runner's
 * own install (both spellings).
 */
export function devopsGrantExtraDeny(): string[] {
  const out = new Set<string>();
  try {
    out.add(dirname(dirname(realpathSync(process.execPath))));
  } catch {
    /* no node path */
  }
  const script = selfCommand('aom').at(-1);
  if (script) {
    const d = dirname(script);
    // a source checkout runs src/aom/aom-cli.ts: its install is the package folder
    out.add(d.endsWith(`${'/'}src${'/'}aom`) ? dirname(dirname(d)) : d);
  }
  return [...out].flatMap((p) => [p, realBase(p)]).filter((p, i, a) => a.indexOf(p) === i);
}

/**
 * gate-fixes-5 (F1): the box's write grant folders, opened by checked fd (Linux):
 * (a) Allow once: re-derived from the shift's approved commands by the guard itself (never a path from the server);
 * (b) Always: the narrowed `allowedPaths`.
 * Each one passes `openGrantFolder` (the ceiling, the deny lists, the plan's own folders, no link, own, not writable by
 * others, no git) and is made if missing. Parents first, nested duplicates dropped, at most `MAX_GRANTS`. Each folder is
 * recorded (`recordGrantFolder` under `runnerRoot`) before the box can write it; one that cannot be recorded is not opened.
 */
export function openBoxGrants(
  input: Pick<ShiftStartInput, 'devopsGuard' | 'cwd' | 'onceWriteFolders'>,
  cfg: GuardConfig | undefined,
  ctx: GrantContext,
  alwaysPaths: readonly string[],
  runnerRoot: string | undefined,
): OpenedGrants {
  const MAX_GRANTS = 16;
  const once: string[] = [];
  const derive: GuardConfig | undefined = cfg
    ? { ...cfg, approvedCommands: [], writeRoots: [...(cfg.writeRoots ?? [])] }
    : undefined;
  for (const c of derive ? (input.devopsGuard?.approvedCommands ?? []) : []) {
    if (!derive) break;
    for (let i = 0; i < 8; i++) {
      let v: ReturnType<typeof classifyCommand>;
      try {
        v = classifyCommand(c, derive, input.cwd, {});
      } catch {
        break;
      }
      if (v.decision !== 'refused' || v.rule !== 'paths' || !v.target) break;
      const g = grantFolder(v.target, !!v.targetIsDir);
      if (once.includes(g)) break;
      once.push(g);
      derive.writeRoots?.push(g);
    }
  }
  // p3 card 8: the `--write` folders of a locally approved outside run (outer box only: `cfg` is its guard config)
  for (const w of cfg ? (input.onceWriteFolders ?? []) : []) {
    if (!isAbsolute(w)) continue;
    const g = resolve(w);
    if (!once.includes(g)) once.push(g);
  }
  const always = alwaysPaths.filter((p) => isAbsolute(p)).map((p) => resolve(p));
  const inside = (c: string, p: string) => c === p || c.startsWith(`${p}/`);
  const all = [...new Set([...always, ...once])].sort((a, b) => a.length - b.length);
  const picked: string[] = [];
  for (const g of all) if (!picked.some((p) => inside(g, p))) picked.push(g);
  const out: OpenedGrants = { once: [], always: [], refused: [], existed: [] };
  for (const [i, g] of picked.entries()) {
    if (i >= MAX_GRANTS) {
      out.refused.push({ g, reason: `more than ${MAX_GRANTS} folders in one request` });
      continue;
    }
    const existed = existsSync(g);
    const r = openGrantFolder(g, ctx);
    if (!r.ok) {
      out.refused.push({ g, reason: r.reason });
      process.stderr.write(`WARN DevOps box: ${r.reason}\n`);
      continue;
    }
    // review 22-3: recorded before the box can write it; a folder that cannot be recorded is not opened
    if (runnerRoot) {
      try {
        recordGrantFolder(runnerRoot, r.folder.real);
      } catch (err) {
        r.folder.close();
        out.refused.push({ g, reason: `could not record the folder (${String(err)})` });
        continue;
      }
    }
    if (existed) out.existed.push(g);
    // an Always folder covering a once folder makes it Always
    (always.some((a) => inside(g, a) || inside(a, g)) ? out.always : out.once).push({
      ...r.folder,
      writable: true,
    });
  }
  return out;
}

/** The folder of the per-session DevOps guard files inside an agent's config dir. */
export const GUARD_DIR = 'devops-guard';
/** Guard files older than this are removed when a new one is written (a running session has a fresh file). */
const GUARD_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The guard file of one session: no two sessions of an agent share one (`kind` is 'shift' or 'chat'). */
export function guardFileFor(configDir: string, kind: 'shift' | 'chat', sessionRef: string): string {
  const safe = /^[A-Za-z0-9-]{1,80}$/.test(sessionRef)
    ? sessionRef
    : createHash('sha256').update(sessionRef).digest('hex').slice(0, 32);
  return join(configDir, GUARD_DIR, `${kind}-${safe}.json`);
}

/** Removes guard files (and the legacy shared `devops-guard.json`) that are over a day old. Never throws. */
export function pruneGuardFiles(configDir: string, now: number = Date.now()): void {
  const old = (f: string): boolean => {
    try {
      return now - statSync(f).mtimeMs > GUARD_FILE_MAX_AGE_MS;
    } catch {
      return false;
    }
  };
  try {
    const legacy = join(configDir, 'devops-guard.json');
    if (old(legacy)) rmSync(legacy, { force: true });
    const folder = join(configDir, GUARD_DIR);
    for (const name of readdirSync(folder)) {
      const f = join(folder, name);
      if (name.endsWith('.json') && old(f)) rmSync(f, { force: true });
    }
  } catch {
    // a prune that fails must not stop a start
  }
}

/** Writes a session's guard configuration into its config dir (pruning old files) and returns the file's path. */
export function writeDevopsGuardFile(configDir: string, cfg: GuardConfig, kind: 'shift' | 'chat'): string {
  const file = guardFileFor(configDir, kind, cfg.sessionRef);
  pruneGuardFiles(configDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** The DevOps guard's configuration for one session, the same for every runtime (pure: nothing is written). */
export function devopsGuardConfig(o: {
  paths: Pick<RunnerPaths, 'root' | 'worktrees' | 'logs'> | undefined;
  realHome: string;
  guard: DevopsGuardInput | undefined;
  kind: 'shift' | 'chat';
  sandbox?: { home: string; scratch: string; tmp: string };
  /**
   * gate-fixes-1 F3: how this session reaches Docker. `outer`: the runner-built outer box, where Docker exists only as the
   * gatekeeper's socket (`docker`: it starts) and only the switch opens it. `none`: a DevOps request session outside any
   * box (the backend-model fallback), which never gets Docker. Absent: as before.
   */
  dockerRoute?: { kind: 'outer'; docker: boolean } | { kind: 'none' };
  /** gate-fixes-3 (c): the toolchain write the outer box really got (its fds opened), else absent. */
  toolchainWrite?: ToolchainWrite | null;
  /** gate-fixes-5: the outer box's write grants (opened Always folders join `writeRoots`) and the guard's `pathGrant`. */
  grants?: { dirs: string[]; pathGrant: NonNullable<GuardConfig['pathGrant']> };
  /** Owner-chosen sign-in folders (Claude, Codex and Gemini account folders from the configuration). */
  signInDirs?: string[];
}): GuardConfig | undefined {
  const { paths, guard, sandbox, dockerRoute, toolchainWrite, grants, kind } = o;
  if (!guard || !paths) return undefined;
  const spellings = (p: string) => pathSpellings(p, o.realHome);
  // the guard's Docker bit can only lower the access: it is on only where a socket will be there
  const access = guard.access
    ? {
        ...guard.access,
        allowDocker:
          guard.access.allowDocker &&
          (dockerRoute === undefined || (dockerRoute.kind === 'outer' && dockerRoute.docker)),
      }
    : undefined;
  // T10: where the session writes without the paths switch; with installs on, also the toolchain folders
  const writeRoots = [
    ...(sandbox ? [sandbox.home, sandbox.scratch, sandbox.tmp] : []),
    tmpdir(),
    '/tmp',
    '/var/tmp',
    // gate-fixes-3 (N3): the outer box never binds the detection roots writable, so its guard does not offer them
    ...(guard.access?.allowInstall && dockerRoute?.kind !== 'outer' ? detectionRoots(o.realHome) : []),
    ...(toolchainWrite ? spellings(toolchainWrite.dir) : []),
    // gate-fixes-6: every folder the box opened read-write, once or Always (the fds of the bind plan, nothing else)
    ...(grants?.dirs ?? []).flatMap((g) => spellings(g)),
  ];
  const githubLimit = guardGitHubLimit();
  const cfg: GuardConfig = {
    sessionRef: guard.sessionRef,
    kind,
    deleteRoots: deleteRootsFor(paths.root),
    home: o.realHome,
    protectedBranches: guard.protectedBranches ?? [],
    approvedCommands: guard.approvedCommands ?? [],
    ...(guard.readOnlyScan ? { readOnlyScan: true } : {}),
    ...(guard.readOnlyScan && sandbox ? { scratch: sandbox.scratch } : {}),
    ...(guard.shiftKind ? { shiftKind: guard.shiftKind } : {}),
    frozenBranches: guard.frozenBranches ?? [],
    ...(guard.noPush ? { noPush: true } : {}),
    ...(guard.appRepos?.length ? { appRepos: guard.appRepos } : {}),
    ...(guard.identityEmail ? { identityEmail: guard.identityEmail } : {}),
    // GWP-247: the hook runs in its own process, so it gets where the team may work on GitHub from here
    ...(githubLimit ? { githubLimit } : {}),
    // uat-runner-fixes-3 finding 2: never a write or commit in a card worktree (runner configuration, not the prompt)
    cardWorktreesRoot: paths.worktrees,
    ...(guard.installScriptsOff ? { installScriptsOff: true } : {}),
    // T2: the shell never touches the local approval settings, and runs only the read-only runner CLI verbs
    policyRoot: localPolicyDir(),
    ...(access ? { access, writeRoots } : {}),
    ...(dockerRoute?.kind === 'outer' ? { dockerSwitchOnly: true } : {}),
    ...(guard.dockerUnavailable ? { dockerUnavailable: guard.dockerUnavailable } : {}),
    ...(toolchainWrite
      ? {
          toolchainWrite: {
            roots: spellings(toolchainWrite.root),
            dirs: spellings(toolchainWrite.dir),
            pinned: toolchainWrite.pinned.flatMap((p) => spellings(p)),
          },
        }
      : {}),
    secretRoots: ['secrets', 'keys', 'config.json'].map((d) => join(paths.root ?? '', d)),
    // sign-in folders moved by the runner's own variables (never the hook's environment) and the owner-chosen account folders
    signInDirs: [
      ...new Set([
        ...movedSignInDirs(o.realHome, captureSignInEnv()),
        ...ownerSignInDirs(),
        ...(o.signInDirs ?? []),
      ]),
    ],
    auditFile: join(paths.logs, 'devops-audit.jsonl'),
    ...(grants
      ? {
          pathGrant: {
            ...grants.pathGrant,
            ...(grants.dirs.length ? { granted: grants.dirs.flatMap((g) => spellings(g)) } : {}),
          },
        }
      : {}),
  };
  return cfg;
}

/** gate-fixes-5: the runner's lines on the write grants, added to the session's instructions. */
export function boxGrantLines(
  g: OpenedGrants | undefined,
  boxHome: string,
  realHome: string,
  unavailable?: string,
): string {
  const lines: string[] = [
    `- In this box \`~\` and $HOME are your private box home (${boxHome}), not ${realHome}: write outside the box only by the full path, and never report a write through \`~\` as done. /tmp is private to this shift and does not persist (it is gone when the shift ends); /var/tmp cannot be written here. Everything outside the folders listed here is read-only.`,
  ];
  if (unavailable)
    lines.push(`- Writing outside the box: ${unavailable}; such writes fail, never report them as done.`);
  for (const f of [...(g?.always ?? []), ...(g?.once ?? [])])
    lines.push(`- On the real disk for this request: ${f.real} (write it by its full path).`);
  for (const r of g?.refused ?? [])
    lines.push(`- Not opened: ${r.g}: ${r.reason}. Writes there fail; never report them as done.`);
  for (const e of g?.existed ?? []) lines.push(`- ${e} exists already: use \`mkdir -p\`, not \`mkdir\`.`);
  return `\n\n## Writing on this computer (from the runner)\n${lines.join('\n')}\n`;
}

/** The card worktrees (`worktrees/<project>/<card>`): the roots a container may bind as a whole. */
export function cardWorktreeRoots(worktrees: string): string[] {
  const out: string[] = [];
  try {
    for (const p of readdirSync(worktrees, { withFileTypes: true }))
      if (p.isDirectory())
        for (const c of readdirSync(join(worktrees, p.name), { withFileTypes: true }))
          if (c.isDirectory()) out.push(join(worktrees, p.name, c.name));
  } catch {
    // no worktrees yet
  }
  return out;
}

/**
 * gate-fixes-3 (c, B1, S4, S6): the outer box's toolchain write, Linux only. Makes `<tcRoot>` (recursively) and
 * `<tcRoot>/devops` (never recursively), checks both are real folders owned by this account and not group- or
 * other-writable, and opens by checked fd, in bind order:
 * 1. `devops` read-write;
 * 2. each `devops/<tool>` that holds a pinned version, read-write on itself (a mount point: it cannot be renamed);
 * 3. each pinned `devops/<tool>/<version>` read-only (a mount point: it cannot be renamed, deleted or written).
 * Any refusal drops the whole grant (fail closed) and returns null.
 */
function openToolchainWrite(
  tw: ToolchainWrite,
  nl: NeverListContext,
): { write: ToolchainWrite; folders: Array<OpenedFolder & { writable: boolean }> } | null {
  const folders: Array<OpenedFolder & { writable: boolean }> = [];
  const fail = (why: string): null => {
    for (const f of folders.splice(0)) f.close();
    process.stderr.write(`WARN DevOps box: no write in the tool folder: ${why}\n`);
    return null;
  };
  const uid = process.geteuid?.();
  const checkDir = (p: string): string | null => {
    try {
      const st = lstatSync(p);
      if (!st.isDirectory()) return `${p} is not a real folder`;
      if (uid !== undefined && st.uid !== uid) return `${p} belongs to another account`;
      if ((st.mode & 0o022) !== 0) return `${p} is writable by others`;
      return null;
    } catch {
      return `${p} cannot be checked`;
    }
  };
  try {
    mkdirSync(tw.root, { recursive: true, mode: 0o700 });
    try {
      mkdirSync(tw.dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  } catch (err) {
    return fail(String(err));
  }
  const why = checkDir(tw.root) ?? checkDir(tw.dir);
  if (why) return fail(why);
  let realRoot: string;
  try {
    realRoot = realpathSync(tw.root);
  } catch {
    return fail(`${tw.root} cannot be resolved`);
  }
  const open = (p: string, writable: boolean): string | null => {
    const want = join(realRoot, relative(tw.root, p));
    const bad = checkDir(p);
    if (bad) return bad;
    const r = openCheckedFolder(p, [realRoot], nl);
    if (!r.ok) return r.reason;
    if (r.folder.real !== want) {
      r.folder.close();
      return `${p} is really ${r.folder.real}`;
    }
    folders.push({ ...r.folder, writable });
    return null;
  };
  const pinned = [...new Set(tw.pinned.map((p) => resolve(p)))].filter(
    (p) => dirname(dirname(p)) === resolve(tw.dir),
  );
  const tools = [...new Set(pinned.map((p) => dirname(p)))];
  const firstErr =
    open(tw.dir, true) ??
    tools.reduce<string | null>((e, t) => e ?? (existsSync(t) ? open(t, true) : null), null) ??
    pinned.reduce<string | null>((e, p) => e ?? (existsSync(p) ? open(p, false) : null), null);
  if (firstErr) return fail(firstErr);
  return { write: { ...tw, pinned }, folders };
}

/** gate-fixes-3 (c, B1, S4, S6): the outer box's toolchain write that really opened. */
export interface OpenedToolchainWrite {
  /** The write the guard gets, with the pinned list read fresh under the writer entry. */
  write: ToolchainWrite;
  /** In bind order: `devops` read-write, each `devops/<tool>` read-write, each pinned version read-only. */
  folders: Array<OpenedFolder & { writable: boolean }>;
  /** Removes the writer entry (idempotent). The fds are closed by whoever holds `folders`. */
  release(): void;
}

/**
 * gate-fixes-3 (B1, REVIEW B-1): the outer box's toolchain write, Linux only. The writer entry FIRST, then `afterWriter`
 * (a test hook), then the pinned subroots read fresh, then the checked fds. Under the writer lock, `toolchain approve`
 * either sees this entry and refuses, or pinned before it and that pin is read here (read-only). Any failure closes what
 * was opened, removes the writer entry, warns and returns null: the run goes on without the write (fail closed).
 */
export function openOuterToolchainWrite(
  tw: ToolchainWrite | null | undefined,
  o: {
    platform: NodeJS.Platform;
    shiftId: string;
    policyDir: string;
    nl: NeverListContext;
    afterWriter?: () => void;
  },
): OpenedToolchainWrite | null {
  if (!tw || o.platform !== 'linux') return null;
  let writerAdded = false;
  const release = () => {
    if (!writerAdded) return;
    writerAdded = false;
    try {
      removeToolchainWriter(o.policyDir, o.shiftId);
    } catch {
      /* cleared at the next runner start */
    }
  };
  let opened: ReturnType<typeof openToolchainWrite> = null;
  try {
    addToolchainWriter(o.policyDir, o.shiftId);
    writerAdded = true;
    o.afterWriter?.();
    const pinned = new TreePins(o.policyDir, () => {}, { toolchainsRoot: tw.root }).pinnedSubroots();
    opened = openToolchainWrite({ ...tw, pinned }, o.nl);
  } catch (err) {
    process.stderr.write(`WARN DevOps box: no write in the tool folder: ${String(err)}\n`);
    opened = null;
  }
  if (!opened) {
    release();
    return null;
  }
  return { ...opened, release };
}

/** R4-B2: Docker for an outer box, only through the gatekeeper; its socket sits in a runner-owned folder. */
export interface BoxDockerGate {
  proxy: DockerProxy;
  /** The folder holding the socket: bound read-only in the box. */
  dir: string;
  socket: string;
  /** The box's only way to Docker. */
  env: { DOCKER_HOST: string };
  /** Stops the gatekeeper and removes its folder (idempotent). */
  close(): Promise<void>;
}

/**
 * R4-B2: starts the Docker gatekeeper of an outer box (Linux): a runner-owned folder `aom-dk-*` (0755) holding its socket,
 * containers may bind the request folder and, read-only (REVIEW S5), the card worktrees; each container is labelled with
 * the owner. A throw removes the folder and rethrows.
 */
export async function startBoxDockerGate(
  gate: NonNullable<ShiftStartInput['dockerGate']>,
  o: { cwd: string; worktrees: string },
): Promise<BoxDockerGate> {
  const gdir = mkdtempSync(join(tmpdir(), 'aom-dk-'));
  chmodSync(gdir, 0o755);
  const socket = join(gdir, 'docker.sock');
  const bindRoots = [o.cwd];
  // REVIEW S5: a card worktree is only ever bound read-only into a container
  const roBindRoots = cardWorktreeRoots(o.worktrees);
  let proxy: DockerProxy;
  try {
    proxy = await startDockerProxy({
      socketPath: socket,
      upstream: gate.upstream,
      policy: {
        instance: gate.instance,
        bindRoots,
        roBindRoots,
        containerEgress: gate.containerEgress,
        ...(gate.owner ? { owner: gate.owner } : {}),
      },
    });
  } catch (err) {
    rmSync(gdir, { recursive: true, force: true });
    throw err;
  }
  let closed = false;
  return {
    proxy,
    dir: gdir,
    socket,
    env: { DOCKER_HOST: `unix://${socket}` },
    close: async () => {
      if (closed) return;
      closed = true;
      await proxy.close().catch(() => undefined);
      rmSync(gdir, { recursive: true, force: true });
    },
  };
}

/** GWP-566: what release prep may write in its box, for the box instructions and the guard's grant text. */
export const PREP_WRITE_TEXT =
  'release prep writes only its task files in its working directory; do not commit or push: the runner commits your files after `aom prep done`';

/**
 * GWP-566: why a Claude Code release prep cannot run in the macOS box yet: its Seatbelt profile has no release-prep
 * narrowing (git credentials readable, the worktree's `.git` pointer writable). The route refuses it before any yes.
 */
export const PREP_MAC_TEXT =
  "release prep runs only in the runner's safety box on Linux and WSL2 for now: the macOS box cannot narrow itself for it yet";

/** GWP-566: a DevOps agent's release-prep shift (it runs only in the outer box narrowed for it). */
export const isDevopsPrep = (input: Pick<ShiftStartInput, 'kind' | 'agent'>): boolean =>
  input.kind === 'release_prep' && !!input.agent.isDevops;

/**
 * GWP-566: why this release-prep start cannot get the narrowed outer box, or null. Every adapter asks it before it opens a
 * folder, a gatekeeper or a guard file, so a release prep never runs outside the box or with the outer box's extras.
 */
export function releasePrepBoxProblem(input: ShiftStartInput): string | null {
  const prep = input.releasePrepBox;
  if (!prep || !input.boxRequestId) return "release prep runs only in the runner's safety box";
  if (
    input.devopsBox ||
    input.dockerGate ||
    input.toolchainWrite ||
    input.outerEgress ||
    input.onceWriteFolders?.length ||
    input.alwaysWriteFolders?.length ||
    input.ceilingRoots?.length
  )
    return 'release prep gets no grants, no Docker, no tool folder and no network in the safety box';
  if (resolve(input.cwd) !== resolve(prep.worktree))
    return "release prep's working folder is not its release work";
  return null;
}
