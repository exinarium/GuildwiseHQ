import { createRequire } from 'node:module';

/** Upper limit for the whole test once waits have extended it. */
export const TEST_TIMEOUT_CAP_MS = 15 * 60_000;

/** Head room so that a wait's own limit always fires before the test limit. */
export const WAIT_GRACE_MS = 5_000;

/** The part of Playwright's TestInfo used here (a fake in unit tests). */
export interface TimeoutTarget {
  readonly timeout: number;
  setTimeout(timeout: number): void;
}

export interface WaitBudgetOptions {
  /** The running test, or undefined when no test is running. */
  target?: () => TimeoutTarget | undefined;
  now?: () => number;
  capMs?: number;
  graceMs?: number;
}

// Playwright is loaded on first use and only inside a Playwright worker, so that bundles of support files (the scripted
// runner host) never pull it in.
function runningTest(): TimeoutTarget | undefined {
  if (process.env.TEST_WORKER_INDEX === undefined) return undefined;
  try {
    const { test } = createRequire(import.meta.url)('@playwright/test') as typeof import('@playwright/test');
    return test.info();
  } catch {
    return undefined; // global setup, worker fixture, plain script, unit test
  }
}

interface WaitWindow {
  /** The test's limit when the window opened. */
  base: number;
  /** The clock when the window opened. */
  openedAt: number;
  /** Overlapping waits still running. */
  active: number;
  /** The extension currently applied, measured from `openedAt`. */
  reserved: number;
}

/**
 * Makes the limit of the running test follow its waits: while a wait runs, the test may run until the wait's own limit
 * (plus a grace) has passed; when the last overlapping wait ends, the test keeps only the time it really waited.
 * The wait keeps its own limit and its own message; the extension never stretches a single wait.
 */
export function createWaitBudget(options: WaitBudgetOptions = {}) {
  const target = options.target ?? runningTest;
  const now = options.now ?? Date.now;
  const cap = options.capMs ?? TEST_TIMEOUT_CAP_MS;
  const grace = options.graceMs ?? WAIT_GRACE_MS;
  const windows = new WeakMap<TimeoutTarget, WaitWindow>();

  // Never above the cap, and never lower than the limit the test already had.
  const capped = (w: WaitWindow, value: number) => Math.min(value, Math.max(cap, w.base));

  return async function withWaitBudget<T>(limitMs: number, wait: () => Promise<T>): Promise<T> {
    const info = target();
    if (!info || info.timeout === 0 || !Number.isFinite(limitMs) || limitMs <= 0) return wait();
    const startedAt = now();
    let w = windows.get(info);
    if (!w) {
      w = { base: info.timeout, openedAt: startedAt, active: 0, reserved: 0 };
      windows.set(info, w);
    }
    const win = w;
    win.active += 1;
    // Reserve: the test may run until this wait's own limit (plus grace) has passed.
    const horizon = startedAt - win.openedAt + limitMs + grace;
    if (horizon > win.reserved) {
      win.reserved = horizon;
      info.setTimeout(capped(win, win.base + horizon));
    }
    try {
      return await wait();
    } finally {
      win.active -= 1;
      if (win.active === 0) {
        if (windows.get(info) === win) windows.delete(info);
        // Settle: keep only the time really spent waiting.
        info.setTimeout(capped(win, win.base + (now() - win.openedAt)));
      }
    }
  };
}

/** Extends the running test's limit by the time `wait` really takes. */
export const withWaitBudget = createWaitBudget();
