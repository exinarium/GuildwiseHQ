import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { cleanEmptyRefs, git } from '../git/git.ts';
import { type JournalEntry, journalValue, normalizeConfigKey } from '../git/ref-journal.ts';

/**
 * GWP-358: the repository snapshot of a read-only shift and what undoes a change to it. A read-only role must leave the
 * shared repository (refs, config, hooks, info) and its own worktree pointer exactly as they were. With the sandbox off
 * nothing stops a write, so this is the second layer: it snapshots at the start, compares by value at the end and puts back
 * what differs, failing closed.
 *
 * Every read and write goes to the repository the runner pinned at the start (`pinRepo`, from the clone the runner owns),
 * never through the worktree's `.git` file: an agent that repoints that file would otherwise show the guard a repository
 * of its own making (the fourth gap).
 */

/** Largest file whose content is kept for a restore; a bigger one only has its hash and cannot be put back (fail closed). */
export const BLOB_MAX = 1024 * 1024;

export class PinError extends Error {}
export class RestoreError extends Error {
  /**
   * What was still wrong when the restore failed: the only items a later retry may touch. Undefined when even that could
   * not be read (the quarantine is then lifted by hand only).
   */
  pending?: PendingItem[];
}

/**
 * One item a failed restore left wrong: its snapshot value (`expected`) and the value it had when the restore failed
 * (`bad`). A retry puts back only these, and only while an item is still at `bad` (compare-and-swap): whatever moved
 * since (a sibling builder's commit, a runner sync, the owner) is left alone, and an item that moved again keeps the
 * quarantine.
 */
export type PendingItem =
  | { kind: 'ref'; name: string; expected?: string; bad?: string }
  | { kind: 'packed'; name: string; expected?: string; bad: string }
  | { kind: 'head'; name: 'HEAD'; expected: string; bad: string }
  | { kind: 'file'; name: string; expected: FileEntry; bad: FileEntry };

export interface FileEntry {
  kind: 'file' | 'link' | 'dir' | 'missing';
  mode?: number;
  sha256?: string;
  size?: number;
  target?: string;
  /** content, only for a file of at most BLOB_MAX bytes */
  content?: Buffer;
}

export interface PinnedRepo {
  worktree: string;
  /** the shared git dir of the runner's own clone */
  commonDir: string;
  /** `<commonDir>/worktrees/<name>`, the worktree's administrative folder */
  adminDir: string;
  /** the worktree's `.git` file as it was */
  dotGit: FileEntry;
}

export interface RefState {
  /** effective value of every ref except refs/remotes and the card branch */
  refs: Record<string, string>;
  packed: Record<string, string>;
  /** the main checkout's HEAD file: `ref: refs/heads/x` or a sha */
  head: string;
  /**
   * GWP-538: branches that are HEAD of another linked worktree of the clone (not the pinned one). Optional: a snapshot
   * stored by an older runner has none.
   */
  checkedOut?: string[];
}

export type FileCategory = 'pointer' | 'config' | 'hooks' | 'info';

export interface RepoState {
  refs: RefState;
  files: Record<string, FileEntry>;
  /** parsed config keys per config file path: `key=value` lines */
  config: Record<string, string[] | null>;
}

export interface RepoSnapshot {
  pin: PinnedRepo;
  takenAtMs: number;
  state: RepoState;
  /** folders that held hooks at the start: `<common>/hooks` and a configured `core.hooksPath` */
  hookDirs: string[];
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export function readEntry(path: string): FileEntry {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { kind: 'missing' };
  }
  const mode = st.mode & 0o7777;
  if (st.isSymbolicLink()) {
    let target = '';
    try {
      target = readlinkSync(path);
    } catch {
      /* unreadable link: compared by kind only */
    }
    return { kind: 'link', mode, target };
  }
  if (st.isDirectory()) return { kind: 'dir', mode };
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return { kind: 'file', mode, sha256: 'unreadable', size: st.size };
  }
  return {
    kind: 'file',
    mode,
    sha256: sha256(buf),
    size: buf.length,
    ...(buf.length <= BLOB_MAX ? { content: buf } : {}),
  };
}

const sameEntry = (a: FileEntry, b: FileEntry): boolean =>
  a.kind === b.kind &&
  (a.kind === 'missing' ||
    a.kind === 'dir' ||
    (a.kind === 'link' ? a.target === b.target : a.sha256 === b.sha256 && a.mode === b.mode));

/**
 * GWP-725: what a restore of this runner process wrote back, per file path (`HEAD:<commonDir>` for the main checkout's
 * HEAD). Two read-only shifts of one clone may overlap: the later one's snapshot can hold a value the earlier one's agent
 * wrote illegally. Once the earlier shift's restore put it back, that restored value is the later shift's baseline, so
 * the later restore never writes the bad value back. In memory only (a restarted runner compares with the snapshot).
 */
const restoredByRunner = new Map<string, { at: number; entry?: FileEntry; head?: string }>();
const RESTORED_MAX = 2000;

/** Records a value a restore wrote (a file entry, or the main checkout's HEAD text). */
export function noteRunnerRestore(
  key: string,
  v: { entry?: FileEntry; head?: string },
  now = Date.now(),
): void {
  restoredByRunner.delete(key);
  restoredByRunner.set(key, { at: now, ...v });
  while (restoredByRunner.size > RESTORED_MAX) {
    const oldest = restoredByRunner.keys().next().value;
    if (oldest === undefined) break;
    restoredByRunner.delete(oldest);
  }
}

/** For tests: forgets every recorded restore. */
export function clearRunnerRestores(): void {
  restoredByRunner.clear();
}

const restoredSince = (key: string, sinceMs: number) => {
  const r = restoredByRunner.get(key);
  return r && r.at >= sinceMs - 2000 ? r : undefined;
};

const headKey = (pin: PinnedRepo): string => `HEAD:${pin.commonDir}`;

