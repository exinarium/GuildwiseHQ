import { readFileSync } from 'node:fs';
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
