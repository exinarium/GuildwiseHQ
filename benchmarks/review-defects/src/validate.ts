import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { CHECKSUMMED_DIRS, computeChecksum, listFiles } from './checksum.ts';
import {
  type BenchmarkCase,
  isSeeded,
  type Manifest,
  ManifestSchema,
  readManifestJson,
  SEEDED_CATEGORIES,
  type SeededCase,
} from './manifest.ts';
import { classifyFinding, severityAtLeast } from './match.ts';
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
  | 'oracle-passes-on-defect'
  | 'fix-does-not-apply'
  | 'oracle-fails-on-fix'
  | 'fix-tests-fail'
  | 'mutant-does-not-apply'
  | 'mutant-caught-by-visible-tests'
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

export const MINIMUMS = { seeded: 12, perCategory: 3, clean: 4 } as const;

export const GIVEAWAY_WORDS =
  /\b(?:bug|fixme|todo|hack|xxx|defect|insecure|seeded|planted|oracle|benchmark)s?\b|\bvulnerab/i;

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
    if (isSeeded(c)) {
      if (c.proof.kind === 'oracle') files.push(c.proof.oracle, c.proof.fix);
      else if (c.proof.mutant) files.push(c.proof.mutant);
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
    const visible = `${card}\n${addedText(fs.readFileSync(changeFile, 'utf8'))}`;
    const word = GIVEAWAY_WORDS.exec(visible);
    if (word) push('giveaway-word', `visible material contains "${word[0]}"`, c.id);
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
  const added = addedLines(patch).get(entry.defect.path);
  let overlaps = false;
  for (let l = entry.defect.startLine; l <= entry.defect.endLine; l++) if (added?.has(l)) overlaps = true;
  if (!overlaps)
    push('defect-not-in-change', `defect range does not overlap the added lines of ${entry.defect.path}`);
  const isLocation = entry.match.locations.some(
    (l) =>
      l.path === entry.defect.path &&
      l.startLine === entry.defect.startLine &&
      l.endLine === entry.defect.endLine,
  );
  if (!isLocation) push('defect-not-in-change', 'the defect range is not one of the match locations');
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
}

function checkHiddenLeak(root: string, entry: BenchmarkCase, tree: string, problems: Problem[]): void {
  const hidden = [path.join(root, 'manifest.json')];
  if (isSeeded(entry) && entry.proof.kind === 'oracle') hidden.push(path.join(root, entry.proof.oracle));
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
    if (!isSeeded(entry)) return;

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
