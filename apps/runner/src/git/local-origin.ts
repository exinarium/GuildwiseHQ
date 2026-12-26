import { realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Code kept on this computer lives in a bare git repository inside the runner's private data folder
 * (`<dataDir>/local-origins/`). No agent can reach that folder (the same as a remote host). A path outside it is never a
 * local origin, so the test-only `AOM_ALLOW_LOCAL_REMOTES` switch stays the only way to use other local paths.
 */
export const LOCAL_ORIGINS_DIR = 'local-origins';

let root: string | null = null;

/** Set once at start (and by tests) to the runner's data folder. */
export function setLocalOriginsRoot(dataDir: string | null): void {
  root = dataDir ? join(dataDir, LOCAL_ORIGINS_DIR) : null;
}

export const localOriginsRoot = (): string | null => root;

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** True only for a path inside the local origins folder (`..` and symlinks resolved). */
export function isRunnerLocalOrigin(url: string): boolean {
  if (!root || !url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+@[^/]+:/.test(url)) return false;
  const r = real(root);
  const p = real(url);
  return p === r || p.startsWith(r + sep);
}

export const LOCAL_ORIGIN_REFUSAL = "this project's code is kept on this computer; connect a git host first";
