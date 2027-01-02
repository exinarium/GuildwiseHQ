import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * Credential stores in the real home that no agent has any business reading. The one list every consumer reads: the Claude
 * Code sandbox deny list, the runs sandbox, the reference-folder check, the macOS profiles and the DevOps guard. Kept in a
 * module of its own so the DevOps guard hook (devops/guard.ts) can use it without loading the policy builder.
 *
 * An entry may end in `*` in its last segment (`.codex-gw-*`): it names every folder of that parent that matches. Use
 * `homeSecretPaths` / `isHomeSecretPath`, never `join(home, entry)`, or a glob entry matches nothing.
 */
export const HOME_SECRET_ENTRIES: readonly string[] = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  '.config/helm',
  '.config/doctl',
  '.config/rclone',
  '.terraform.d',
  '.vault-token',
  '.gem/credentials',
  '.config/git/credentials',
  '.pgpass',
  '.my.cnf',
  '.claude',
  '.claude.json',
  '.claude-gw-*',
  // the sign-in folders of the other AI tools (their sessions sign in from a runner-made copy)
  '.gemini',
  '.gemini-gw-*',
  '.codex',
  '.codex-gw-*',
  '.config/opencode',
  '.local/share/opencode',
  'Library/Application Support/opencode',
  // browser profiles (cookies, saved logins), R18-L
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
];

/** Variables of the RUNNER's own environment that move a sign-in folder. Never read from an agent's environment. */
export interface SignInEnv {
  CODEX_HOME?: string;
  GEMINI_CLI_HOME?: string;
  XDG_CONFIG_HOME?: string;
  XDG_DATA_HOME?: string;
  CLAUDE_CONFIG_DIR?: string;
  /** Working folder of the runner when captured: the base of a relative value. */
  cwd: string;
}

