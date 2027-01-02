#!/usr/bin/env node
// Fails when a text people read uses an old word (workstation, runner, installer, sandbox, ...).
// Usage: node scripts/check-plain-words.mjs [--config <module>] [path...]
// The word list is in packages/shared/src/plain-words/words.ts; scope and allow-list in core-scope.ts.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { scanFile } from '../packages/shared/src/plain-words/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_SCOPE = join(ROOT, 'packages/shared/src/plain-words/core-scope.ts');

function parseArgs(argv) {
  const paths = [];
  let config = CORE_SCOPE;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') config = resolve(argv[++i]);
    else if (a.startsWith('--config=')) config = resolve(a.slice('--config='.length));
    // A flag meant for another tool of the same script line (pnpm appends its arguments) is ignored.
    else if (!a.startsWith('-')) paths.push(a);
  }
  return { paths, config };
}

const toRel = (abs) => relative(ROOT, abs).split(sep).join('/');

function walk(abs, scope, out) {
  const rel = toRel(abs);
  if (scope.exclude.some((re) => re.test(rel))) return;
  const st = statSync(abs);
  if (st.isDirectory()) {
    for (const name of readdirSync(abs).sort()) walk(join(abs, name), scope, out);
  } else if (scope.extensions.some((ext) => abs.endsWith(ext))) {
    out.push(abs);
  }
}

function collect(abs, scope, out) {
  const st = statSync(abs);
  if (st.isDirectory()) {
    for (const name of readdirSync(abs).sort()) {
      const child = join(abs, name);
      if (statSync(child).isDirectory()) collect(child, scope, out);
      else if (scope.extensions.some((ext) => child.endsWith(ext))) out.push(child);
    }
  } else {
    out.push(abs);
  }
}

export async function run(argv) {
  const { paths, config } = parseArgs(argv);
  const { SCOPE, ALLOW } = await import(pathToFileURL(config).href);
  const files = [];
  if (paths.length) {
    for (const p of paths) collect(resolve(p), SCOPE, files);
  } else {
    for (const e of SCOPE.include) {
      const abs = join(ROOT, typeof e === 'string' ? e : e.path);
      walk(abs, SCOPE, files);
    }
  }

  const used = new Set();
  const findings = [];
  for (const abs of files) {
    const rel = toRel(abs);
    const scanned = scanFile(ts, rel, readFileSync(abs, 'utf8'), SCOPE, ALLOW);
    for (const i of scanned.usedAllow) used.add(i);
    findings.push(...scanned.findings);
  }
  // With explicit paths, only the entries of the files scanned can be unused.
  const scanned = new Set(files.map(toRel));
  const unused = ALLOW.filter((a, i) => !used.has(i) && (!paths.length || scanned.has(a.file)));

  const lines = [];
  if (findings.length) {
    lines.push(
      'Old words in texts people read (packages/shared/src/plain-words/words.ts has the word list):',
      '',
    );
    findings.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line || a.column - b.column);
    for (const f of findings) {
      lines.push(`${f.rel}:${f.line}:${f.column}  "${f.hit.old}" -> use "${f.hit.use}" (${f.hit.why})`);
      lines.push(`    ${f.text.trim().replace(/\s+/g, ' ')}`);
    }
    const fileCount = new Set(findings.map((f) => f.rel)).size;
    lines.push(
      '',
      `${findings.length} old word${findings.length === 1 ? '' : 's'} in ${fileCount} file${fileCount === 1 ? '' : 's'}. Rewrite the sentence so it reads naturally (not a blind swap).`,
      'A shown command or file name: put it in backticks or a <code> box. A real exception: add it to ALLOW in',
      'packages/shared/src/plain-words/core-scope.ts with a reason.',
    );
  }
  for (const a of unused) lines.push(`ALLOW entry not used: ${a.file} "${a.text}" (remove it)`);

  if (lines.length) {
    process.stderr.write(`${lines.join('\n')}\n`);
    return 1;
  }
  process.stdout.write(`ok: no old words in texts for people (${files.length} files)\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
