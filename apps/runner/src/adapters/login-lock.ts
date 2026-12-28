import { mkdirSync, rmSync, statSync } from 'node:fs';

/**
 * A cross-process lock for the owner's login file (the runner may run twice, e.g. an update overlapping, and the owner's own
 * CLI may refresh at the same time). `mkdir` is atomic; a lock older than `staleMs` is broken. Best effort: after
 * `waitMs` the critical section runs anyway, because a login copy must never block a shift for long.
 */
export async function withFileLock<T>(
  lockDir: string,
  fn: () => T | Promise<T>,
  opts: { staleMs?: number; waitMs?: number; pollMs?: number } = {},
): Promise<T> {
  const staleMs = opts.staleMs ?? 10_000;
  const waitMs = opts.waitMs ?? 5_000;
  const pollMs = opts.pollMs ?? 25;
  const deadline = Date.now() + waitMs;
  let held = false;
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      held = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break; // unwritable folder: go without
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > staleMs) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // released between the two calls
      }
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    if (held) rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Runs `fn` holding each lock folder in turn (fixed order); each waits a bounded time and then goes on, so it never hangs. */
export function withFileLocks<T>(locks: readonly string[], fn: () => T | Promise<T>): Promise<T> {
  const [first, ...rest] = locks;
  if (!first) return Promise.resolve().then(fn);
  return withFileLock(first, () => withFileLocks(rest, fn));
}

/** Serialises copying and handing back a login among this runner's sessions, one chain per runtime. */
const chains: Record<'codex' | 'gemini', Promise<unknown>> = {
  codex: Promise.resolve(),
  gemini: Promise.resolve(),
};

/**
 * The one lock of a login folder: the runtime's in-process chain, then every file lock of `locks` (the runtime's
 * `def.lockFiles(folder)`, in that fixed order). Prepare, harvest, sign-out and removal all take it, so they never interleave.
 */
export function withLoginLock<T>(
  runtime: 'codex' | 'gemini',
  locks: readonly string[],
  fn: () => T | Promise<T>,
): Promise<T> {
  const run = () => withFileLocks(locks, fn);
  const next = chains[runtime].then(run, run);
  chains[runtime] = next.catch(() => undefined);
  return next;
}