/** What a file is compared with and put back to: the runner's own restore since the snapshot, else the snapshot. */
const baselineFile = (snap: RepoSnapshot, p: string): FileEntry =>
  restoredSince(p, snap.takenAtMs)?.entry ?? snap.state.files[p] ?? { kind: 'missing' };

const restoredFile = (snap: RepoSnapshot, p: string): boolean => !!restoredSince(p, snap.takenAtMs)?.entry;

/** The same for the main checkout's HEAD. */
const baselineHead = (snap: RepoSnapshot): string =>
  restoredSince(headKey(snap.pin), snap.takenAtMs)?.head ?? snap.state.refs.head;

/**
 * GWP-725: a path in the admin folder of another linked worktree (`<common>/worktrees/<name>/...`) whose whole admin
 * folder is gone: that worktree was removed (another shift's end, or a leftover clean-up); nothing there to put back.
 */
function inRemovedSiblingAdmin(pin: PinnedRepo, p: string): boolean {
  const root = join(pin.commonDir, 'worktrees');
  if (!p.startsWith(`${root}/`)) return false;
  const name = p.slice(root.length + 1).split('/')[0];
  if (!name) return false;
  const dir = join(root, name);
  if (dir === pin.adminDir || real(dir) === pin.adminDir) return false;
  return readEntry(dir).kind === 'missing';
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};

/** What `<worktree>/.git` should say for this admin folder. */
const gitFileText = (adminDir: string): string => `gitdir: ${adminDir}`;

/**
 * Fixes where the worktree's git really is, from the clone the runner owns, and checks that the worktree's own pointer
 * files agree. Throws PinError (the shift must not start) when they do not.
 */
export async function pinRepo(worktree: string, clonePath: string): Promise<PinnedRepo> {
  const r = await git(clonePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.exitCode !== 0 || !r.stdout.trim())
    throw new PinError(`the repository of ${clonePath} could not be read: ${r.stderr.trim() || r.exitCode}`);
  const commonDir = real(r.stdout.trim());
  const dotGitPath = join(worktree, '.git');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dotGitPath);
  } catch {
    throw new PinError(`${dotGitPath} does not exist`);
  }
  if (!st.isFile()) throw new PinError(`${dotGitPath} is not a plain file`);
  const text = readText(dotGitPath) ?? '';
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m?.[1]) throw new PinError(`${dotGitPath} does not name a git directory`);
  const adminDir = real(resolve(worktree, m[1].trim()));
  if (dirname(dirname(adminDir)) !== commonDir || !/[\\/]worktrees$/.test(dirname(adminDir)))
    throw new PinError(`${dotGitPath} names ${adminDir}, which is not a worktree folder of ${commonDir}`);
  const pin: PinnedRepo = { worktree, commonDir, adminDir, dotGit: readEntry(dotGitPath) };
  const problem = adminProblem(pin);
  if (problem) throw new PinError(problem);
  return pin;
}

/** The pointer files of the admin folder agree with the pin: `commondir` leads to the common dir, `gitdir` back to the worktree. */
function adminProblem(pin: PinnedRepo): string | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(pin.adminDir);
  } catch {
    return `${pin.adminDir} does not exist`;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return `${pin.adminDir} is not a plain folder`;
  const cd = readText(join(pin.adminDir, 'commondir'));
  if (cd === undefined || real(resolve(pin.adminDir, cd.trim())) !== pin.commonDir)
    return `${pin.adminDir}/commondir does not lead to ${pin.commonDir}`;
  const back = readText(join(pin.adminDir, 'gitdir'));
  if (back === undefined || real(resolve(pin.adminDir, back.trim())) !== real(join(pin.worktree, '.git')))
    return `${pin.adminDir}/gitdir does not lead back to ${join(pin.worktree, '.git')}`;
  return undefined;
}

/** Why the worktree no longer belongs to the pinned repository, or undefined. Pure file reads, no git, no link followed. */
export function pointerProblem(pin: PinnedRepo): string | undefined {
  const dotGit = join(pin.worktree, '.git');
  const now = readEntry(dotGit);
  if (now.kind === 'dir') return `${dotGit} is now a directory (it named ${pin.adminDir})`;
  if (now.kind === 'link') return `${dotGit} is now a symbolic link (it named ${pin.adminDir})`;
  if (now.kind === 'missing') return `${dotGit} is gone (it named ${pin.adminDir})`;
  const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) ?? '');
  const names = m?.[1] ? real(resolve(pin.worktree, m[1].trim())) : '';
  if (names !== pin.adminDir) return `${dotGit} now names ${names || 'nothing'} (was ${pin.adminDir})`;
  if (!sameEntry(now, pin.dotGit)) return `${dotGit} changed`;
  return adminProblem(pin);
}

const gitEnv = (pin: PinnedRepo): { GIT_DIR: string } => ({ GIT_DIR: pin.commonDir });

/** `git` against the pinned common dir, never through the worktree. */
const pinned = (pin: PinnedRepo, args: string[], input?: string) =>
  git(pin.commonDir, args, { env: gitEnv(pin), ...(input !== undefined ? { input } : {}) });

const parsePacked = (text: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of (text ?? '').split('\n')) {
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (m?.[1] && m[2]) out[m[2]] = m[1];
  }
  return out;
};

const cardRefName = (branch: string): string => `refs/heads/${branch}`;

/**
 * Refs the snapshot leaves out: remote-tracking refs (fetches), the card branch (judged by the worktree guard) and
 * `refs/stash`, which a builder or the owner may push in another checkout of the clone during the shift.
 */
const skipRef = (name: string, cardBranch: string): boolean =>
  name.startsWith('refs/remotes/') || name === cardRefName(cardBranch) || name === 'refs/stash';

