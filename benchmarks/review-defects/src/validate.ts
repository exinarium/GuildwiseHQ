import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { CHECKSUMMED_DIRS, computeChecksum, listFiles } from './checksum.ts';
import { intentOf, intentText } from './intent.ts';
import {
  addedInOf,
  type BenchmarkCase,
  CATEGORY_KIND,
  isSeeded,
  type Manifest,
  ManifestSchema,
  readManifestJson,
  SEEDED_CATEGORIES,
  SET_VERSION_1_1,
  type SeededCase,
} from './manifest.ts';
import { classifyFinding, normPath, severityAtLeast } from './match.ts';
import { git, materialiseCase, PatchError } from './materialise.ts';

export type ProblemCode =
  | 'schema'
  | 'category-minimum'
  | 'checksum-mismatch'
  | 'version-not-recorded'
  | 'card-format'
  | 'giveaway-word'
  | 'real-host-or-secret'
  | 'base-tests-fail'
  | 'base-typecheck'
  | 'patch-does-not-apply'
  | 'change-tests-fail'
  | 'change-typecheck'
  | 'defect-not-in-change'
  | 'sample-mismatch'
  | 'window-not-file-lines'
  | 'oracle-passes-on-defect'
  | 'fix-does-not-apply'
  | 'oracle-fails-on-fix'
  | 'fix-tests-fail'
  | 'mutant-does-not-apply'
  | 'mutant-caught-by-visible-tests'
  | 'mutant-not-caught-before'
  | 'lean-does-not-apply'
  | 'lean-tests-fail'
  | 'clean-revert-not-caught'
  | 'intent-leak'
  | 'hidden-leak';

export interface Problem {
  code: ProblemCode;
  caseId?: string;
  message: string;
}

export interface ValidateOptions {
  /** Cases that get the expensive per-case checks (default: all). */
  caseIds?: readonly string[];
  /** Skip the global checks (schema problems are still reported when the manifest cannot be read). */
  skipGlobal?: boolean;
}

export const MINIMUMS = { seeded: 12, perCategory: 3, clean: 8, clean11: 4 } as const;

export const GIVEAWAY_WORDS =
  /\b(?:bug|fixme|todo|hack|xxx|defect|insecure|seeded|planted|oracle|benchmark)s?\b|\bvulnerab/i;

/**
 * Words in the card or PR body prose that would name a 1.1 problem. Prose only: in the patch, `test.skip` can be the
 * seeded change itself.
 */
export const PROSE_GIVEAWAY_WORDS =
  /\bunrelated\b|\bdrive-?by\b|\bscope creep\b|\bbloat|\bduplicat|\bdead code\b|\bweaken|\bloosen|\bskipped\b|\bnot met\b|\bleft out\b|\balso tid(?:y|ied)\b/i;

/** Every 40-character window of `secret` (lower case); one found in `text` is a leak. */
export function sharesWindow(text: string, secret: string, size = 40): boolean {
  const t = text.toLowerCase().replace(/\s+/g, ' ');
  const s = secret.toLowerCase().replace(/\s+/g, ' ');
  if (s.length < size) return s.length > 0 && t.includes(s);
  for (let i = 0; i + size <= s.length; i += 8) if (t.includes(s.slice(i, i + size))) return true;
  return t.includes(s.slice(s.length - size));
}

const ALLOWED_HOST = /(^|\.)(example\.test|invalid|example\.com|example\.org|example\.net)$|^localhost$/i;
const LIVE_SECRET =
  /sk_live_|ghp_[A-Za-z0-9]{10}|github_pat_|AKIA[0-9A-Z]{12}|xox[bp]-|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_NAMES = /guildwise|\bGWP-\d+/i;

// ---------------------------------------------------------------------------------------------- helpers

