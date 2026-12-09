import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { FILES_TOKEN } from '@aom/shared';
import { UNIT_FILES_MAX, type UnitRun, withFiles } from './units.ts';

/** Over this share of a suite's test files, the related run is replaced by the directly covering tests. */
export const RELATED_SHARE_MAX = 0.5;
export const RELATED_SCOPE_BASE = "related scope too wide: ran the package's own tests";
/** The narrowed-run note: with the project's post-merge unit run on it names it; off, it promises no later run. */
export const relatedScopeNote = (postMergeUnits: boolean): string =>
  postMergeUnits ? `${RELATED_SCOPE_BASE}; the full unit suites run after the merge` : RELATED_SCOPE_BASE;
/** The scan gives up (no estimate: the run stays as today) past this many files or this long. */
export const RELATED_SCAN_FILES_MAX = 20_000;
export const RELATED_SCAN_MS = 5_000;
const FILE_BYTES_MAX = 1024 * 1024;

export interface RelatedScope {
  /** Test files in the suite folder. */
  suiteFiles: number;
  /** Test files the related run would select (transitive importers of a changed file, changed test files included). */
  wouldSelect: number;
  /** Changed test files + first-level importers + same-name tests, relative to the suite folder, sorted. */
  direct: string[];
}

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_TO_TS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

const IMPORT_RES: RegExp[] = [
  /\bimport\s+(?!type\b)[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bexport\s+(?!type\b)[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]/g,
  /\bvi\.(?:mock|doMock|importActual|importMock)\s*\(\s*['"]([^'"]+)['"]/g,
];

/** The relative specifiers a source text imports (type-only imports are erased by the test runner and skipped). */
export function relativeImports(text: string): string[] {
  const out = new Set<string>();
  for (const re of IMPORT_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const s = (m[1] as string).replace(/[?#].*$/, '');
      if (s.startsWith('./') || s.startsWith('../')) out.add(s);
    }
  }
  return [...out];
}

const stemOf = (file: string): string => {
  const base = posix
    .basename(file)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '')
    .replace(/\.[cm]?[jt]sx?$/, '');
  return base === 'index' ? posix.basename(posix.dirname(file)) : base;
};

async function walk(
  dir: string,
  limit: number,
  deadline: number,
  now: () => number,
): Promise<string[] | undefined> {
  const found: string[] = [];
  const stack: string[] = [''];
  while (stack.length) {
    if (now() > deadline) return undefined;
    const rel = stack.pop() as string;
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        stack.push(path);
      } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
        found.push(path);
        if (found.length > limit) return undefined;
      }
    }
  }
  return found;
}

/**
 * Estimates, by a static scan of the suite folder's relative imports (no test run), how many test files a related run
 * for `changed` (relative to `dir`) would select, and which test files cover the change directly. `undefined`: no estimate.
 */
export async function relatedScope(
  dir: string,
  changed: readonly string[],
  opts: { now?: () => number; filesMax?: number; scanMs?: number } = {},
): Promise<RelatedScope | undefined> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.scanMs ?? RELATED_SCAN_MS);
  const files = await walk(dir, opts.filesMax ?? RELATED_SCAN_FILES_MAX, deadline, now);
  if (!files) return undefined;
  const set = new Set(files);
  const tests = files.filter((f) => TEST_FILE.test(f));
  if (!tests.length) return undefined;

  const resolveSpec = (from: string, spec: string): string | undefined => {
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    if (base.startsWith('..')) return undefined;
    const cands = [base];
    const ext = posix.extname(base);
    for (const e of JS_TO_TS[ext] ?? []) cands.push(base.slice(0, -ext.length) + e);
    for (const e of EXTS) cands.push(base + e);
    for (const e of EXTS) cands.push(`${base}/index${e}`);
    return cands.find((c) => set.has(c));
  };

  const importers = new Map<string, Set<string>>();
  for (const f of files) {
    if (now() > deadline) return undefined;
    const size = (await stat(join(dir, f))).size;
    if (size > FILE_BYTES_MAX) continue;
    const text = await readFile(join(dir, f), 'utf8');
    for (const spec of relativeImports(text)) {
      const target = resolveSpec(f, spec);
      if (!target) continue;
      const s = importers.get(target) ?? new Set<string>();
      s.add(f);
      importers.set(target, s);
    }
  }

  const ch = changed.map((c) => posix.normalize(c.replace(/\\/g, '/')));
  const testSet = new Set(tests);
  const direct = new Set<string>();
  let wouldSelect: number;
  if (ch.some((c) => /^(?:package\.json|(?:vitest|vite)\.config\..+)$/.test(posix.basename(c)))) {
    wouldSelect = tests.length;
  } else {
    const seen = new Set<string>(ch);
    const queue = [...ch];
    while (queue.length) {
      const f = queue.shift() as string;
      for (const imp of importers.get(f) ?? []) {
        if (seen.has(imp)) continue;
        seen.add(imp);
        queue.push(imp);
      }
    }
    wouldSelect = [...seen].filter((f) => testSet.has(f)).length;
  }
  const stems = new Set<string>();
  for (const c of ch) {
    if (testSet.has(c)) {
      direct.add(c);
      continue;
    }
    stems.add(stemOf(c));
    for (const imp of importers.get(c) ?? []) if (testSet.has(imp)) direct.add(imp);
  }
  for (const t of tests) if (stems.has(stemOf(t))) direct.add(t);
  return { suiteFiles: tests.length, wouldSelect, direct: [...direct].sort() };
}

/** The run to make: `r` unchanged, or narrowed to the directly covering test files when the related run is too wide. */
export async function narrowUnitRun(
  r: UnitRun,
  dir: string,
  opts?: { now?: () => number; filesMax?: number; scanMs?: number },
): Promise<UnitRun> {
  if (r.whole) return r;
  const handoff = r.suite.handoffCmd;
  if (!handoff?.includes(FILES_TOKEN)) return r;
  try {
    const scope = await relatedScope(dir, r.files, opts);
    if (!scope || scope.wouldSelect <= RELATED_SHARE_MAX * scope.suiteFiles) return r;
    if (scope.direct.length > UNIT_FILES_MAX) return r;
    return {
      ...r,
      files: scope.direct,
      argv: withFiles(handoff, scope.direct),
      narrowed: { wouldSelect: scope.wouldSelect, suiteFiles: scope.suiteFiles, ran: scope.direct.length },
    };
  } catch {
    return r;
  }
}
