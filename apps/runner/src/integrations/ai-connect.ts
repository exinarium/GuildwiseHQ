import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { OWNER_MARKER } from '../adapters/claude-account-provision.ts';
import type { FoundProvider } from './ai-found.ts';

/**
 * The runner's OWN sign-in for the main account of an AI runtime, by runner-user mode. It never opens, copies, links or
 * writes the logged-in user's `~/.claude` or `~/.codex`:
 *
 * - `dedicated`: the runner is its own OS user, so its own home is its own location. Claude: `claude auth login --claudeai`
 *   (lands in the runner user's `~/.claude`). Codex: `codex login --device-auth` in the runner's `~/.codex`.
 * - `current`: the runner is the logged-in user, whose `~/.claude` and `~/.codex` are the user's own. Claude: `setup_token`
 *   (a token in the runner's secrets folder). Codex: the device login into a runner-owned folder (`codex-main`, with the
 *   owner marker), saved as `runtimes.codex.loginDir`.
 */

export type RunnerUserMode = 'dedicated' | 'current';

export type SignInRoute =
  | { kind: 'claude-code'; method: 'claude_login' | 'setup_token' }
  | { kind: 'codex'; method: 'codex_login' };

/**
 * On macOS Claude Code keeps its login in the Keychain, and the runner's dedicated user is a daemon user with no login
 * keychain: `claude_login` can never work there, so a Mac always signs the main account in with a token.
 */
export function signInRoute(
  provider: FoundProvider,
  mode: RunnerUserMode,
  platform: NodeJS.Platform = process.platform,
): SignInRoute {
  if (provider === 'codex') return { kind: 'codex', method: 'codex_login' };
  if (platform === 'darwin') return { kind: 'claude-code', method: 'setup_token' };
  return { kind: 'claude-code', method: mode === 'dedicated' ? 'claude_login' : 'setup_token' };
}

/** The runner-owned folder of the main Codex login in `current` mode. */
export const codexMainOwnedDir = (runnerRoot: string): string => join(runnerRoot, 'accounts', 'codex-main');

/** `p` is `root` or inside it (a whole-segment test: `/home/run` is not inside `/home/runner2`). */
export const isUnder = (p: string, root: string): boolean => {
  const a = resolve(p);
  const b = resolve(root);
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);
};

/** A folder the runner may write a login into: it carries the owner marker, or it is inside the runner's own root. */
export function runnerOwned(folder: string, runnerRoot: string): boolean {
  return existsSync(join(folder, OWNER_MARKER)) || isUnder(folder, runnerRoot);
}

export type MainSignInOwner = 'runner' | 'person' | 'unknown';

/**
 * Whose is the main sign-in kept in `loginFolder` (Codex: the CODEX_HOME; Gemini: the `.gemini` folder)? `runner`: a folder
 * the runner made (owner marker in it or in its account root, or inside the runner root), or, with a separate runner user, a
 * folder inside that user's own home. `person`: the runner is the person's own user and the folder is theirs. Anything else,
 * or anything that cannot be resolved, is `unknown` (treated like `person`: never removed). Paths are compared after
 * resolving links, so a link cannot lead a removal out of the runner's folders.
 */
export function mainSignInOwner(i: {
  loginFolder: string;
  accountRoot: string;
  runnerRoot: string;
  home: string;
  mode: RunnerUserMode | undefined;
}): MainSignInOwner {
  let folder: string;
  try {
    folder = realpathSync(i.loginFolder);
  } catch {
    return 'unknown';
  }
  const real = (p: string): string | undefined => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const root = real(i.runnerRoot);
  if (root && isUnder(folder, root)) return 'runner';
  if (existsSync(join(folder, OWNER_MARKER))) return 'runner';
  const accountRoot = real(i.accountRoot);
  if (accountRoot && isUnder(folder, accountRoot) && existsSync(join(accountRoot, OWNER_MARKER)))
    return 'runner';
  if (i.mode === 'dedicated') {
    const home = real(i.home);
    return home && isUnder(folder, home) ? 'runner' : 'unknown';
  }
  if (i.mode === 'current') return 'person';
  return 'unknown';
}

/** Creates the runner-owned main Codex folder (0700, marker). Idempotent. */
export function ensureCodexMainOwnedDir(runnerRoot: string): string {
  const dir = codexMainOwnedDir(runnerRoot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // not supported everywhere
  }
  if (!existsSync(join(dir, OWNER_MARKER)))
    writeFileSync(join(dir, OWNER_MARKER), 'created by the Guildwise runner for the main Codex login\n', {
      mode: 0o600,
    });
  return dir;
}

const STORE_LINE = 'cli_auth_credentials_store = "file"';

/**
 * Makes Codex keep its login in `auth.json` (a login kept only in the OS keyring is not found by the runner). Written
 * only into a folder the runner owns (`allowed`); returns false when it refused or the setting is already there.
 */
export function writeCodexFileStore(codexHome: string, allowed: boolean): boolean {
  if (!allowed) return false;
  const f = join(codexHome, 'config.toml');
  let body = '';
  try {
    body = readFileSync(f, 'utf8');
  } catch {
    // no config yet
  }
  if (/^\s*cli_auth_credentials_store\s*=/m.test(body)) return false;
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  // a top-level key must come before any [table]
  writeFileSync(f, body ? `${STORE_LINE}\n${body}` : `${STORE_LINE}\n`, { mode: 0o600 });
  return true;
}

/** The last 4 characters of a key: all that ever leaves the runner about it. */
export function keyEnding(key: string | undefined): string | undefined {
  const k = key?.trim();
  return k && k.length >= 8 ? k.slice(-4) : undefined;
}
