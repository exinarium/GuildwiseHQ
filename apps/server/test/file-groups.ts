// How the server test files are split over the vitest projects, and how many workers run them. Loaded by vitest.config.ts.
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

/**
 * AOM_TEST_WORKERS: a whole number of at least 1 (capped at the CPU count). Default: half of the CPUs, 1 to 8. The suite
 * holds about 98 minutes of test time, so a quarter of a 16-CPU workstation (4 workers, about 25 minutes) leaves too little
 * room under the 30-minute check; 8 workers measured 12.6 minutes. Lower it on a busy machine.
 */
export function resolveWorkers(raw: string | undefined, cpus = availableParallelism()): number {
  if (raw === undefined || raw.trim() === '') return Math.max(1, Math.min(8, Math.floor(cpus / 2)));
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`AOM_TEST_WORKERS must be a whole number of at least 1, got "${raw}"`);
  }
  return Math.min(n, Math.max(1, cpus));
}

// A file that patches modules or process state must not share a worker's module graph with other files.
export const PATCHES_SHARED_STATE =
  /\bvi\.(mock|doMock|unmock|spyOn|stubGlobal|stubEnv|useFakeTimers)\b|\w+For(Tests?|Testing)\(|process\.env\.[A-Za-z0-9_]+\s*=(?!=)|\bdelete process\.env\b|globalThis\.\w+\s*=(?!=)|\bprocess\.(umask|chdir)\(/;

/** Files that need their own worker though the pattern does not see it: file → why. */
export const ISOLATED: Record<string, string> = {};
/** Files that must run alone, before everything else (nothing of the run loads the database server yet): file → why. */
export const SEQUENTIAL: Record<string, string> = {
  'test/run-database.test.ts':
    'creates and drops databases on the test server: next to the workers cloning theirs (CREATE DATABASE ... TEMPLATE) its own CREATE DATABASE and DROP DATABASE (each waits for a checkpoint) went past the 30 s hook and test timeouts with 8 workers, and once even alone after the other files',
  'test/remote-worker-heartbeat.test.ts':
    'CPU timing: the late-heartbeat test expects the render to have reached its voice step within one fake-timer advance; with 8 busy workers the real async work before it was still running (step input), in two parallel runs; it passes alone and on the original config',
  'test/forms-offline-flow.test.ts':
    'CPU timing: the journey case reads the offline-link desk notice right after the sweep; with 8 busy workers it was not written yet (and once a resetDb deadlock), in two parallel runs; it passes alone and on the original config',
};

export type FileGroups = { shared: string[]; isolated: string[]; sequential: string[] };

/** Pure: sorts test files (paths relative to the package, e.g. test/x.test.ts) into the three projects. */
export function groupFiles(
  files: ReadonlyArray<{ path: string; source: string }>,
  opts: { isolateAll: boolean; isolated?: Record<string, string>; sequential?: Record<string, string> },
): FileGroups {
  const isolatedList = opts.isolated ?? ISOLATED;
  const sequentialList = opts.sequential ?? SEQUENTIAL;
  const out: FileGroups = { shared: [], isolated: [], sequential: [] };
  for (const f of files) {
    if (f.path in sequentialList) out.sequential.push(f.path);
    else if (opts.isolateAll || f.path in isolatedList || PATCHES_SHARED_STATE.test(f.source))
      out.isolated.push(f.path);
    else out.shared.push(f.path);
  }
  return out;
}

/** Reads every *.test.ts under <root>/test and groups it. */
export function groupTestFiles(root: string, opts: { isolateAll: boolean }): FileGroups {
  const files: { path: string; source: string }[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(p);
      } else if (e.name.endsWith('.test.ts')) {
        files.push({ path: p, source: readFileSync(join(root, p), 'utf8') });
      }
    }
  };
  walk('test');
  files.sort((a, b) => a.path.localeCompare(b.path));
  return groupFiles(files, opts);
}