async function readRefs(pin: PinnedRepo, cardBranch: string): Promise<RefState> {
  // GWP-538: an empty loose ref file planted by a sandbox is a broken ref that would quarantine the clone; it is removed
  // first (0-byte regular files only, logged)
  cleanEmptyRefs(pin.commonDir, pin.commonDir);
  const r = await pinned(pin, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)']);
  if (r.exitCode !== 0)
    throw new RestoreError(`the refs could not be read: ${r.stderr.trim() || r.exitCode}`);
  if (/broken ref|ignoring/i.test(r.stderr))
    throw new RestoreError(`a ref is broken: ${r.stderr.trim().split('\n')[0]}`);
  const refs: Record<string, string> = {};
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [name, oid, symref] = line.split('\0');
    if (!name || !oid) continue;
    if (skipRef(name, cardBranch)) continue;
    refs[name] = symref ? `symref:${symref}` : oid;
  }
  const packed = parsePacked(readText(join(pin.commonDir, 'packed-refs')));
  for (const name of Object.keys(packed)) if (skipRef(name, cardBranch)) delete packed[name];
  return {
    refs,
    packed,
    head: (readText(join(pin.commonDir, 'HEAD')) ?? '').trim(),
    checkedOut: siblingCheckouts(pin),
  };
}

/** The branches other linked worktrees of the clone have checked out, read from their admin folders (file reads only). */
function siblingCheckouts(pin: PinnedRepo): string[] {
  const root = join(pin.commonDir, 'worktrees');
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names.sort()) {
    const dir = join(root, n);
    if (real(dir) === pin.adminDir) continue;
    const m = /^ref:\s*refs\/heads\/(\S+)\s*$/.exec(readText(join(dir, 'HEAD')) ?? '');
    if (m?.[1]) out.push(m[1]);
  }
  return out;
}

/**
 * GWP-538: the commits the pinned checkout's HEAD pointed at through a commit-creating action since `sinceMs`, read from
 * the pinned admin folder's HEAD reflog (never through the worktree's `.git`). Checkouts, resets and a rebase's own
 * start/finish only point HEAD at commits that exist already.
 */
function ownHeadShas(pin: PinnedRepo, sinceMs: number): Set<string> {
  const out = new Set<string>();
  const since = Math.floor(sinceMs / 1000) - 2;
  for (const line of (readText(join(pin.adminDir, 'logs', 'HEAD')) ?? '').split('\n')) {
    const m = /^[0-9a-f]+ ([0-9a-f]{40,64}) .*? (\d+) [+-]\d{4}\t(.*)$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    if (Number(m[2]) < since) continue;
    if (/^(checkout|reset):|^rebase( -i)? \((start|finish)\):/.test(m[3] ?? '')) continue;
    out.add(m[1]);
  }
  return out;
}

const listDir = (dir: string, depth: number): string[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names.sort()) {
    const p = join(dir, n);
    out.push(p);
    if (depth > 1) {
      let isDir = false;
      try {
        isDir = lstatSync(p).isDirectory();
      } catch {
        /* gone */
      }
      if (isDir) out.push(...listDir(p, depth - 1));
    }
  }
  return out;
};

const FIXED_FILES = (pin: PinnedRepo): string[] => [
  join(pin.worktree, '.git'),
  join(pin.adminDir, 'commondir'),
  join(pin.adminDir, 'gitdir'),
  join(pin.commonDir, 'config'),
  join(pin.commonDir, 'config.worktree'),
  join(pin.adminDir, 'config'),
  join(pin.adminDir, 'config.worktree'),
  join(pin.commonDir, 'objects', 'info', 'alternates'),
  join(pin.commonDir, 'objects', 'info', 'http-alternates'),
];

/** The category of a path, for the violation rule that names it. */
export function categoryOf(pin: PinnedRepo, path: string, hookDirs: readonly string[]): FileCategory {
  if (
    path === join(pin.worktree, '.git') ||
    path === join(pin.adminDir, 'commondir') ||
    path === join(pin.adminDir, 'gitdir')
  )
    return 'pointer';
  if (hookDirs.some((d) => path === d || path.startsWith(`${d}/`))) return 'hooks';
  if (/(^|\/)config(\.worktree)?$/.test(path)) return 'config';
  return 'info';
}

function configuredHooksPaths(pin: PinnedRepo, files: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    const text = readText(f);
    if (!text) continue;
    for (const m of text.matchAll(/^\s*hooksPath\s*=\s*(.+?)\s*$/gim)) {
      if (m[1]) out.push(resolve(pin.worktree, m[1].replace(/^"|"$/g, '')));
    }
  }
  return out;
}

async function readConfigKeys(pin: PinnedRepo, path: string): Promise<string[] | null> {
  if (readEntry(path).kind !== 'file') return null;
  const r = await pinned(pin, ['config', '--file', path, '--null', '--list', '--no-includes']);
  if (r.exitCode !== 0) return null;
  return r.stdout
    .split('\0')
    .filter(Boolean)
    .map((x) => x.replace('\n', '='));
}

export async function readRepoState(
  pin: PinnedRepo,
  cardBranch: string,
  hookDirs: readonly string[],
): Promise<RepoState> {
  const refs = await readRefs(pin, cardBranch);
  const paths = new Set<string>(FIXED_FILES(pin));
  for (const d of [join(pin.commonDir, 'info'), join(pin.adminDir, 'info')])
    for (const p of listDir(d, 3)) paths.add(p);
  for (const d of hookDirs) for (const p of listDir(d, 2)) paths.add(p);
  for (const d of hookDirs) paths.add(d);
  for (const p of listDir(join(pin.commonDir, 'worktrees'), 2))
    if (/\/(config\.worktree|info|info\/.+)$/.test(p)) paths.add(p);
  for (const p of listDir(join(pin.commonDir, 'modules'), 4))
    if (/\/(config|config\.worktree)$/.test(p)) paths.add(p);
  const files: Record<string, FileEntry> = {};
  for (const p of [...paths].sort()) files[p] = readEntry(p);
  const config: Record<string, string[] | null> = {};
  for (const p of Object.keys(files))
    if (/(^|\/)config(\.worktree)?$/.test(p) && files[p]?.kind === 'file')
      config[p] = await readConfigKeys(pin, p);
  return { refs, files, config };
}