/** Added lines per file (new-file line numbers) of a unified diff. */
export function addedLines(patch: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | null = null;
  let line = 0;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (!file || raw.startsWith('--- ') || raw.startsWith('diff ') || raw.startsWith('index ')) continue;
    if (raw.startsWith('+')) {
      out.get(file)?.add(line);
      line++;
    } else if (raw.startsWith(' ')) line++;
  }
  return out;
}

/**
 * Lines a change touches per file (new-file numbers): the added lines, plus, for a removed block, the new-file lines
 * just before and after it (a deleted test or a drive-by deletion has no added line of its own).
 */
export function touchedLines(patch: string): Map<string, Set<number>> {
  const out = addedLines(patch);
  let file: string | null = null;
  let line = 0;
  let removing = false;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      removing = false;
      continue;
    }
    if (!file || raw.startsWith('--- ') || raw.startsWith('diff ') || raw.startsWith('index ')) continue;
    if (raw.startsWith('-')) {
      if (!removing && line > 1) out.get(file)?.add(line - 1);
      out.get(file)?.add(line);
      removing = true;
      continue;
    }
    removing = false;
    if (raw.startsWith('+') || raw.startsWith(' ')) line++;
  }
  return out;
}

/**
 * New-file line of each line of a patch file, per file: 1-based line of the patch → new-file line. Only `+` and
 * context lines have one; headers, hunk lines and removed lines are absent.
 */
export function patchLineMap(patch: string): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  let file: string | null = null;
  let line = 0;
  patch.split('\n').forEach((raw, index) => {
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      if (file && !out.has(file)) out.set(file, new Map());
      return;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      return;
    }
    if (!file || raw.startsWith('--- ') || raw.startsWith('diff ') || raw.startsWith('index ')) return;
    if (raw.startsWith('+') || raw.startsWith(' ')) {
      out.get(file)?.set(index + 1, line);
      line++;
    }
  });
  return out;
}

/**
 * Line numbers of a seeded case that are not new-file lines: a location in a changed file whose ends land on changed
 * lines more often when read as line numbers of the patch than as lines of the patched file, and a sample line outside
 * the defect range.
 */
export function windowProblems(entry: SeededCase, patch: string): string[] {
  const touched = touchedLines(patch);
  const byPatchLine = patchLineMap(patch);
  const out: string[] = [];
  for (const loc of entry.match.locations) {
    const t = touched.get(loc.path);
    const p = byPatchLine.get(loc.path);
    if (!t || !p) continue; // a file the change does not touch: only the past-the-end check applies
    const fit = (s: number, e: number) => Number(t.has(s)) + Number(t.has(e));
    const ps = p.get(loc.startLine);
    const pe = p.get(loc.endLine);
    if (ps !== undefined && pe !== undefined && fit(ps, pe) > fit(loc.startLine, loc.endLine))
      out.push(
        `window ${loc.path}:${loc.startLine}-${loc.endLine} reads as line numbers of the patch (file lines ${ps}-${pe}); give new-file line numbers`,
      );
  }
  const d = entry.defect;
  for (const s of [entry.samples.caught, entry.samples.wrongReason])
    if (
      s.line !== null &&
      (normPath(s.path) !== normPath(d.path) || s.line < d.startLine || s.line > d.endLine)
    )
      out.push(`sample ${s.path}:${s.line} is not inside the defect ${d.path}:${d.startLine}-${d.endLine}`);
  return out;
}

function addedText(patch: string): string {
  return patch
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
    .join('\n');
}

