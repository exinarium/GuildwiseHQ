// One file of the scope, scanned for old words: the same reading for the lint script and the unit tests.
// Pure: the caller reads the file and passes the TypeScript module, so this needs no file system.
import type * as TS from 'typescript';
import type { AllowEntry, Scope, ScopeEntry } from './core-scope.ts';
import {
  type HumanText,
  htmlTexts,
  humanTexts,
  markdownTexts,
  powerShellTexts,
  shellTexts,
} from './extract.ts';
import { findOldWords, type OldWordHit } from './words.ts';

/** The most specific scope entry that holds a file (relative path, with `/`), if any. */
export function scopeEntryFor(rel: string, scope: Scope): ScopeEntry | undefined {
  let best: ScopeEntry | undefined;
  for (const e of scope.include) {
    const entry = typeof e === 'string' ? { path: e } : e;
    if (rel === entry.path || rel.startsWith(`${entry.path}/`)) {
      if (!best || entry.path.length > best.path.length) best = entry;
    }
  }
  return best;
}

/** The texts people read in one file, read the way its type and scope entry ask for. */
export function textsOfFile(ts: typeof TS, rel: string, code: string, scope: Scope): HumanText[] {
  if (rel.endsWith('.md')) return markdownTexts(code);
  if (rel.endsWith('.sh')) return shellTexts(code);
  if (rel.endsWith('.ps1')) return powerShellTexts(code);
  if (rel.endsWith('.html')) return htmlTexts(code);
  const entry = scopeEntryFor(rel, scope);
  return humanTexts(ts, rel, code, {
    browser: scope.browser.some((re) => re.test(rel)),
    ...(entry?.only ? { only: entry.only } : {}),
  });
}

export interface Finding {
  rel: string;
  line: number;
  column: number;
  text: string;
  hit: OldWordHit;
}

/** Old words in one file of the scope. ALLOW entries of that file are applied and reported as used (by index). */
export function scanFile(
  ts: typeof TS,
  rel: string,
  code: string,
  scope: Scope,
  allow: readonly AllowEntry[],
): { findings: Finding[]; usedAllow: number[] } {
  const findings: Finding[] = [];
  const usedAllow = new Set<number>();
  for (const t of textsOfFile(ts, rel, code, scope)) {
    const hits = findOldWords(t.text, { kind: t.kind, file: rel });
    if (!hits.length) continue;
    const index = allow.findIndex((a) => a.file === rel && t.text.includes(a.text));
    if (index >= 0) {
      usedAllow.add(index);
      continue;
    }
    for (const hit of hits) findings.push({ rel, line: t.line, column: t.column, text: t.text, hit });
  }
  return { findings, usedAllow: [...usedAllow] };
}