export async function snapshotRepo(pin: PinnedRepo, cardBranch: string): Promise<RepoSnapshot> {
  const cfgFiles = [
    join(pin.commonDir, 'config'),
    join(pin.commonDir, 'config.worktree'),
    join(pin.adminDir, 'config.worktree'),
  ];
  const hookDirs = [...new Set([join(pin.commonDir, 'hooks'), ...configuredHooksPaths(pin, cfgFiles)])];
  const state = await readRepoState(pin, cardBranch, hookDirs);
  return { pin, takenAtMs: Date.now(), state, hookDirs };
}

/** A snapshot as plain JSON (file contents base64), kept with a running shift's record so a resumed shift keeps it. */
export type StoredSnapshot = { v: 1; snap: unknown };

const entryToJson = (e: FileEntry): Record<string, unknown> => ({
  ...e,
  ...(e.content ? { content: e.content.toString('base64') } : {}),
});

const entryFromJson = (raw: unknown): FileEntry => {
  const o = raw as Record<string, unknown>;
  const kind = o.kind;
  if (kind !== 'file' && kind !== 'link' && kind !== 'dir' && kind !== 'missing')
    throw new Error('a stored file entry has no kind');
  return {
    kind,
    ...(typeof o.mode === 'number' ? { mode: o.mode } : {}),
    ...(typeof o.sha256 === 'string' ? { sha256: o.sha256 } : {}),
    ...(typeof o.size === 'number' ? { size: o.size } : {}),
    ...(typeof o.target === 'string' ? { target: o.target } : {}),
    ...(typeof o.content === 'string' ? { content: Buffer.from(o.content, 'base64') } : {}),
  };
};

export function storeSnapshot(snap: RepoSnapshot): StoredSnapshot {
  const files: Record<string, unknown> = {};
  for (const [p, e] of Object.entries(snap.state.files)) files[p] = entryToJson(e);
  return {
    v: 1,
    snap: {
      ...snap,
      pin: { ...snap.pin, dotGit: entryToJson(snap.pin.dotGit) },
      state: { ...snap.state, files },
    },
  };
}

/** The snapshot back from its stored form; throws when it is not one (the caller fails closed). */
export function loadSnapshot(stored: StoredSnapshot): RepoSnapshot {
  if (stored?.v !== 1) throw new Error('unknown stored snapshot');
  const s = stored.snap as RepoSnapshot & {
    pin: PinnedRepo & { dotGit: unknown };
    state: RepoState & { files: Record<string, unknown> };
  };
  if (
    !s?.pin?.commonDir ||
    !s.pin.adminDir ||
    !s.pin.worktree ||
    !s.state?.refs ||
    !Array.isArray(s.hookDirs)
  )
    throw new Error('a stored snapshot is incomplete');
  const files: Record<string, FileEntry> = {};
  for (const [p, e] of Object.entries(s.state.files ?? {})) files[p] = entryFromJson(e);
  return {
    pin: { ...s.pin, dotGit: entryFromJson(s.pin.dotGit) },
    takenAtMs: Number(s.takenAtMs),
    state: { refs: s.state.refs, files, config: s.state.config ?? {} },
    hookDirs: s.hookDirs,
  };
}

/** The stored snapshot still belongs to this worktree: the same pinned repository and admin folder as a fresh pin. */
export const samePin = (a: PinnedRepo, b: PinnedRepo): boolean =>
  a.worktree === b.worktree && a.commonDir === b.commonDir && a.adminDir === b.adminDir;

export type ChangeRule =
  | 'readonly_ref_changed'
  | 'readonly_git_config_changed'
  | 'readonly_git_hooks_changed'
  | 'readonly_git_info_changed'
  | 'readonly_git_pointer_changed';

export interface RepoChange {
  rule: ChangeRule;
  /** what changed, naming the ref, key or file */
  detail: string;
  kind: 'ref' | 'file' | 'packed' | 'head';
  name: string;
  /**
   * GWP-538: who the change is put on. `shift`: the read-only shift's own (restored, a violation); `other`: another
   * writer's (left as is and reported, never written).
   */
  by: 'shift' | 'other';
  /** for `other`: why, one short phrase for the log and the card note */
  why?: string;
}

export interface CompareOpts {
  journal?: readonly JournalEntry[];
  /** branches checked out in a sibling worktree where a committing shift ran during this shift */
  committingBranches?: ReadonlySet<string>;
  /** a fresh read of origin's heads and tags (`refs/heads/x`, `refs/tags/x` -> sha); null when it could not be read */
  originNow?: () => Promise<Map<string, string> | null>;
  /** is `a` an ancestor of `b` (E3's forward move) */
  isAncestor?: (a: string, b: string) => Promise<boolean>;
  /** config keys the runner's own git wrote since the snapshot (normalized with `configKeyOf`) */
  runnerConfigKeys?: ReadonlySet<string>;
  /** branches (`x` of `refs/heads/x`) only the runner or the owner may move: main, the working branch, the card's base */
  protectedBranches?: readonly string[];
  /** true for a branch that names another card */
  otherCardBranch?: (branch: string) => boolean;
  /** another session with a git write scope ran on this clone during the shift, or that cannot be known */
  otherWriterLive?: () => boolean;
}

/**
 * A config key in one spelling: section and variable lower case (as `git config --list` prints them), the subsection as
 * it is. Takes `key` or `key=value`.
 */
export const configKeyOf = (k: string): string => normalizeConfigKey(k.split('=')[0] ?? '');

const short = (v: string | undefined): string => (v ? v.slice(0, 8) : 'nothing');

