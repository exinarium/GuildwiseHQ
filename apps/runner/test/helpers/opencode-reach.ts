import { sep } from 'node:path';
import { opencodeConfigDirs } from '../../src/adapters/opencode.ts';
import { type HarnessMountInput, harnessMounts } from '../../src/sandbox/harness-sandbox.ts';

/** A launch with the opencode command's environment and the box's sandbox input. */
type OpencodeLaunch = { cmd: { env: Record<string, string> }; sandbox: { home: string } };

const homeOf = (l: OpencodeLaunch): string => l.cmd.env.HOME ?? l.sandbox.home;

/** The config folders a launch's opencode reads (`opencodeConfigDirs`; `HOME` is the box home when the environment has none). */
export function configDirsOf(l: OpencodeLaunch): string[] {
  return opencodeConfigDirs({ ...l.cmd.env, HOME: homeOf(l) });
}

/**
 * Every config folder a launch's session can name from its environment: the ones its opencode reads and
 * `$HOME/.config/opencode`, the default global folder.
 */
export function reachableConfigDirsOf(l: OpencodeLaunch): string[] {
  return [...new Set([...configDirsOf(l), `${homeOf(l)}${sep}.config${sep}opencode`])];
}

const contains = (dir: string, p: string): boolean =>
  p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Whether a box can write `path`: the deepest of the box's mounts that holds it (the argv binds parents first, so the deepest,
 * and among equals the last, wins) is a writable bind. A path no mount holds is not in the box at all.
 */
export function writableIn(sandbox: HarnessMountInput, path: string): boolean {
  const mounts = harnessMounts(sandbox)
    .map((m, n) => ({ m, n }))
    .filter(({ m }) => contains(m.dest, path))
    .sort((a, b) => a.m.dest.length - b.m.dest.length || a.n - b.n);
  return mounts.at(-1)?.m.kind === 'bind';
}