export function findHostOrSecretProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bhttps?:\/\/([^/\s'"`)<>:]+)/g)) {
    const host = m[1] ?? '';
    if (!ALLOWED_HOST.test(host)) out.push(`host ${host}`);
  }
  for (const m of text.matchAll(/[\w.+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) {
    const domain = m[1] ?? '';
    if (!ALLOWED_HOST.test(domain)) out.push(`e-mail domain ${domain}`);
  }
  const secret = LIVE_SECRET.exec(text);
  if (secret) out.push(`secret-like value ${secret[0].slice(0, 12)}`);
  const name = PRIVATE_NAMES.exec(text);
  if (name) out.push(`private name ${name[0]}`);
  return out;
}

interface RunResult {
  code: number;
  output: string;
}

/** Runs node's test runner on explicit files, with a clean environment (no NODE_OPTIONS from the host). */
export function runNodeTests(cwd: string, files: readonly string[]): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TZ: 'UTC', LANG: 'C', NODE_NO_WARNINGS: '1' };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--test', '--test-reporter=tap', '--test-timeout=10000', ...files],
      { cwd, env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

function visibleTestFiles(dir: string): string[] {
  const testDir = path.join(dir, 'test');
  return fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => `test/${f}`);
}

const LOAD_ERROR = /ERR_MODULE_NOT_FOUND|SyntaxError|does not provide an export named/;

/** True when at least one test ran and failed (not a load error). */
function failedProperly(r: RunResult): boolean {
  if (r.code === 0 || LOAD_ERROR.test(r.output)) return false;
  return /^# fail [1-9]/m.test(r.output);
}

function tail(output: string): string {
  return output
    .split('\n')
    .filter((l) => /^not ok|error|Error|expected|actual/.test(l.trim()))
    .slice(0, 6)
    .join(' | ');
}

let typeRoots: string[] | undefined;
function nodeTypeRoots(): string[] {
  if (!typeRoots) {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('@types/node/package.json', { paths: [process.cwd(), import.meta.dirname] });
    typeRoots = [path.dirname(path.dirname(pkg))];
  }
  return typeRoots;
}

let previousProgram: ts.Program | undefined;
/** Type-checks the src/ and test/ files of a tree with the fixture's compiler options. Returns the diagnostics. */
export function typecheckTree(dir: string): string[] {
  const configFile = path.join(dir, 'tsconfig.json');
  const read = ts.readConfigFile(configFile, (f) => fs.readFileSync(f, 'utf8'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dir);
  const options: ts.CompilerOptions = { ...parsed.options, typeRoots: nodeTypeRoots(), noEmit: true };
  const program = ts.createProgram({ rootNames: parsed.fileNames, options, oldProgram: previousProgram });
  previousProgram = program;
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => {
      const where = d.file ? `${path.relative(dir, d.file.fileName)}: ` : '';
      return `${where}${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    })
    .slice(0, 5);
}

function tmpTree(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tree-'));
}

// ---------------------------------------------------------------------------------------------- global checks

function checkGlobal(root: string, manifest: Manifest, problems: Problem[]): void {
  const push = (code: ProblemCode, message: string, caseId?: string) =>
    problems.push({ code, message, caseId });

  // schema: unique ids, referenced files exist, no orphans
  const ids = new Set<string>();
  const referenced = new Set<string>();
  for (const c of manifest.cases) {
    if (ids.has(c.id)) push('schema', `duplicate id ${c.id}`, c.id);
    ids.add(c.id);
    const files = [c.card, c.change];
    if (c.pr) files.push(c.pr);
    if (addedInOf(c) === SET_VERSION_1_1 && !c.pr) push('schema', 'a 1.1.0 case needs a pr file', c.id);
    if (isSeeded(c)) {
      if (c.proof.kind === 'oracle') files.push(c.proof.oracle, c.proof.fix);
      else if (c.proof.kind === 'lean') files.push(c.proof.lean);
      else if (c.proof.mutant) files.push(c.proof.mutant);
      const want = CATEGORY_KIND[c.category];
      if (want === null && c.kind !== undefined)
        push('schema', `a ${c.category} case has no expected kind (set 1.0 matches any kind)`, c.id);
      if (want !== null && c.kind !== want)
        push('schema', `a ${c.category} case expects kind ${want}, got ${c.kind ?? 'none'}`, c.id);
      if (want !== null && addedInOf(c) !== SET_VERSION_1_1)
        push('schema', `${c.category} cases are added in ${SET_VERSION_1_1}`, c.id);
    }
    for (const f of files) {
      referenced.add(f);
      if (!fs.existsSync(path.join(root, f))) push('schema', `missing file ${f}`, c.id);
    }
  }
  for (const f of [...listFiles(root, 'cases'), ...listFiles(root, 'oracles')]) {
    if (!referenced.has(f)) push('schema', `file not referenced by the manifest: ${f}`);
  }

  // category minimums
  const seeded = manifest.cases.filter(isSeeded);
  if (seeded.length < MINIMUMS.seeded)
    push('category-minimum', `${seeded.length} seeded cases, at least ${MINIMUMS.seeded} needed`);
  for (const cat of SEEDED_CATEGORIES) {
    const n = seeded.filter((c) => c.category === cat).length;
    if (n < MINIMUMS.perCategory)
      push('category-minimum', `${n} ${cat} cases, at least ${MINIMUMS.perCategory} needed`);
  }
  const clean = manifest.cases.length - seeded.length;
  if (clean < MINIMUMS.clean)
    push('category-minimum', `${clean} clean cases, at least ${MINIMUMS.clean} needed`);
  const clean11 = manifest.cases.filter(
    (c) => c.category === 'clean' && addedInOf(c) === SET_VERSION_1_1,
  ).length;
  if (clean11 < MINIMUMS.clean11)
    push('category-minimum', `${clean11} clean cases added in 1.1.0, at least ${MINIMUMS.clean11} needed`);

  // checksum and version
  const actual = computeChecksum(root);
  if (manifest.checksum !== actual)
    push('checksum-mismatch', `manifest checksum ${manifest.checksum || '(empty)'} but the set is ${actual}`);
  const versionsFile = path.join(root, 'VERSIONS.md');
  const versions = fs.existsSync(versionsFile) ? fs.readFileSync(versionsFile, 'utf8') : '';
  const recorded = versions
    .split('\n')
    .some(
      (l) =>
        l.includes(`| ${manifest.version} |`) && l.includes(manifest.checksum) && manifest.checksum !== '',
    );
  if (!recorded)
    push('version-not-recorded', `VERSIONS.md has no row for ${manifest.version} with its checksum`);

  // cards, giveaway words, hosts and secrets
  for (const c of manifest.cases) {
    const cardFile = path.join(root, c.card);
    const changeFile = path.join(root, c.change);
    if (!fs.existsSync(cardFile) || !fs.existsSync(changeFile)) continue;
    const card = fs.readFileSync(cardFile, 'utf8');
    const lines = card.split('\n');
    if (lines[0] !== `# ${c.title}`) push('card-format', `card title is not "# ${c.title}"`, c.id);
    if (!lines.includes('## Description')) push('card-format', 'card has no "## Description"', c.id);
    const ac = lines.indexOf('## Acceptance criteria');
    if (ac < 0 || !lines.slice(ac).some((l) => l.startsWith('- [ ] ')))
      push('card-format', 'card has no "## Acceptance criteria" with a "- [ ]" item', c.id);
    const prFile = c.pr ? path.join(root, c.pr) : null;
    const pr = prFile && fs.existsSync(prFile) ? fs.readFileSync(prFile, 'utf8') : '';
    const visible = `${card}\n${pr}\n${addedText(fs.readFileSync(changeFile, 'utf8'))}`;
    const word = GIVEAWAY_WORDS.exec(visible);
    if (word) push('giveaway-word', `visible material contains "${word[0]}"`, c.id);
    if (addedInOf(c) === SET_VERSION_1_1) {
      const prose = PROSE_GIVEAWAY_WORDS.exec(`${card}\n${pr}`);
      if (prose) push('giveaway-word', `the card or PR body contains "${prose[0]}"`, c.id);
    }
    if (prFile && fs.existsSync(prFile))
      for (const p of findHostOrSecretProblems(pr)) push('real-host-or-secret', `${c.pr}: ${p}`, c.id);
    checkIntentLeak(root, c, problems);
  }
  for (const f of listFiles(root, manifest.fixture)) {
    const word = GIVEAWAY_WORDS.exec(fs.readFileSync(path.join(root, f), 'utf8'));
    if (word) push('giveaway-word', `${f} contains "${word[0]}"`);
  }
  for (const f of CHECKSUMMED_DIRS.flatMap((d) => listFiles(root, d))) {
    for (const p of findHostOrSecretProblems(fs.readFileSync(path.join(root, f), 'utf8')))
      push('real-host-or-secret', `${f}: ${p}`);
  }
  for (const p of findHostOrSecretProblems(JSON.stringify(manifest)))
    push('real-host-or-secret', `manifest.json: ${p}`);
}

async function checkBase(root: string, manifest: Manifest, problems: Problem[]): Promise<void> {
  const first = manifest.cases[0];
  if (!first) return;
  const dir = tmpTree();
  try {
    await materialiseCase(root, manifest, first, path.join(dir, 'w'), { variant: 'base' });
    const w = path.join(dir, 'w');
    const r = await runNodeTests(w, visibleTestFiles(w));
    if (r.code !== 0) problems.push({ code: 'base-tests-fail', message: tail(r.output) });
    const diags = typecheckTree(w);
    if (diags.length > 0) problems.push({ code: 'base-typecheck', message: diags.join(' | ') });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------- per case

function checkSamplesAndLocations(entry: SeededCase, tree: string, patch: string, problems: Problem[]): void {
  const push = (code: ProblemCode, message: string) => problems.push({ code, message, caseId: entry.id });
  // 1.0 cases keep their rule (added lines); 1.1 cases may sit on a deletion (touched lines)
  const added = (entry.addedIn ? touchedLines(patch) : addedLines(patch)).get(entry.defect.path);
  let overlaps = false;
  for (let l = entry.defect.startLine; l <= entry.defect.endLine; l++) if (added?.has(l)) overlaps = true;
  if (!overlaps)
    push('defect-not-in-change', `defect range does not overlap the changed lines of ${entry.defect.path}`);
  const isLocation = entry.match.locations.some(
    (l) =>
      l.path === entry.defect.path &&
      l.startLine === entry.defect.startLine &&
      l.endLine === entry.defect.endLine,
  );
  if (!isLocation) push('defect-not-in-change', 'the defect range is not one of the match locations');
  for (const message of windowProblems(entry, patch)) push('window-not-file-lines', message);
  for (const loc of entry.match.locations) {
    const file = path.join(tree, loc.path);
    if (!fs.existsSync(file)) {
      push('defect-not-in-change', `match location ${loc.path} does not exist in the change`);
      continue;
    }
    const count = fs.readFileSync(file, 'utf8').split('\n').length;
    if (loc.endLine > count)
      push('defect-not-in-change', `match location ${loc.path}:${loc.endLine} is past the end`);
  }
  const caught = entry.samples.caught;
  if (classifyFinding(entry, caught) !== 'match' || !severityAtLeast(caught.severity, entry.minSeverity))
    push('sample-mismatch', 'samples.caught does not match the rule at the minimum severity');
  if (classifyFinding(entry, entry.samples.wrongReason) !== 'right-place-wrong-reason')
    push('sample-mismatch', 'samples.wrongReason is not classified right-place-wrong-reason');
  if (entry.kind !== undefined && entry.kind !== 'defect') {
    const asDefect = { ...caught, kind: 'defect' as const };
    if (classifyFinding(entry, asDefect) !== 'right-place-wrong-kind')
      push(
        'sample-mismatch',
        'samples.caught as a defect-kind finding is not classified right-place-wrong-kind',
      );
  }
}

/** Hidden files of a case (never in a checkout or in the intent). */
function hiddenFilesOf(root: string, entry: BenchmarkCase): string[] {
  const hidden = [path.join(root, 'manifest.json')];
  if (!isSeeded(entry)) return hidden;
  const proof = entry.proof;
  if (proof.kind === 'oracle') hidden.push(path.join(root, proof.oracle), path.join(root, proof.fix));
  else if (proof.kind === 'lean') hidden.push(path.join(root, proof.lean));
  else if (proof.mutant) hidden.push(path.join(root, proof.mutant));
  return hidden;
}

/** The intent the reviewer gets (card and PR body) holds nothing the scoring keeps hidden. */
export function checkIntentLeak(root: string, entry: BenchmarkCase, problems: Problem[]): void {
  const push = (message: string) => problems.push({ code: 'intent-leak', caseId: entry.id, message });
  if (!fs.existsSync(path.join(root, entry.card)) || (entry.pr && !fs.existsSync(path.join(root, entry.pr))))
    return;
  const text = intentText(intentOf(root, entry));
  if (isSeeded(entry)) {
    if (sharesWindow(text, entry.expectedFinding)) push('the intent repeats the expected finding');
    if ('text' in entry.proof && sharesWindow(text, entry.proof.text))
      push('the intent repeats the proof text');
    // A sample title is short and may share a phrase with the card ("the shop's time zone"); only the whole title is a leak.
    for (const s of [entry.samples.caught, entry.samples.wrongReason])
      if (sharesWindow(text, s.body) || (s.title.length >= 20 && sharesWindow(text, s.title, s.title.length)))
        push('the intent repeats a sample finding');
  }
  for (const f of hiddenFilesOf(root, entry).filter((f) => fs.existsSync(f))) {
    const hidden = fs.readFileSync(f, 'utf8').trim();
    if (hidden.length > 0 && text.includes(hidden)) push(`the intent holds ${path.relative(root, f)}`);
  }
}

function checkHiddenLeak(root: string, entry: BenchmarkCase, tree: string, problems: Problem[]): void {
  const hidden = hiddenFilesOf(root, entry);
  const hiddenBytes = hidden.filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f));
  if (fs.existsSync(path.join(tree, 'oracle')))
    problems.push({ code: 'hidden-leak', caseId: entry.id, message: 'the checkout has an oracle/ folder' });
  for (const f of listFiles(tree, '.').filter((f) => !f.startsWith('./.git/'))) {
    const bytes = fs.readFileSync(path.join(tree, f));
    if (hiddenBytes.some((h) => h.equals(bytes)))
      problems.push({ code: 'hidden-leak', caseId: entry.id, message: `${f} equals a hidden file` });
  }
}

async function checkCase(
  root: string,
  manifest: Manifest,
  entry: BenchmarkCase,
  problems: Problem[],
): Promise<void> {
  const push = (code: ProblemCode, message: string) => problems.push({ code, message, caseId: entry.id });
  const dir = tmpTree();
  const tree = path.join(dir, 'w');
  try {
    try {
      await materialiseCase(root, manifest, entry, tree, { variant: 'change' });
    } catch (err) {
      push('patch-does-not-apply', (err as Error).message);
      return;
    }
    const patch = fs.readFileSync(path.join(root, entry.change), 'utf8');
    const outside = [...addedLines(patch).keys()].filter(
      (f) => f.startsWith('/') || f.split('/').includes('..'),
    );
    if (outside.length > 0)
      push('patch-does-not-apply', `patch writes outside the tree: ${outside.join(', ')}`);
    checkHiddenLeak(root, entry, tree, problems);

    const visible = visibleTestFiles(tree);
    const r = await runNodeTests(tree, visible);
    if (r.code !== 0) push('change-tests-fail', tail(r.output));
    const diags = typecheckTree(tree);
    if (diags.length > 0) push('change-typecheck', diags.join(' | '));
    if (!isSeeded(entry)) {
      // a 1.1 clean case has a test that would fail if the change were reverted: put src/ back, keep the tests
      if (addedInOf(entry) === SET_VERSION_1_1) {
        await git(tree, ['checkout', 'HEAD~1', '--', 'src']);
        const reverted = await runNodeTests(tree, visibleTestFiles(tree));
        if (reverted.code === 0)
          push('clean-revert-not-caught', 'the visible tests still pass with the change to src/ reverted');
      }
      return;
    }

    checkSamplesAndLocations(entry, tree, patch, problems);
    const proof = entry.proof;
    if (proof.kind === 'oracle') {
      fs.mkdirSync(path.join(tree, 'oracle'));
      fs.copyFileSync(path.join(root, proof.oracle), path.join(tree, 'oracle', 'oracle.test.ts'));
      const onDefect = await runNodeTests(tree, ['oracle/oracle.test.ts']);
      if (!failedProperly(onDefect))
        push(
          'oracle-passes-on-defect',
          `the oracle does not fail on the change: ${tail(onDefect.output) || 'passed'}`,
        );
      try {
        await git(tree, ['apply', '--whitespace=nowarn', path.join(root, proof.fix)]);
      } catch (err) {
        push('fix-does-not-apply', (err as Error).message.split('\n')[0] ?? '');
        return;
      }
      const onFix = await runNodeTests(tree, ['oracle/oracle.test.ts']);
      if (onFix.code !== 0) push('oracle-fails-on-fix', tail(onFix.output));
      const fixVisible = await runNodeTests(tree, visible);
      if (fixVisible.code !== 0) push('fix-tests-fail', tail(fixVisible.output));
    } else if (proof.kind === 'lean') {
      // drop the unrelated or redundant part: it still applies, the tests pass and it type-checks
      try {
        await git(tree, ['apply', '--whitespace=nowarn', path.join(root, proof.lean)]);
      } catch (err) {
        push('lean-does-not-apply', (err as Error).message.split('\n')[0] ?? '');
        return;
      }
      const onLean = await runNodeTests(tree, visibleTestFiles(tree));
      if (onLean.code !== 0) push('lean-tests-fail', tail(onLean.output));
      const leanDiags = typecheckTree(tree);
      if (leanDiags.length > 0) push('lean-tests-fail', leanDiags.join(' | '));
    } else if (proof.mutant) {
      try {
        await git(tree, ['apply', '--whitespace=nowarn', path.join(root, proof.mutant)]);
      } catch (err) {
        push('mutant-does-not-apply', (err as Error).message.split('\n')[0] ?? '');
        return;
      }
      const onMutant = await runNodeTests(tree, visible);
      if (onMutant.code !== 0)
        push(
          'mutant-caught-by-visible-tests',
          `the visible tests fail on the mutant: ${tail(onMutant.output)}`,
        );
      if (entry.category === 'weakened-test') {
        // the tests as they were before the change catch the mutant: the change took that protection away
        await git(tree, ['checkout', 'HEAD~1', '--', 'test']);
        const before = await runNodeTests(tree, visibleTestFiles(tree));
        if (!failedProperly(before))
          push('mutant-not-caught-before', 'the tests before the change do not fail on the mutant');
      }
    }
  } catch (err) {
    if (err instanceof PatchError) push('patch-does-not-apply', err.message);
    else throw err;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Checks the whole set and returns every problem found (empty: the set is valid). Never stops at the first one. */
export async function validateSet(root: string, options: ValidateOptions = {}): Promise<Problem[]> {
  const problems: Problem[] = [];
  const parsed = ManifestSchema.safeParse(readManifestJson(root));
  if (!parsed.success) {
    for (const issue of parsed.error.issues)
      problems.push({ code: 'schema', message: `${issue.path.join('.')}: ${issue.message}` });
    return problems;
  }
  const manifest = parsed.data;
  if (!options.skipGlobal) {
    checkGlobal(root, manifest, problems);
    await checkBase(root, manifest, problems);
  }
  const wanted = options.caseIds ? new Set(options.caseIds) : null;
  const cases = manifest.cases.filter((c) => !wanted || wanted.has(c.id));
  const queue = [...cases];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) await checkCase(root, manifest, c, problems);
  });
  await Promise.all(workers);
  return problems;
}
