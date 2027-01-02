import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessLaunch } from '../../src/adapters/harness-session.ts';
import { harnessMounts } from '../../src/sandbox/harness-sandbox.ts';

/**
 * What the Gemini CLI reads as its settings in a launched box, modelled on the real CLI (0.65.0, 0.74.1): the user file
 * `<GEMINI_CLI_HOME>/.gemini/settings.json` as the box shows it (a file bound over it, else the host file). A file named by
 * `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` or `GEMINI_CLI_SYSTEM_SETTINGS_PATH` is ignored: the CLI skips one whose folder is not
 * owned by root, and no test folder is.
 */
export function effectiveSettings(l: Pick<HarnessLaunch, 'sandbox' | 'cmd'>): Record<string, any> {
  return atLaunch.get(l) ?? readEffective(l);
}

/** What each launch showed when it started (a session's own files are gone once it ended). */
const atLaunch = new WeakMap<object, Record<string, any>>();

function readEffective(l: Pick<HarnessLaunch, 'sandbox' | 'cmd'>): Record<string, any> {
  const home = l.cmd.env.GEMINI_CLI_HOME;
  if (!home) throw new Error('no GEMINI_CLI_HOME');
  const user = join(home, '.gemini', 'settings.json');
  const src = l.sandbox.fileBinds?.find((b) => b.dest === user)?.src ?? user;
  try {
    return JSON.parse(readFileSync(src, 'utf8')) as Record<string, any>;
  } catch {
    return {};
  }
}

/** A path as the box shows it: the source of a file bound over it, `null` under a tmpfs mask, else the host path. */
function viewOf(l: Pick<HarnessLaunch, 'sandbox'>, p: string): string | null {
  if ((l.sandbox.maskDirs ?? []).some((m) => p === m || p.startsWith(`${m}/`))) return null;
  return l.sandbox.fileBinds?.find((b) => b.dest === p)?.src ?? p;
}

const readJson = (p: string | null): Record<string, any> => {
  if (!p) return {};
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>;
  } catch {
    return {};
  }
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);
const merge = (a: Record<string, any>, b: Record<string, any>): Record<string, any> => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(out[k]) && isObj(v) ? merge(out[k], v) : v;
  return out;
};

/**
 * GWP-710: the user layer with the workspace layer (`<cwd>/.gemini/settings.json` as the box shows it) on top, in the CLI's
 * order (user < workspace).
 */
export function effectiveSettingsWithWorkspace(
  l: Pick<HarnessLaunch, 'sandbox' | 'cmd'>,
): Record<string, any> {
  return merge(effectiveSettings(l), readJson(viewOf(l, join(l.sandbox.cwd, '.gemini', 'settings.json'))));
}

const entries = (p: string | null): string[] => {
  if (!p) return [];
  try {
    return readdirSync(p).sort();
  } catch {
    return [];
  }
};

/**
 * GWP-710: what the CLI would load at its start in this box: extensions (none with `-e none`), the user and workspace
 * commands, policies and agents, and the text of the first `.env` file `findEnvFile` picks (`<cwd>/.gemini/.env`, then the
 * home's `.gemini/.env` and `.env`).
 */
export function geminiEffectiveLoad(l: Pick<HarnessLaunch, 'sandbox' | 'cmd'>): {
  extensions: string[];
  commands: string[];
  policies: string[];
  agents: string[];
  env: string;
} {
  const home = l.cmd.env.GEMINI_CLI_HOME as string;
  const user = join(home, '.gemini');
  const ws = join(l.sandbox.cwd, '.gemini');
  const off = l.cmd.args.some((a, i) => a === '-e' && l.cmd.args[i + 1] === 'none');
  const both = (n: string) => [...entries(viewOf(l, join(user, n))), ...entries(viewOf(l, join(ws, n)))];
  let env = '';
  for (const p of [join(ws, '.env'), join(user, '.env'), join(home, '.env')]) {
    const v = viewOf(l, p);
    if (v && existsSync(v)) {
      env = readFileSync(v, 'utf8');
      break;
    }
  }
  return {
    extensions: off ? [] : entries(viewOf(l, join(user, 'extensions'))),
    commands: both('commands'),
    policies: both('policies'),
    agents: both('agents'),
    env,
  };
}

/**
 * The command a test launch hook runs instead of the box: the fake CLI learns the box's file binds (it reads the bound file
 * where the box would show it). The mount plan is built first, so a bind the real box would refuse fails here too.
 */
export function boxedCommand(l: HarnessLaunch): HarnessLaunch['cmd'] {
  harnessMounts(l.sandbox);
  atLaunch.set(l, readEffective(l));
  return {
    ...l.cmd,
    env: { ...l.cmd.env, AOM_TEST_FILE_BINDS: JSON.stringify(l.sandbox.fileBinds ?? []) },
  };
}
