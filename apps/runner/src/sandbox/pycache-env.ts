import { join } from 'node:path';

/**
 * Where Python writes its compiled files: the agent's own home, never next to the imported modules (a pinned tool folder
 * stays unchanged) and never the shared cache (one agent's compiled code is never loaded by another agent's Python).
 *
 * Kept in its own module with no imports beyond `node:path`: the box tool pins use it too, and loading the whole sandbox
 * environment module from there would pull the toolchain modules in early.
 */
export function pycacheEnv(home: string): { PYTHONPYCACHEPREFIX: string } {
  return { PYTHONPYCACHEPREFIX: join(home, '.cache', 'python-pycache') };
}
