import { afterAll } from 'vitest';
import { makeHomeTemp, removeTree } from './tmp-root.ts';

/**
 * Home temp folders (runner-bare-bin S1): fake runtime binaries live outside every temp root (the box refuses a binary
 * under `/tmp`, the system tmp, the agent tmp root or the runner data root): a mode 0700 folder under the test root (`homeTestRoot()` in tmp-root.ts).
 */
const made = new Set<string>();

// Registered at import (collection time): runs once after each test file that imports this module. A hook registered
// from inside a running test is dropped by vitest, which is why the folders used to leak.
afterAll(() => {
  for (const d of made) removeTree(d);
  made.clear();
});

/** A 0700 folder under the test root, removed after the file. Call it inside a test or hook, never at module load. */
export function homeTemp(prefix: string): string {
  const d = makeHomeTemp(prefix);
  made.add(d);
  return d;
}

export function removeHomeTemp(d: string): void {
  if (!d) return;
  removeTree(d);
  made.delete(d);
}

export function binHome(): string {
  return homeTemp('bin-');
}
