import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tooBroad } from './home-secrets.ts';

/**
 * Every folder that has ever been an AI account sign-in folder on this computer (Claude Code, Codex, Gemini CLI). Removing an
 * account leaves its folder, and maybe a working sign-in, on disk: the folder stays hidden from every shift. The list lives in
 * the runner's secrets folder, which no shift can read or write. It holds folder paths and the tool only, never a sign-in.
 */

export type SignInTool = 'claude' | 'codex' | 'gemini';
export interface RememberedFolder {
  path: string;
  tool: SignInTool | 'unknown';
}

export const SIGN_IN_MEMORY_FILE = 'sign-in-folders.json';
export const signInMemoryFile = (secretsDir: string): string => join(secretsDir, SIGN_IN_MEMORY_FILE);

/** The login files of a tool: what is hidden when the folder itself is too broad to hide whole. */
export const SIGN_IN_FILES: Record<SignInTool, string[]> = {
  claude: ['.credentials.json', '.claude.json'],
  codex: ['auth.json'],
  gemini: ['oauth_creds.json', 'google_accounts.json', 'gemini-credentials.json'],
};

const TOOLS: readonly SignInTool[] = ['claude', 'codex', 'gemini'];
/** The file is bounded; beyond this new folders are still hidden (in memory) but not written. */
export const MAX_REMEMBERED = 10_000;
const MAX_PATH = 4096;
export const SIGN_IN_MEMORY_WARNING =
  "sign-in folder list: the saved list could not be read; rebuilt from the registered accounts and the runner's own records";

export type SignInMemoryProblem = 'missing' | 'empty' | 'damaged' | 'unreadable';

const validPath = (p: unknown): p is string =>
  typeof p === 'string' &&
  p.length > 0 &&
  p.length < MAX_PATH &&
  isAbsolute(p) &&
  resolve(p) === p &&
  !p.includes('\0') &&
  !p.includes('\n') &&
  !p.includes('\r');

const keyOf = (f: RememberedFolder): string => `${f.path}\0${f.tool}`;

function clean(folders: readonly RememberedFolder[]): RememberedFolder[] {
  const out = new Map<string, RememberedFolder>();
  for (const f of folders) {
    // a folder handed in by the runner is normalised; one read from the file was checked as it is
    const path = f && typeof f.path === 'string' && isAbsolute(f.path) ? resolve(f.path) : undefined;
    if (!validPath(path)) continue;
    const tool = (TOOLS as readonly string[]).includes(f.tool) ? f.tool : 'unknown';
    const e = { path, tool } as RememberedFolder;
    out.set(keyOf(e), e);
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path) || a.tool.localeCompare(b.tool));
}

/** Reads the file. Never throws: a bad file gives an empty list and the problem. Bad entries are skipped one by one. */
export function readSignInMemory(file: string): {
  folders: RememberedFolder[];
  problem?: SignInMemoryProblem;
} {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { folders: [], problem: code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (!text.trim()) return { folders: [], problem: 'empty' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { folders: [], problem: 'damaged' };
  }
  const list = (raw as { folders?: unknown } | null)?.folders;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Array.isArray(list))
    return { folders: [], problem: 'damaged' };
  const folders: RememberedFolder[] = [];
  for (const e of list) {
    if (typeof e !== 'object' || e === null) continue;
    const { path, tool } = e as { path?: unknown; tool?: unknown };
    if (!validPath(path)) continue;
    folders.push({
      path,
      tool:
        typeof tool === 'string' && (TOOLS as readonly string[]).includes(tool)
          ? (tool as SignInTool)
          : 'unknown',
    });
  }
  return { folders: clean(folders) };
}

/**
 * Writes the list (merged with what is on disk now, so a CLI process and the runner never drop each other's entries):
 * `<file>.<pid>.tmp` at 0600, then renamed. The folder is made 0700. Throws on a write error; callers catch.
 */
export function writeSignInMemory(file: string, folders: readonly RememberedFolder[]): RememberedFolder[] {
  const merged = clean([...readSignInMemory(file).folders, ...folders]).slice(0, MAX_REMEMBERED);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, folders: merged }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return merged;
}

/** Adds folders to the file when something is new. Never throws; says whether it wrote. */
export function recordSignInFolders(file: string, folders: readonly RememberedFolder[]): boolean {
  try {
    const have = new Set(readSignInMemory(file).folders.map(keyOf));
    const add = withRealpaths(clean(folders)).filter((f) => !have.has(keyOf(f)));
    if (!add.length) return false;
    writeSignInMemory(file, add);
    return true;
  } catch {
    return false;
  }
}

