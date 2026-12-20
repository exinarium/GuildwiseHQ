import { z } from 'zod';

/**
 * Per-test-file results read from a CI log (Vitest's default reporter prints one line per test file), and the one path
 * rule that both CI evidence and a regression's own failures use, so a failing file and a CI file compare by the same
 * repository-relative key.
 */

export const CiTestFileSchema = z.object({
  /** Repository-relative, posix, no leading ./ */
  path: z.string().min(1).max(300),
  status: z.enum(['passed', 'failed', 'skipped']),
  tests: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
});
export type CiTestFile = z.infer<typeof CiTestFileSchema>;
/** Test files kept per CI run; more are dropped and the run is marked incomplete. */
export const CI_TEST_FILES_MAX = 6000;

/** A full commit sha (40 or 64 hex). Kept here so this file has no dependency on the delivery schemas. */
export const FULL_COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export const CiSourceEvidenceSchema = z.object({
  source: z.enum(['guildwise', 'hosted']),
  state: z.enum(['result', 'none', 'pending', 'not_configured', 'unavailable']),
  detail: z.string().max(300).optional(),
  jobs: z
    .array(
      z.object({
        name: z.string().max(120),
        status: z.enum(['passed', 'failed', 'timed_out', 'error', 'skipped', 'cancelled']),
        /** Link to the CI run or job. */
        url: z.string().max(500),
        filesComplete: z.boolean(),
        files: z.array(CiTestFileSchema).max(CI_TEST_FILES_MAX),
      }),
    )
    .max(60),
});
export type CiSourceEvidence = z.infer<typeof CiSourceEvidenceSchema>;

/** What the runner measured on GitHub Actions for one commit; it rides on the tester's failure report. */
export const HostedCiEvidenceSchema = CiSourceEvidenceSchema.extend({
  source: z.literal('hosted'),
  commit: z.string().regex(FULL_COMMIT_SHA),
});
export type HostedCiEvidence = z.infer<typeof HostedCiEvidenceSchema>;

export interface TestFileContext {
  /** Repository-relative folder the step ran in ('' = root). */
  cwd: string;
  /** Workspace package name -> repository-relative folder. */
  packages: Record<string, string>;
}

/**
 * The one path rule: a file name a log or a runner printed, relative to `folder` -> repository-relative posix path, or
 * null (empty, absolute, or leaving the repository).
 */
export function resolveTestFile(file: string, folder: string): string | null {
  const f = file.replace(/\\/g, '/').trim();
  if (!f || f.startsWith('/') || /^[A-Za-z]:\//.test(f)) return null;
  const out: string[] = [];
  for (const part of `${folder.replace(/\\/g, '/')}/${f}`.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.length ? out.join('/') : null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /;
const FILE_LINE =
  /^\s*([✓✔↓❯×✗])\s+(?:\|[^|]*\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\((\d+) tests?((?:\s*\|\s*\d+ (?:failed|skipped|passed))*)\)/;
const SUMMARY = /^\s*Test Files\s+.*\((\d+)\)\s*$/;
const PNPM_HEADER = /^>\s+(\S+)@\S+\s+\S+\s*(.*)$/;

/** Per-test-file results a log shows (Vitest). Never throws; unknown output gives { files: [], complete: false }. */
export function parseTestFileResults(
  log: string,
  ctx: TestFileContext,
): { files: CiTestFile[]; complete: boolean } {
  const dirs = Object.values(ctx.packages);
  const found: CiTestFile[] = [];
  let folder = ctx.cwd;
  let inRun = 0;
  let runs = 0;
  let complete = true;
  for (const raw of log.split(/\r?\n/)) {
    let line = raw.replace(ANSI, '').replace(TIMESTAMP, '');
    const header = PNPM_HEADER.exec(line);
    if (header) {
      const dir = ctx.packages[header[1]!];
      folder = dir ?? ctx.cwd;
      continue;
    }
    // pnpm recursive prefix: "<pkgDir> <script>: <output>"
    let lineFolder = folder;
    for (const d of dirs) {
      const prefix = `${d} `;
      if (d && line.startsWith(prefix)) {
        const colon = line.indexOf(': ', prefix.length);
        if (colon > 0 && !/\s/.test(line.slice(prefix.length, colon))) {
          lineFolder = d;
          line = line.slice(colon + 2);
          break;
        }
      }
    }
    const summary = SUMMARY.exec(line);
    if (summary) {
      runs++;
      if (inRun !== Number(summary[1])) complete = false;
      inRun = 0;
      continue;
    }
    const m = FILE_LINE.exec(line);
    if (!m) continue;
    const path = resolveTestFile(m[2]!, lineFolder);
    if (!path) {
      complete = false;
      continue;
    }
    const tests = Number(m[3]);
    const count = (name: string) =>
      Number(new RegExp(`(\\d+) ${name}`).exec(m[4] ?? '')?.[1] ?? 0);
    const failed = count('failed');
    const skipped = count('skipped');
    const sym = m[1]!;
    const status: CiTestFile['status'] =
      failed > 0 || sym === '❯' || sym === '×' || sym === '✗'
        ? 'failed'
        : sym === '↓' || (tests > 0 && skipped === tests)
          ? 'skipped'
          : 'passed';
    found.push({ path, status, tests, failed, skipped });
    inRun++;
  }
  if (inRun > 0) complete = false;
  return { files: mergeTestFiles(found), complete: complete && runs > 0 };
}

const RANK = { passed: 0, skipped: 1, failed: 2 } as const;

/** One entry per path: failed wins over skipped, skipped over passed; counts take the worst case. Sorted by path. */
export function mergeTestFiles(files: readonly CiTestFile[]): CiTestFile[] {
  const by = new Map<string, CiTestFile>();
  for (const f of files) {
    const cur = by.get(f.path);
    if (!cur) {
      by.set(f.path, { ...f });
      continue;
    }
    by.set(f.path, {
      path: f.path,
      status: RANK[f.status] > RANK[cur.status] ? f.status : cur.status,
      tests: Math.max(cur.tests, f.tests),
      failed: Math.max(cur.failed, f.failed),
      skipped: Math.max(cur.skipped, f.skipped),
    });
  }
  return [...by.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
