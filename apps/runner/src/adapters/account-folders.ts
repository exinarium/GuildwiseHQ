import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ACCOUNT_KEY_RE } from '@aom/shared';
import { loadConfig, type RunnerConfig } from '../config.ts';
import { type RememberedFolder, recordSignInFolders, signInMemoryFile } from '../devops/sign-in-memory.ts';
import { expandHome } from '../home-path.ts';
import { ALIAS_BLOCK_END, ALIAS_BLOCK_START, checkAccountDir } from './claude-account-provision.ts';
import { defaultAccountDir } from './claude-accounts.ts';
import { codexMainFolder } from './codex.ts';
import { geminiMainFolder } from './gemini.ts';
import { CODEX_DEF, GEMINI_DEF } from './login-accounts.ts';

/**
 * The account sign-in folders the runner knows of, for the sign-in memory (devops/sign-in-memory.ts): what the configuration
 * names now, and, at start, what the runner's own records still name for accounts removed earlier. Never scans owner folders.
 */

type RuntimesOf = Pick<RunnerConfig, 'runtimes'>;

/** The folder of a Claude account entry: its `configDir` (also for a token entry that still carries one), else the default. */
export function claudeConfigFolders(
  accounts: readonly RunnerConfig['runtimes']['claude-code']['accounts'][number][],
  home: string,
): RememberedFolder[] {
  const out: RememberedFolder[] = [];
  for (const c of accounts) {
    if (c.configDir) out.push({ path: resolve(expandHome(c.configDir, home)), tool: 'claude' });
    else if (c.source !== 'token')
      out.push({ path: resolve(defaultAccountDir(c.key, home)), tool: 'claude' });
  }
  return out;
}

/** Every sign-in folder `cfg` names: Claude account folders, Codex and Gemini named account folders and their main folders. */
export function configSignInFolders(
  cfg: RuntimesOf,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): RememberedFolder[] {
  const out: RememberedFolder[] = [...claudeConfigFolders(cfg.runtimes['claude-code']?.accounts ?? [], home)];
  const codex = cfg.runtimes.codex;
  const gemini = cfg.runtimes.gemini;
  out.push({ path: resolve(codexMainFolder(codex, home, env)), tool: 'codex' });
  for (const a of codex?.accounts ?? [])
    out.push({
      path: resolve(
        CODEX_DEF.loginFolder(expandHome(a.loginDir ?? `~/${CODEX_DEF.ownedDirName(a.key)}`, home)),
      ),
      tool: 'codex',
    });
  out.push({ path: resolve(geminiMainFolder(gemini, home, env)), tool: 'gemini' });
  for (const a of gemini?.accounts ?? [])
    out.push({
      path: resolve(
        GEMINI_DEF.loginFolder(expandHome(a.loginDir ?? `~/${GEMINI_DEF.ownedDirName(a.key)}`, home)),
      ),
      tool: 'gemini',
    });
  return out;
}

const defaultFolder = (tool: RememberedFolder['tool'], key: string, home: string): string | undefined => {
  if (tool === 'claude') return defaultAccountDir(key, home);
  if (tool === 'codex') return CODEX_DEF.loginFolder(join(home, CODEX_DEF.ownedDirName(key)));
  if (tool === 'gemini') return GEMINI_DEF.loginFolder(join(home, GEMINI_DEF.ownedDirName(key)));
  return undefined;
};

const STATE_FILES: ReadonlyArray<[RememberedFolder['tool'], string]> = [
  ['claude', 'claude-accounts-state.json'],
  ['codex', 'codex-accounts-state.json'],
  ['gemini', 'gemini-accounts-state.json'],
];

const COPY_PREFIX: ReadonlyArray<[RememberedFolder['tool'], string]> = [
  ['claude', 'claude-acct-'],
  ['codex', 'codex-acct-'],
  ['gemini', 'gemini-acct-'],
];

const ALIAS_FILES = ['.bashrc', '.bash_aliases', '.zshrc', '.profile'];
const OWN_ALIAS = /^alias claude-gw-([a-z][a-z0-9-]*)='(.*)'$/;

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The folders in the runner's marked alias block: `alias claude-gw-<key>='CLAUDE_CONFIG_DIR=<dir> claude'`. */
function aliasBlockFolders(home: string, root: string): RememberedFolder[] {
  const out: RememberedFolder[] = [];
  for (const name of ALIAS_FILES) {
    let text: string;
    try {
      text = readFileSync(join(home, name), 'utf8');
    } catch {
      continue;
    }
    const i = text.indexOf(ALIAS_BLOCK_START);
    const j = i >= 0 ? text.indexOf(ALIAS_BLOCK_END, i) : -1;
    if (i < 0 || j < 0) continue;
    for (const line of text.slice(i + ALIAS_BLOCK_START.length, j).split('\n')) {
      const m = OWN_ALIAS.exec(line.replace(/\r$/, '').trim());
      if (!m) continue;
      const d = /CLAUDE_CONFIG_DIR=("[^"]*"|'[^']*'|\S+)\s+claude\b/.exec(m[2] as string);
      const raw = d?.[1]?.replace(/^["']|["']$/g, '').replace(/^\$HOME\//, '~/');
      if (!raw) continue;
      const dir = expandHome(raw, home);
      if (!isAbsolute(dir) || checkAccountDir(dir, home, root) !== undefined) continue;
      out.push({ path: resolve(dir), tool: 'claude' });
    }
  }
  return out;
}

/**
 * The account folders the runner's own records still name (accounts removed before the sign-in memory existed):
 * the keys of its account state files, the `<runtime>-acct-<key>` copy folders in its agent folders (names only), and the
 * folders of the Claude aliases inside its own marked block. Idempotent; reads nothing else.
 */
export function signInBackfill(paths: { root: string; agents: string }, home: string): RememberedFolder[] {
  const out: RememberedFolder[] = [];
  const add = (tool: RememberedFolder['tool'], key: string): void => {
    if (!ACCOUNT_KEY_RE.test(key)) return;
    const p = defaultFolder(tool, key, home);
    if (p) out.push({ path: resolve(p), tool });
  };
  for (const [tool, file] of STATE_FILES) {
    try {
      const raw = JSON.parse(readFileSync(join(paths.root, file), 'utf8')) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw))
        for (const k of Object.keys(raw)) add(tool, k);
    } catch {
      // no state file, or a bad one: nothing to add from it
    }
  }
  for (const agent of listNames(paths.agents))
    for (const name of listNames(join(paths.agents, agent)))
      for (const [tool, prefix] of COPY_PREFIX)
        if (name.startsWith(prefix)) add(tool, name.slice(prefix.length));
  out.push(...aliasBlockFolders(home, paths.root));
  return out;
}

/**
 * Records every folder config.json names now into `<secrets>/sign-in-folders.json`, so a folder about to leave the
 * configuration stays hidden (the CLI runs in its own process; the runner picks the file up at the next shift). Call it before
 * and after an account write. Never throws.
 */
export function rememberConfigFolders(
  paths: { config: string; secrets: string },
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    recordSignInFolders(
      signInMemoryFile(paths.secrets),
      configSignInFolders(loadConfig(paths.config), home, env),
    );
  } catch {
    // no configuration yet: nothing to remember
  }
}
