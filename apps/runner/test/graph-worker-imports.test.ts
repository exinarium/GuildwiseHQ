import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** Every source file of the runner that `entry` reaches through relative imports (types-only imports included). */
function reach(entry: string): Set<string> {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(
      /(?:import|export)\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
    )) {
      const spec = (m[1] ?? m[2]) as string;
      todo.push(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
    }
  }
  return new Set([...seen].map((f) => relative(src, f).split('\\').join('/')));
}

describe('the graph worker process', () => {
  it('never imports the runner git helper: its guards need the runner process (every git() call is made before the job)', () => {
    const files = reach(join(src, 'graph', 'worker.ts'));
    expect(files.has('graph/core.ts')).toBe(true); // the walk follows the imports
    expect(files.has('graph/blobs.ts')).toBe(true);
    // the blob reader's own spawn keeps the hardened arguments (git/harden.ts, no process state); never `git()` itself
    expect([...files].filter((f) => f.startsWith('git/'))).toEqual(['git/harden.ts']);
    expect(files.has('git/git.ts')).toBe(false);
    expect(files.has('graph/gitio.ts')).toBe(false);
    expect(files.has('graph/update.ts')).toBe(false);
  });
});

describe('the graph index worker thread', () => {
  it('never imports the runner git helper or the runner process modules: it only loads, indexes and answers', () => {
    const files = reach(join(src, 'graph', 'index-worker.ts'));
    expect(files.has('graph/load.ts')).toBe(true); // the walk follows the imports
    expect(files.has('graph/verbs.ts')).toBe(true);
    expect([...files].filter((f) => f.startsWith('git/'))).toEqual([]);
    expect(files.has('graph/service.ts')).toBe(false);
    expect(files.has('graph/index-host.ts')).toBe(false);
    expect(files.has('shims.ts')).toBe(false);
  });
});