export function captureSignInEnv(env: NodeJS.ProcessEnv | SignInEnv = process.env, cwd?: string): SignInEnv {
  const e = env as NodeJS.ProcessEnv;
  const out: SignInEnv = { cwd: cwd ?? (typeof e.cwd === 'string' ? e.cwd : process.cwd()) };
  for (const k of [
    'CODEX_HOME',
    'GEMINI_CLI_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'CLAUDE_CONFIG_DIR',
  ] as const) {
    const v = e[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

function absolute(value: string, home: string, cwd: string): string {
  const v = value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value;
  return isAbsolute(v) ? resolve(v) : resolve(cwd, v);
}

/** `/`, the home folder or a parent of it: hiding it whole would hide everything, so only the known files are listed. */
export function tooBroad(p: string, home: string): boolean {
  return p === '/' || home === p || home.startsWith(`${p}/`);
}

/**
 * The absolute folders the runner's variables point at: CODEX_HOME, GEMINI_CLI_HOME/.gemini (the variable names the root of
 * the user folder, not the login folder), XDG_CONFIG_HOME/opencode, XDG_DATA_HOME/opencode and CLAUDE_CONFIG_DIR. A value that
 * is too broad adds only the login files in it.
 */
export function movedSignInDirs(home: string, env: SignInEnv): string[] {
  const out: string[] = [];
  const add = (v: string | undefined, sub: string | null, files: string[]): void => {
    if (!v) return;
    const base = absolute(v, home, env.cwd);
    const dir = sub ? join(base, sub) : base;
    if (tooBroad(dir, home)) out.push(...files.map((f) => join(dir, f)));
    else out.push(dir);
  };
  add(env.CODEX_HOME, null, ['auth.json']);
  add(env.GEMINI_CLI_HOME, '.gemini', ['oauth_creds.json', 'google_accounts.json']);
  add(env.XDG_CONFIG_HOME, 'opencode', ['opencode.json']);
  add(env.XDG_DATA_HOME, 'opencode', ['auth.json']);
  add(env.CLAUDE_CONFIG_DIR, null, ['.credentials.json', '.claude.json']);
  return out;
}

const GLOB = /^[^*]*\*[^*/]*$/;

function globRegex(entry: string): RegExp {
  const esc = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace('*', '[^/]+');
  return new RegExp(`^${esc}$`);
}

/** Exposed for the test that keeps every glob entry in the form the resolver can expand. */
export function isSupportedGlobEntry(entry: string): boolean {
  if (!entry.includes('*')) return true;
  const slash = entry.lastIndexOf('/');
  return GLOB.test(entry.slice(slash + 1)) && !entry.slice(0, slash + 1).includes('*');
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function real(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export interface HomeSecretOptions {
  env?: SignInEnv;
  /** Owner-chosen account folders from the configuration. */
  extra?: readonly string[];
}

/**
 * Every concrete secret path: the fixed entries, the glob entries expanded by listing their parent, the moved folders and
 * `extra`. The realpath of each one that exists is added as well, so a symlinked `~/.codex` is hidden at both names.
 */
export function homeSecretPaths(home: string, o: HomeSecretOptions = {}): string[] {
  const out = new Set<string>();
  const add = (p: string): void => {
    out.add(p);
    const r = real(p);
    if (r) out.add(r);
  };
  for (const entry of HOME_SECRET_ENTRIES) {
    if (!entry.includes('*')) {
      add(join(home, entry));
      continue;
    }
    const slash = entry.lastIndexOf('/');
    const parent = join(home, slash < 0 ? '' : entry.slice(0, slash));
    const re = globRegex(slash < 0 ? entry : entry.slice(slash + 1));
    for (const name of listDir(parent)) if (re.test(name)) add(join(parent, name));
  }
  if (o.env) for (const p of movedSignInDirs(home, o.env)) add(p);
  for (const p of o.extra ?? []) if (p) add(p);
  return [...out];
}

export interface HomeSecretGlob {
  /** Folder the glob lives in. */
  parent: string;
  /** Matches the full path of a folder the glob names (and not what is inside it). */
  regex: RegExp;
  /** Claude permission rule paths (`//home/u/.codex-gw-*`), the folder and everything below it. */
  rules: string[];
  /** Seatbelt regex: the folder and everything below it. */
  sbpl: string;
}

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The glob entries, as patterns for the guard, the Claude permission rules and Seatbelt (`(regex ...)`). */
export function homeSecretGlobs(home: string): HomeSecretGlob[] {
  return HOME_SECRET_ENTRIES.filter((e) => e.includes('*')).map((entry) => {
    const slash = entry.lastIndexOf('/');
    const parent = join(home, slash < 0 ? '' : entry.slice(0, slash));
    const last = slash < 0 ? entry : entry.slice(slash + 1);
    const full = join(parent, last);
    return {
      parent,
      regex: new RegExp(`^${reEscape(parent)}/${globRegex(last).source.slice(1, -1)}$`),
      rules: [full, `${full}/**`],
      sbpl: `^${reEscape(parent)}/${reEscape(last).replace('\\*', '[^/]+')}(/|$)`,
    };
  });
}

/** Is `p` (absolute) a secret path or inside one? Covers the fixed, glob, moved and extra entries and their realpaths. */
export function isHomeSecretPath(p: string, home: string, o: HomeSecretOptions = {}): boolean {
  const norm = p.replace(/\/+$/, '') || '/';
  const hit = (q: string): boolean => {
    for (const s of homeSecretPaths(home, o)) if (q === s || q.startsWith(`${s}/`)) return true;
    for (const g of homeSecretGlobs(home)) {
      const rel = q.startsWith(`${g.parent}/`) ? q.slice(g.parent.length + 1) : null;
      if (rel === null) continue;
      if (g.regex.test(join(g.parent, rel.split('/')[0] as string))) return true;
    }
    return false;
  };
  if (hit(norm)) return true;
  const r = existsSync(norm) ? real(norm) : null;
  return r !== null && r !== norm && hit(r);
}

/** The folders that were account folders before (the sign-in memory): what to hide for those that are not live now. */
export interface RememberedSignInDirs {
  targets(live: readonly string[]): string[];
}

interface OwnerSignInSource {
  provider: () => string[];
  memory?: RememberedSignInDirs;
}

const ownerSignInSources = new Map<string, OwnerSignInSource>();

/**
 * The runner registers where the owner's account folders are (Claude `configDir`s, Codex and Gemini login folders and their
 * named accounts, read from the configuration, never from an agent) and the folders that were account folders before
 * (`memory`). Every consumer that builds a deny list adds them. `key` is the pairing's data dir, so several pairings in one
 * process add to each other; a call without a key replaces the one default slot.
 */
export function setOwnerSignInDirs(
  provider: () => string[],
  memory?: RememberedSignInDirs,
  key = 'default',
): void {
  ownerSignInSources.set(key, { provider, ...(memory ? { memory } : {}) });
}

/** Tests only: forget every registered source. */
export function resetOwnerSignInDirs(): void {
  ownerSignInSources.clear();
}

/**
 * The registered account folders and the remembered ones, without any that is, or lies inside or around, one of `own` (the
 * folders the session is given to work in: denying those would stop it signing in).
 */
export function ownerSignInDirs(own: readonly string[] = []): string[] {
  const all: string[] = [];
  for (const s of ownerSignInSources.values()) {
    let live: string[] = [];
    try {
      live = s.provider().filter(Boolean);
    } catch {
      live = [];
    }
    all.push(...live);
    if (!s.memory) continue;
    try {
      all.push(...s.memory.targets(live).filter(Boolean));
    } catch {
      // a broken memory never takes the live folders with it
    }
  }
  const cover = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  return [...new Set(all.map((p) => resolve(p)))].filter((d) => !own.some((o) => o && cover(resolve(o), d)));
}
