import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { FILES_TOKEN, type IntegrationSuite } from '@aom/shared';

/** More changed files than this in one suite: its whole command runs instead (within the handoff time limit). */
export const UNIT_FILES_MAX = 200;

export interface UnitRun {
  suite: IntegrationSuite;
  /** The command line to run (the handoff command with the files, or the whole suite). */
  argv: string[];
  /** The files given to it, relative to the suite's folder (empty for a whole-suite run). */
  files: string[];
  /** The whole suite runs (more than `UNIT_FILES_MAX` files). */
  whole: boolean;
  /** Set when the related selection was too wide and only the directly covering tests run (GWP-117). */
  narrowed?: { wouldSelect: number; suiteFiles: number; ran: number };
}

const norm = (p: string): string => posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\/|\/+$/g, '');

/**
 * Which unit tests a builder's handoff runs ("keep it at files changed"): per confirmed unit suite with a handoff command,
 * the card's changed paths that still exist at the head and lie in the suite's folder (a path in nested suite folders
 * belongs to the deepest one), relative to that folder, in place of `{files}`. The project's runner finds the related tests
 * (`vitest related`, `jest --findRelatedTests`). A suite with no such path has nothing to run; a suite without a handoff
 * command is not here (it runs at regression). Dependents in other folders are left to regression.
 */
export function handoffUnitRuns(
  units: readonly IntegrationSuite[],
  changed: readonly string[],
  exists: (rel: string) => boolean,
): UnitRun[] {
  const withCmd = units.filter((u) => u.kind === 'unit' && u.handoffCmd?.length);
  const dirOf = (u: IntegrationSuite): string => {
    const d = norm(u.cwd || '.');
    return d === '.' ? '' : d;
  };
  const byPath = new Map<IntegrationSuite, string[]>();
  for (const raw of changed) {
    const p = norm(raw);
    if (!p || p.startsWith('..') || !exists(p)) continue;
    let best: IntegrationSuite | undefined;
    let bestLen = -1;
    for (const u of withCmd) {
      const d = dirOf(u);
      const inside = d === '' || p === d || p.startsWith(`${d}/`);
      if (inside && d.length > bestLen) {
        best = u;
        bestLen = d.length;
      }
    }
    if (!best) continue;
    const d = dirOf(best);
    const rel = d === '' ? p : posix.relative(d, p);
    if (!rel) continue;
    const list = byPath.get(best) ?? [];
    list.push(rel);
    byPath.set(best, list);
  }
  const out: UnitRun[] = [];
  for (const u of withCmd) {
    const files = byPath.get(u);
    if (!files?.length) continue;
    if (files.length > UNIT_FILES_MAX) {
      out.push({ suite: u, argv: [...u.cmd], files: [], whole: true });
      continue;
    }
    // `{files}` is a whole argument (validated with the settings): each file becomes one argument; a name that starts
    // with `-` is given as `./-name` so the test runner cannot read it as an option. An argument that only contains
    // the token (settings saved before the validation) is not run at handoff: the whole suite runs instead.
    const handoff = u.handoffCmd as string[];
    if (handoff.some((a) => a !== FILES_TOKEN && a.includes(FILES_TOKEN))) {
      out.push({ suite: u, argv: [...u.cmd], files: [], whole: true });
      continue;
    }
    out.push({ suite: u, argv: withFiles(handoff, files), files, whole: false });
  }
  return out;
}

/** The handoff command with `{files}` replaced by the files; a name that starts with `-` is given as `./-name`. */
export function withFiles(handoff: readonly string[], files: readonly string[]): string[] {
  const argv: string[] = [];
  for (const a of handoff) {
    if (a === FILES_TOKEN) argv.push(...files.map((f) => (f.startsWith('-') ? `./${f}` : f)));
    else argv.push(a);
  }
  return argv;
}

