import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '../src');

/** Every `ensureSandbox(...)` call in the product source, with its argument text. */
function ensureSandboxCalls(): Array<{ file: string; args: string }> {
  const out: Array<{ file: string; args: string }> = [];
  for (const rel of readdirSync(SRC, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ts')) continue;
    const src = readFileSync(join(SRC, rel), 'utf8');
    let at = src.indexOf('ensureSandbox(');
    while (at !== -1) {
      const isDefinition = src.slice(Math.max(0, at - 9), at) === 'function ';
      const open = at + 'ensureSandbox'.length;
      let depth = 0;
      let end = open;
      for (; end < src.length; end++) {
        if (src[end] === '(') depth++;
        else if (src[end] === ')' && --depth === 0) break;
      }
      if (!isDefinition) out.push({ file: rel, args: src.slice(open, end + 1) });
      at = src.indexOf('ensureSandbox(', end);
    }
  }
  return out;
}

describe('every caller of ensureSandbox decides about the scratch .git', () => {
  it('passes keepScratchGit explicitly', () => {
    const calls = ensureSandboxCalls();
    // shift start, chat, delegate, role smoke, review benchmark
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const c of calls) expect(c.args, `${c.file}: ensureSandbox${c.args}`).toContain('keepScratchGit');
  });

  it('the shift start keeps it in ensureSandbox: its own stub check ran before', () => {
    const call = ensureSandboxCalls().find((c) => c.file.endsWith('supervisor.ts'));
    expect(call?.args).toMatch(/keepScratchGit: true/);
  });
});