/** A removed `branch.<name>.<var>=...` key whose branch the runner's own journal shows deleted (a `branch -D` drops the section). */
function runnerDeletedBranchKey(key: string, last: Map<string, JournalEntry>, now: RepoState): boolean {
  const m = /^branch\.(.+)\.[^.=]+=/.exec(key);
  if (!m) return false;
  const ref = `refs/heads/${m[1]}`;
  const j = last.get(ref);
  return !!j && journalValue(j) === undefined && now.refs.refs[ref] === undefined;
}

/** What differs between the snapshot and `now`, by value, minus what the runner itself did. */
export async function compareRepo(
  snap: RepoSnapshot,
  now: RepoState,
  opts: CompareOpts = {},
): Promise<RepoChange[]> {
  const out: RepoChange[] = [];
  const start = snap.state;
  const journal = (opts.journal ?? []).filter((e) => e.at >= snap.takenAtMs - 2000);
  const last = new Map<string, JournalEntry>();
  for (const e of journal) last.set(e.ref, e);

  let origin: Map<string, string> | null | undefined;
  const fromOrigin = async (name: string, from: string | undefined, to: string): Promise<boolean> => {
    if (!name.startsWith('refs/heads/') && !name.startsWith('refs/tags/')) return false;
    if (name.startsWith('refs/tags/') && from) return false;
    if (origin === undefined) origin = (await opts.originNow?.().catch(() => null)) ?? null;
    if (!origin || origin.get(name) !== to) return false;
    if (!from) return true;
    return (await opts.isAncestor?.(from, to).catch(() => false)) ?? false;
  };

  let own: Set<string> | undefined;
  const checkedOut = new Set([...(start.refs.checkedOut ?? []), ...(now.refs.checkedOut ?? [])]);
  const protectedSet = new Set(opts.protectedBranches ?? []);
  /**
   * GWP-538: who a ref change is put on. Own evidence and protected refs are the shift's; evidence of another writer, or
   * another writer live on the clone (doubt), leaves the ref as it is; anything else is the shift's (as before).
   */
  const attribute = (name: string, b: string | undefined): Pick<RepoChange, 'by' | 'why'> => {
    own ??= ownHeadShas(snap.pin, snap.takenAtMs);
    if (b && own.has(b)) return { by: 'shift' };
    if (!name.startsWith('refs/heads/')) return { by: 'shift' };
    const branch = name.slice('refs/heads/'.length);
    if (protectedSet.has(branch)) return { by: 'shift' };
    if (checkedOut.has(branch)) return { by: 'other', why: 'checked out in another worktree of the clone' };
    if (journal.some((e) => e.ref === name))
      return { by: 'other', why: 'the runner changed it during this shift' };
    if (opts.otherCardBranch?.(branch)) return { by: 'other', why: "another card's branch" };
    if (opts.otherWriterLive?.())
      return { by: 'other', why: 'changed while another session ran on this clone' };
    return { by: 'shift' };
  };

  const names = new Set([...Object.keys(start.refs.refs), ...Object.keys(now.refs.refs)]);
  for (const name of [...names].sort()) {
    const a = start.refs.refs[name];
    const b = now.refs.refs[name];
    if (a === b) continue;
    const j = last.get(name);
    if (j && journalValue(j) === b) continue; // E1: the runner's own write
    if (name.startsWith('refs/heads/') && opts.committingBranches?.has(name.slice('refs/heads/'.length)))
      continue; // E2
    if (b && (await fromOrigin(name, a, b))) continue; // E3
    const what = !a
      ? `created at ${short(b)}`
      : !b
        ? `deleted (was ${short(a)})`
        : `moved ${short(a)} -> ${short(b)}`;
    out.push({
      rule: 'readonly_ref_changed',
      detail: `${name} ${what}`,
      kind: 'ref',
      name,
      ...attribute(name, b),
    });
  }
  // a packed value that differs from the start and from the start's effective value (a pack-refs that moves no value is no change)
  for (const [name, v] of Object.entries(now.refs.packed)) {
    if (names.has(name) && start.refs.refs[name] !== now.refs.refs[name]) continue; // already named
    if (v === start.refs.packed[name] || v === start.refs.refs[name] || v === now.refs.refs[name]) continue;
    const j = last.get(name);
    if (j && journalValue(j) === v) continue;
    out.push({
      rule: 'readonly_ref_changed',
      detail: `packed-refs value of ${name} changed to ${short(v)}`,
      kind: 'packed',
      name,
      by: 'shift',
    });
  }
  const headWas = baselineHead(snap);
  if (now.refs.head !== headWas)
    out.push({
      rule: 'readonly_ref_changed',
      detail: `HEAD of the main checkout is now '${now.refs.head}' (was '${headWas}')`,
      kind: 'head',
      name: 'HEAD',
      by: 'shift',
    });

  const hookDirs = snap.hookDirs;
  const paths = new Set([...Object.keys(start.files), ...Object.keys(now.files)]);
  for (const p of [...paths].sort()) {
    const a = baselineFile(snap, p);
    const b = now.files[p] ?? { kind: 'missing' as const };
    if (sameEntry(a, b)) continue;
    if (inRemovedSiblingAdmin(snap.pin, p)) continue;
    const cat = categoryOf(snap.pin, p, hookDirs);
    if (cat === 'config' && a.kind === 'file' && b.kind === 'file') {
      // keys the runner journals itself (a `branch -D` drops `branch.<x>` sections) are not the shift's
      const ka = restoredFile(snap, p) ? undefined : start.config[p];
      const kb = now.config[p];
      if (ka && kb) {
        const sa = new Set(ka);
        const sb = new Set(kb);
        const keys = [...ka.filter((k) => !sb.has(k)), ...kb.filter((k) => !sa.has(k))];
        const removedOnly = keys.every((k) => sa.has(k) && !sb.has(k));
        if (keys.length > 0 && removedOnly && keys.every((k) => runnerDeletedBranchKey(k, last, now)))
          continue;
        // keys the runner's own git wrote (a local branch's upstream, the clone's ssh command, the origin url)
        const runnerKeys = opts.runnerConfigKeys;
        if (
          keys.length > 0 &&
          runnerKeys &&
          keys.every((k) => runnerKeys.has(configKeyOf(k)) || runnerDeletedBranchKey(k, last, now))
        )
          continue;
        const names2 = [...new Set(keys.map((k) => k.split('=')[0]))].slice(0, 6).join(', ');
        out.push({
          rule: 'readonly_git_config_changed',
          detail: `${p}: ${names2 || 'content'} changed`,
          kind: 'file',
          name: p,
          by: 'shift',
        });
        continue;
      }
    }
    const verb = a.kind === 'missing' ? 'added' : b.kind === 'missing' ? 'removed' : 'changed';
    const rule: ChangeRule =
      cat === 'pointer'
        ? 'readonly_git_pointer_changed'
        : cat === 'hooks'
          ? 'readonly_git_hooks_changed'
          : cat === 'config'
            ? 'readonly_git_config_changed'
            : 'readonly_git_info_changed';
    out.push({ rule, detail: `${p} ${verb}`, kind: 'file', name: p, by: 'shift' });
  }
  return out;
}