/** The failing test files a unit run's output names (`FAIL <file>` lines of vitest and jest), in order, once each. */
export function failingTestFiles(output: string): string[] {
  const out: string[] = [];
  for (const m of output.matchAll(/^\s*(?:[✗×❯]\s*)?FAIL\s+(?:\|[^|]*\|\s+)?(\S+?\.[cm]?[jt]sx?)\b/gm)) {
    const f = m[1] as string;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

/**
 * Whether a unit run's output (possibly cut off by a timeout) shows a failing test, and which test files. Conservative:
 * when unsure it is a failure (that only refuses, as before). Vitest in a non-TTY run prints its `FAIL` lines only in the
 * final summary, which a killed run never reaches, so a cut-off output is also read for `file (N tests | M failed)`
 * lines, a `×` / `✕` test mark and a summary count of failures.
 */
export function failureSeen(output: string): { seen: boolean; files: string[] } {
  const files = failingTestFiles(output);
  let seen = files.length > 0;
  for (const m of output.matchAll(
    /^\s*[❯›>]?\s*(\S+\.[cm]?[jt]sx?)\s+\(\d+ tests?(?:\s*\|\s*\d+ skipped)?\s*\|\s*[1-9]\d* failed/gm,
  )) {
    seen = true;
    const f = m[1] as string;
    if (!files.includes(f)) files.push(f);
  }
  if (/^\s*[×✗✕]\s+\S/m.test(output)) seen = true;
  if (/\b[1-9]\d* failed\b/i.test(output)) seen = true;
  return { seen, files };
}

export interface UnitCounts {
  tests?: { failed: number; passed: number; total: number };
  files?: { failed: number; passed: number; total: number };
}

const countsOf = (line: string): { failed: number; passed: number; total: number } | undefined => {
  const failed = Number(/(\d+)\s+failed/.exec(line)?.[1] ?? 0);
  const passed = Number(/(\d+)\s+passed/.exec(line)?.[1] ?? 0);
  const total = Number(/\((\d+)\)\s*$/.exec(line)?.[1] ?? /(\d+)\s+total/.exec(line)?.[1] ?? Number.NaN);
  if (!/\d+\s+(failed|passed)/.test(line)) return undefined;
  return { failed, passed, total: Number.isNaN(total) ? failed + passed : total };
};

/**
 * The real pass/fail counts a unit run printed: vitest (`Tests  1 failed | 11 passed (12)`, `Test Files  ...`) or jest
 * (`Tests:       1 failed, 11 passed, 12 total`, `Test Suites: ...`). The last summary wins. Empty when nothing matched.
 */
export function unitCounts(output: string): UnitCounts {
  const out: UnitCounts = {};
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^(Test Files|Test Suites:|Tests:?)\s+(.*)$/.exec(line);
    if (!m) continue;
    const c = countsOf(m[2] as string);
    if (!c) continue;
    if (m[1] === 'Test Files' || m[1] === 'Test Suites:') out.files = c;
    else out.tests = c;
  }
  return out;
}

/**
 * `AOM_TEST_RUN_ID` of one handoff unit run (GWP-248): `c` + 8 of the shift id + 8 of the head + 4 random hex, lowercase
 * `[a-z0-9]` (21 characters), so a suite's per-run database name (`aom_test_<id>`) stays short and never collides with
 * another shift's run, another run of the same shift, or the regression run (which has none).
 */
export function checkRunId(shiftId: string, sha: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return `c${clean(shiftId).slice(0, 8)}${clean(sha).slice(0, 8)}${randomBytes(2).toString('hex')}`;
}

/**
 * `AOM_TEST_RUN_ID` of one suite launch of a post-merge unit run: `p` + 8 of the run id + 8 of the head + 4 random hex,
 * lowercase `[a-z0-9]` (21 characters), distinct per suite launch and never equal to a handoff run's (`c`).
 */
export function postMergeRunId(runId: string, sha: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return `p${clean(runId).slice(0, 8)}${clean(sha).slice(0, 8)}${randomBytes(2).toString('hex')}`;
}

/** The most assertion output kept per failing test (lines, characters). */
const MESSAGE_LINES = 40;
export const FAILING_MESSAGE_MAX = 1500;

function messageOf(lines: string[]): string {
  const kept = lines.map((l) => l.replace(/\s+$/, ''));
  while (kept.length > 0 && kept[0] === '') kept.shift();
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
  const text = kept.slice(0, MESSAGE_LINES).join('\n');
  return text.length > FAILING_MESSAGE_MAX ? `${text.slice(0, FAILING_MESSAGE_MAX - 1)}…` : text;
}

/**
 * The failing tests a unit run's output names, file and test name (at most `max`), each with its assertion output (at
 * most 40 lines and 1500 characters): vitest `FAIL  <file> > a > b` headers followed by the error block up to the next
 * `⎯` rule (name `a > b`), jest `FAIL <file>` blocks followed by `● a › b` blocks, and a `FAIL <file>` with no test line
 * (name '').
 */
export function failingTests(
  output: string,
  max = 50,
): Array<{ file: string; name: string; message?: string }> {
  const out: Array<{ file: string; name: string; message: string }> = [];
  const add = (file: string, name: string): number => {
    const same = out.findIndex((t) => t.file === file && t.name === name);
    if (same >= 0) return same;
    if (name) {
      // a named test replaces the bare file entry
      const bare = out.findIndex((t) => t.file === file && t.name === '');
      if (bare >= 0) out.splice(bare, 1);
    } else {
      const any = out.findIndex((t) => t.file === file);
      if (any >= 0) return -1;
    }
    if (out.length >= max) return -1;
    out.push({ file, name, message: '' });
    return out.length - 1;
  };
  let jestFile: string | null = null;
  // the entry whose output is being collected, and its lines
  let current: { file: string; name: string } | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (current) {
      const t = out.find((x) => x.file === current?.file && x.name === current?.name);
      // keep the first non-empty message
      if (t && !t.message) t.message = messageOf(buf);
    }
    current = null;
    buf = [];
  };
  for (const raw of output.split(/\r?\n/)) {
    const m = /^\s*(?:[✗×❯]\s*)?FAIL\s+(?:\|[^|]*\|\s+)?(\S+?\.[cm]?[jt]sx?)\b(.*)$/.exec(raw);
    if (m) {
      flush();
      const file = m[1] as string;
      const rest = (m[2] as string).trim();
      const name = rest.startsWith('>')
        ? rest
            .slice(1)
            .replace(/\s+\[[^\]]*\]\s*$/, '')
            .replace(/\s+\d+m?s\s*$/, '')
            .trim()
        : '';
      const n = name.slice(0, 300);
      if (add(file, n) >= 0) current = { file, name: n };
      jestFile = name ? null : file;
      continue;
    }
    const j = /^\s*●\s+(.+?)\s*$/.exec(raw);
    if (j && jestFile && !/^Console\b/.test(j[1] as string)) {
      flush();
      const n = (j[1] as string).replace(/\s+›\s+/g, ' > ').slice(0, 300);
      if (add(jestFile, n) >= 0) current = { file: jestFile, name: n };
      continue;
    }
    if (
      /^\s*⎯{3,}/.test(raw) ||
      /^\s*(?:Test Files|Tests|Test Suites|Snapshots|Start at|Duration)\s/.test(raw)
    ) {
      flush();
      continue;
    }
    if (current && buf.length < MESSAGE_LINES * 4) buf.push(raw);
  }
  flush();
  return out.map((t) => (t.message ? t : { file: t.file, name: t.name }));
}