/** The realpath of each path that exists and differs, with the same tool: a link pointed elsewhere later keeps the old target. */
function withRealpaths(folders: readonly RememberedFolder[]): RememberedFolder[] {
  const out = [...folders];
  for (const f of folders) {
    try {
      const r = realpathSync(f.path);
      if (r !== f.path) out.push({ path: r, tool: f.tool });
    } catch {
      // not there (yet): only the name is kept
    }
  }
  return clean(out);
}

const covers = (parent: string, child: string): boolean => parent === child || child.startsWith(`${parent}/`);

export interface SignInMemoryOptions {
  file: string;
  /** The owner's real home. */
  home: string;
  /** Folders a remembered entry must never hide whole: the data dir, the repo roots, the org source folders. */
  openRoots: () => string[];
  /** One warning line, never with a path or the file's content. */
  log?: (warning: string) => void;
}

export class SignInMemory {
  private readonly known = new Map<string, RememberedFolder>();
  private mtimeMs = -1;
  private warnedWrite = false;
  private warnedFull = false;

  constructor(private readonly o: SignInMemoryOptions) {}

  get file(): string {
    return this.o.file;
  }

  /** What is remembered now (in memory). */
  folders(): RememberedFolder[] {
    return clean([...this.known.values()]);
  }

  /** Start: reads the file (fail safe), merges `seed` (live accounts + back-fill), rewrites a valid file when needed. */
  load(seed: readonly RememberedFolder[]): void {
    const r = readSignInMemory(this.o.file);
    if (r.problem && r.problem !== 'missing') {
      this.o.log?.(SIGN_IN_MEMORY_WARNING);
      if (r.problem === 'damaged' || r.problem === 'empty') {
        try {
          copyFileSync(this.o.file, `${this.o.file}.damaged`);
        } catch {
          // keeping a copy is a courtesy
        }
      }
    }
    for (const f of r.folders) this.known.set(keyOf(f), f);
    const before = this.known.size;
    for (const f of withRealpaths(clean(seed))) this.known.set(keyOf(f), f);
    if (r.problem || this.known.size !== before) this.flush();
    else this.noteMtime();
  }

  /** Adds folders (in memory at once, then on disk when new). Sync, never throws. */
  record(folders: readonly RememberedFolder[]): void {
    try {
      const add = withRealpaths(clean(folders)).filter((f) => !this.known.has(keyOf(f)));
      if (!add.length) return;
      for (const f of add) this.known.set(keyOf(f), f);
      this.flush();
    } catch {
      // never breaks a caller
    }
  }

  /**
   * What to hide for the remembered folders that are not `live` (a live folder keeps today's treatment). A folder that is the
   * home, too broad, or the same as or a parent of an open root gives only the tool's login files under it; any other folder is
   * hidden whole. Reloads the file first when another process (the CLI) changed it.
   */
  targets(live: readonly string[]): string[] {
    this.reloadIfChanged();
    const liveSet = new Set(live.filter(Boolean).map((p) => resolve(p)));
    let open: string[] = [];
    try {
      open = this.o
        .openRoots()
        .filter(Boolean)
        .map((p) => resolve(p));
    } catch {
      open = [];
    }
    const home = resolve(this.o.home);
    const out = new Set<string>();
    for (const f of this.known.values()) {
      if (liveSet.has(f.path)) continue;
      const broad = tooBroad(f.path, home) || open.some((r) => covers(f.path, r));
      if (!broad) {
        out.add(f.path);
        continue;
      }
      const files = f.tool === 'unknown' ? TOOLS.flatMap((t) => SIGN_IN_FILES[t]) : SIGN_IN_FILES[f.tool];
      for (const name of files) out.add(join(f.path, name));
    }
    return [...out];
  }

  private reloadIfChanged(): void {
    try {
      const m = statSync(this.o.file).mtimeMs;
      if (m === this.mtimeMs) return;
      this.mtimeMs = m;
      for (const f of readSignInMemory(this.o.file).folders) this.known.set(keyOf(f), f);
    } catch {
      // no file: what is in memory applies
    }
  }

  private noteMtime(): void {
    try {
      this.mtimeMs = existsSync(this.o.file) ? statSync(this.o.file).mtimeMs : -1;
    } catch {
      this.mtimeMs = -1;
    }
  }

  private flush(): void {
    const all = this.folders();
    if (all.length > MAX_REMEMBERED && !this.warnedFull) {
      this.warnedFull = true;
      this.o.log?.(
        'sign-in folder list: the saved list is full; new folders are hidden until the runner restarts',
      );
    }
    try {
      // a damaged file is not merged back (it reads as empty): the write replaces it
      for (const f of writeSignInMemory(this.o.file, all)) this.known.set(keyOf(f), f);
      this.noteMtime();
    } catch {
      if (!this.warnedWrite) {
        this.warnedWrite = true;
        this.o.log?.(
          'sign-in folder list: the list could not be saved; the folders stay hidden until the runner restarts',
        );
      }
    }
  }
}