const atomicWrite = (path: string, content: Buffer, mode: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.gw-restore-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
};

/** Puts one file back and records what is now on disk as the runner's own write (GWP-725). */
function restoreFile(path: string, entry: FileEntry): void {
  try {
    writeEntry(path, entry);
  } finally {
    noteRunnerRestore(path, { entry: readEntry(path) });
  }
}

/** Puts one file back to its snapshot entry. Never follows a link. */
function writeEntry(path: string, entry: FileEntry): void {
  const now = readEntry(path);
  if (entry.kind === 'missing') {
    if (now.kind !== 'missing') rmSync(path, { recursive: true, force: true });
    return;
  }
  if (now.kind !== 'missing' && (now.kind === 'link' || now.kind === 'dir' || entry.kind !== now.kind))
    rmSync(path, { recursive: true, force: true });
  if (entry.kind === 'link') {
    symlinkSync(entry.target ?? '', path);
    return;
  }
  if (entry.kind === 'dir') {
    mkdirSync(path, { recursive: true });
    return;
  }
  if (!entry.content) throw new RestoreError(`${path} is too large to be put back (${entry.size} bytes)`);
  atomicWrite(path, entry.content, entry.mode ?? 0o644);
}

/** What a restore did: the shift's own changes it undid, and other writers' changes it left as they are (GWP-538). */
export interface RestoreResult {
  undone: RepoChange[];
  left: RepoChange[];
}

/**
 * Puts the snapshot back: the pointer first, then the shift's own ref changes in one compare-and-swap transaction, then
 * the files. Other writers' ref changes are never written; they come back in `left`. Throws RestoreError when something
 * cannot be put back or the verification still differs.
 */
export async function restoreRepo(
  snap: RepoSnapshot,
  cardBranch: string,
  opts: CompareOpts = {},
): Promise<RestoreResult> {
  try {
    return await restoreOnce(snap, cardBranch, opts);
  } catch (err) {
    const e =
      err instanceof RestoreError ? err : new RestoreError(err instanceof Error ? err.message : String(err));
    e.pending = await pendingAfter(snap, cardBranch, opts).catch(() => undefined);
    throw e;
  }
}

const MISSING: FileEntry = { kind: 'missing' };

/** The pointer files that differ from the snapshot, as pending items. */
export function pointerPending(snap: RepoSnapshot): PendingItem[] {
  const pin = snap.pin;
  const out: PendingItem[] = [];
  const dotGit = join(pin.worktree, '.git');
  const now = readEntry(dotGit);
  if (!sameEntry(now, pin.dotGit)) out.push({ kind: 'file', name: dotGit, expected: pin.dotGit, bad: now });
  for (const f of ['commondir', 'gitdir']) {
    const p = join(pin.adminDir, f);
    const expected = snap.state.files[p] ?? MISSING;
    const bad = readEntry(p);
    if (!sameEntry(expected, bad)) out.push({ kind: 'file', name: p, expected, bad });
  }
  return out;
}

/** Everything still different from the snapshot (minus what the runner did), with its current value. */
export async function pendingAfter(
  snap: RepoSnapshot,
  cardBranch: string,
  opts: CompareOpts = {},
): Promise<PendingItem[]> {
  const out: PendingItem[] = pointerPending(snap);
  const now = await readRepoState(snap.pin, cardBranch, snap.hookDirs);
  const start = snap.state;
  for (const c of await compareRepo(snap, now, opts)) {
    if (c.by !== 'shift') continue; // GWP-538: another writer's change is never put back
    if (c.kind === 'ref')
      out.push({ kind: 'ref', name: c.name, expected: start.refs.refs[c.name], bad: now.refs.refs[c.name] });
    else if (c.kind === 'packed') {
      const bad = now.refs.packed[c.name];
      if (bad) out.push({ kind: 'packed', name: c.name, expected: start.refs.refs[c.name], bad });
    } else if (c.kind === 'head')
      out.push({ kind: 'head', name: 'HEAD', expected: baselineHead(snap), bad: now.refs.head });
    else if (!out.some((x) => x.kind === 'file' && x.name === c.name))
      out.push({
        kind: 'file',
        name: c.name,
        expected: baselineFile(snap, c.name),
        bad: now.files[c.name] ?? MISSING,
      });
  }
  return out;
}

