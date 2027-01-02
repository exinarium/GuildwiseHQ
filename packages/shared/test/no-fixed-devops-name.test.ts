import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The DevOps engineer of a computer has its own name. A screen, a help article, the page help and the assistant pack
 * say that name or "the DevOps engineer", never one fixed name. The hiring name list is the only place a name is fixed.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCES = ['apps/web/src', 'packages/shared/src', 'apps/server/src'];
const FIXED = /\bAtlas\b/;
/** The hiring name list (`DEVOPS_NAMES`): one possible name of a newly hired DevOps engineer. */
const ALLOWED = [{ file: 'apps/server/src/commands/devops.ts', line: "  'Atlas'," }];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__snapshots__' || name === 'test') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx|md)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const files = SOURCES.flatMap((d) => walk(join(ROOT, d)));

describe('no fixed DevOps engineer name in user-facing text', () => {
  it('names nobody "Atlas" outside the hiring name list', () => {
    const found: string[] = [];
    for (const path of files) {
      const file = relative(ROOT, path).split('\\').join('/');
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (!FIXED.test(line)) return;
          if (ALLOWED.some((a) => a.file === file && a.line === line)) return;
          found.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(
      found,
      `Use the DevOps engineer's own name (devopsNameOr) or "the DevOps engineer" instead:\n${found.join('\n')}`,
    ).toEqual([]);
  });

  it('still finds the allowed hiring name (the allowlist cannot go stale)', () => {
    for (const a of ALLOWED) expect(readFileSync(join(ROOT, a.file), 'utf8').split('\n')).toContain(a.line);
  });

  it('reads the sources it guards', () => {
    const rel = files.map((f) => relative(ROOT, f).split('\\').join('/'));
    expect(rel).toContain('packages/shared/src/bootstrap/words.ts');
    expect(rel).toContain('apps/web/src/components/crew/CrewPicker.tsx');
    expect(rel).toContain('apps/web/src/help/articles/bring-in-existing-code.md');
    expect(rel).toContain('apps/server/src/assistant/pack/topics/bring-in-existing-code.md');
  });
});