/** The current value of one ref (`symref:<target>` for a symbolic one), read through the pin; undefined when absent. */
async function refNow(pin: PinnedRepo, name: string): Promise<string | undefined> {
  const r = await pinned(pin, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', name]);
  if (r.exitCode !== 0) throw new RestoreError(`${name} could not be read: ${r.stderr.trim() || r.exitCode}`);
  for (const line of r.stdout.split('\n')) {
    const [n, oid, symref] = line.split('\0');
    if (n === name && oid) return symref ? `symref:${symref}` : oid;
  }
  return undefined;
}

const packedNow = (pin: PinnedRepo, name: string): string | undefined =>
  parsePacked(readText(join(pin.commonDir, 'packed-refs')))[name];

const headNow = (pin: PinnedRepo): string => (readText(join(pin.commonDir, 'HEAD')) ?? '').trim();

type ItemState = 'expected' | 'bad' | 'other';

async function itemState(pin: PinnedRepo, it: PendingItem): Promise<ItemState> {
  switch (it.kind) {
    case 'ref': {
      const v = await refNow(pin, it.name);
      return v === it.expected ? 'expected' : v === it.bad ? 'bad' : 'other';
    }
    case 'packed': {
      const p = packedNow(pin, it.name);
      if (p === it.bad) return 'bad';
      return (await refNow(pin, it.name)) === it.expected ? 'expected' : 'other';
    }
    case 'head': {
      const v = headNow(pin);
      return v === it.expected ? 'expected' : v === it.bad ? 'bad' : 'other';
    }
    case 'file': {
      const v = readEntry(it.name);
      return sameEntry(v, it.expected) ? 'expected' : sameEntry(v, it.bad) ? 'bad' : 'other';
    }
  }
}

const itemLabel = (it: PendingItem): string =>
  it.kind === 'head'
    ? 'HEAD of the main checkout'
    : it.kind === 'packed'
      ? `packed-refs ${it.name}`
      : it.name;

/**
 * The retry of a failed restore: puts back only the recorded items, each only while it is still at the value it had when
 * the restore failed (compare-and-swap). Nothing else in the repository is read or touched. Throws RestoreError when an
 * item moved to a third value (a person must look), cannot be written, or does not verify.
 */
export async function retryPending(pin: PinnedRepo, items: readonly PendingItem[]): Promise<void> {
  const todo: PendingItem[] = [];
  for (const it of items) {
    const st = await itemState(pin, it);
    if (st === 'other')
      throw new RestoreError(`${itemLabel(it)} changed again since the failed restore; check it by hand`);
    if (st === 'bad') todo.push(it);
  }
  const isPointer = (it: PendingItem): boolean =>
    it.kind === 'file' && (it.name === join(pin.worktree, '.git') || it.name.startsWith(`${pin.adminDir}/`));
  const putFile = (it: PendingItem & { kind: 'file' }): void => {
    try {
      restoreFile(it.name, it.expected);
    } catch (err) {
      throw new RestoreError(
        `${it.name} could not be put back: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  // the pointer first, as in the restore itself
  for (const it of todo) if (it.kind === 'file' && isPointer(it)) putFile(it);
  const refs = todo.filter((it): it is PendingItem & { kind: 'ref' } => it.kind === 'ref');
  if (refs.length > 0) {
    const lines = ['start'];
    for (const it of refs) {
      if (it.expected?.startsWith('symref:') || it.bad?.startsWith('symref:'))
        throw new RestoreError(`${it.name} is a symbolic ref and cannot be put back`);
      if (it.expected && it.bad) lines.push(`update ${it.name} ${it.expected} ${it.bad}`);
      else if (it.expected) lines.push(`create ${it.name} ${it.expected}`);
      else if (it.bad) lines.push(`delete ${it.name} ${it.bad}`);
    }
    lines.push('prepare', 'commit', '');
    const r = await pinned(
      pin,
      ['update-ref', '-m', 'read-only rollback retry', '--stdin'],
      lines.join('\n'),
    );
    if (r.exitCode !== 0)
      throw new RestoreError(
        `the refs ${refs
          .map((it) => it.name)
          .slice(0, 5)
          .join(', ')} could not be put back: ${r.stderr.trim().split('\n')[0] || r.exitCode}`,
      );
  }
  for (const it of todo) {
    if (it.kind === 'packed') {
      const cur = await refNow(pin, it.name);
      const rm = await pinned(pin, [
        'update-ref',
        '-d',
        it.name,
        ...(cur && !cur.startsWith('symref:') ? [cur] : []),
      ]);
      if (rm.exitCode !== 0) throw new RestoreError(`${it.name} could not be put back: ${rm.stderr.trim()}`);
      if (it.expected) {
        const cr = await pinned(pin, ['update-ref', it.name, it.expected, '']);
        if (cr.exitCode !== 0)
          throw new RestoreError(`${it.name} could not be put back: ${cr.stderr.trim()}`);
      }
    } else if (it.kind === 'head') {
      const m = /^ref:\s*(\S+)$/.exec(it.expected);
      const r = m?.[1]
        ? await pinned(pin, ['symbolic-ref', 'HEAD', m[1]])
        : { exitCode: 1, stderr: `HEAD was detached at ${it.expected}` };
      if (r.exitCode !== 0)
        throw new RestoreError(`HEAD of the main checkout could not be put back: ${r.stderr.trim()}`);
      noteRunnerRestore(headKey(pin), { head: headNow(pin) });
    } else if (it.kind === 'file' && !isPointer(it)) putFile(it);
  }
  // verify every recorded item, and the pointer as a whole
  for (const it of items)
    if ((await itemState(pin, it)) !== 'expected')
      throw new RestoreError(`${itemLabel(it)} is still not back after the retry`);
  if (items.some(isPointer)) {
    const still = pointerProblem(pin);
    if (still) throw new RestoreError(`the worktree pointer could not be put back: ${still}`);
  }
}

async function restoreOnce(
  snap: RepoSnapshot,
  cardBranch: string,
  opts: CompareOpts,
): Promise<RestoreResult> {
  const pin = snap.pin;
  // 0. the pointer, always first (gap 4): never through the worktree's own .git
  const problem = pointerProblem(pin);
  const undone: RepoChange[] = [];
  if (problem) {
    const dotGit = join(pin.worktree, '.git');
    try {
      rmSync(dotGit, { recursive: true, force: true });
      atomicWrite(dotGit, Buffer.from(`${gitFileText(pin.adminDir)}\n`), pin.dotGit.mode ?? 0o644);
      if (pin.dotGit.content) atomicWrite(dotGit, pin.dotGit.content, pin.dotGit.mode ?? 0o644);
      for (const f of ['commondir', 'gitdir']) {
        const e = snap.state.files[join(pin.adminDir, f)];
        if (e) restoreFile(join(pin.adminDir, f), e);
      }
    } catch (err) {
      throw new RestoreError(`${dotGit} could not be put back: ${String(err)}`);
    }
    const still = pointerProblem(pin);
    if (still) throw new RestoreError(`the worktree pointer could not be put back: ${still}`);
    undone.push({
      rule: 'readonly_git_pointer_changed',
      detail: problem,
      kind: 'file',
      name: dotGit,
      by: 'shift',
    });
  }
  const hookDirs = snap.hookDirs;
  let now = await readRepoState(pin, cardBranch, hookDirs);
  let changes = await compareRepo(snap, now, opts);
  // GWP-538: refs moved by someone else between the plan and the transaction; never written
  const raced: RepoChange[] = [];
  // 1. the shift's own refs, one compare-and-swap transaction; on a failure the refs are read again once, and an own
  // ref that moved since the plan was moved by another writer during the rollback: it is left
  for (let attempt = 0; ; attempt++) {
    const refChanges = changes.filter((c) => c.kind === 'ref' && c.by === 'shift');
    if (refChanges.length === 0) break;
    const r = await pinned(
      pin,
      ['update-ref', '-m', 'read-only rollback', '--stdin'],
      refTransaction(snap, now, refChanges),
    );
    if (r.exitCode === 0) break;
    if (attempt > 0)
      throw new RestoreError(
        `the refs ${refChanges
          .map((c) => c.name)
          .slice(0, 5)
          .join(', ')} could not be put back: ${r.stderr.trim().split('\n')[0] || r.exitCode}`,
      );
    const again = await readRepoState(pin, cardBranch, hookDirs);
    const plannedOwn = new Set(refChanges.map((c) => c.name));
    const replanned = await compareRepo(snap, again, opts);
    for (const c of replanned) {
      if (c.kind !== 'ref' || c.by !== 'shift' || !plannedOwn.has(c.name)) continue;
      if (again.refs.refs[c.name] === now.refs.refs[c.name]) continue;
      c.by = 'other';
      c.why = 'moved during the rollback';
      raced.push(c);
    }
    now = again;
    changes = replanned;
  }
  for (const c of changes.filter((x) => x.kind === 'packed' && x.by === 'shift')) {
    // compare-and-swap, as retryPending: delete only at the value read now, then create only where nothing is
    const a = snap.state.refs.refs[c.name];
    const cur = await refNow(pin, c.name);
    const rm = await pinned(pin, [
      'update-ref',
      '-d',
      c.name,
      ...(cur && !cur.startsWith('symref:') ? [cur] : []),
    ]);
    if (rm.exitCode !== 0) throw new RestoreError(`${c.name} could not be put back: ${rm.stderr.trim()}`);
    if (a) {
      const cr = await pinned(pin, ['update-ref', c.name, a, '']);
      if (cr.exitCode !== 0) throw new RestoreError(`${c.name} could not be put back: ${cr.stderr.trim()}`);
    }
  }
  if (changes.some((c) => c.kind === 'head' && c.by === 'shift')) {
    const head = baselineHead(snap);
    const m = /^ref:\s*(\S+)$/.exec(head);
    const r = m?.[1]
      ? await pinned(pin, ['symbolic-ref', 'HEAD', m[1]])
      : { exitCode: 1, stderr: `HEAD was detached at ${head}` };
    if (r.exitCode !== 0)
      throw new RestoreError(`HEAD of the main checkout could not be put back: ${r.stderr.trim()}`);
    noteRunnerRestore(headKey(pin), { head: headNow(pin) });
  }
  // 2. files
  for (const c of changes.filter((x) => x.kind === 'file' && x.by === 'shift')) {
    try {
      restoreFile(c.name, baselineFile(snap, c.name));
    } catch (err) {
      throw new RestoreError(
        `${c.name} could not be put back: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  undone.push(...changes.filter((c) => c.by === 'shift'));
  // 3. verify: only the shift's own changes must be gone; other writers' refs are expected to differ
  const after = await readRepoState(pin, cardBranch, hookDirs);
  const racedNames = new Set(raced.map((c) => c.name));
  const still = (await compareRepo(snap, after, opts)).filter(
    (c) => c.by === 'shift' && !(c.kind === 'ref' && racedNames.has(c.name)),
  );
  if (still.length > 0)
    throw new RestoreError(
      `still different after the restore: ${still
        .slice(0, 5)
        .map((c) => c.detail)
        .join('; ')}`,
    );
  return { undone, left: changes.filter((c) => c.by === 'other') };
}

/** The `update-ref --stdin` transaction that puts the given ref changes back, each only from the value read (CAS). */
function refTransaction(snap: RepoSnapshot, now: RepoState, refChanges: readonly RepoChange[]): string {
  const lines: string[] = ['start'];
  for (const c of refChanges) {
    const a = snap.state.refs.refs[c.name];
    const b = now.refs.refs[c.name];
    if (a?.startsWith('symref:') || b?.startsWith('symref:'))
      throw new RestoreError(`${c.name} is a symbolic ref and cannot be put back`);
    if (a && b) lines.push(`update ${c.name} ${a} ${b}`);
    else if (a) lines.push(`create ${c.name} ${a}`);
    else if (b) lines.push(`delete ${c.name} ${b}`);
  }
  lines.push('prepare', 'commit', '');
  return lines.join('\n');
}
