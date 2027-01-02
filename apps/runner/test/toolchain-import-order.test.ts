import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';

/** tsx as a loader (`--import`): a plain child process, no tsx watcher or IPC pipe. */
const tsx = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs'),
).href;
const toolchain = join(import.meta.dirname, '..', 'src', 'toolchain');
const file = (name: string) => join(toolchain, name);

/** Relative runtime imports of a module (type-only imports and re-exports skipped), resolved to absolute paths. */
function runtimeImports(path: string): string[] {
  const src = readFileSync(path, 'utf8');
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(type\s+)?([^'";]*?\bfrom\s+)?['"]([^'"]+)['"]/gms;
  for (const m of src.matchAll(re)) {
    if (m[2]) continue;
    if (m[1] === 'export' && !m[3]) continue;
    const spec = m[4] as string;
    if (!spec.startsWith('.')) continue;
    const target = resolve(dirname(path), spec);
    if (existsSync(target)) out.push(target);
  }
  return out;
}

function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...runtimeImports(next));
  }
  return seen;
}

describe('toolchain import order', () => {
  it('a fresh process imports playwright.ts, user-install.ts and stacks.ts in that order without an error', async () => {
    const urls = ['playwright.ts', 'user-install.ts', 'stacks.ts'].map((n) => pathToFileURL(file(n)).href);
    const script = `${urls.map((u) => `await import(${JSON.stringify(u)});`).join(' ')} console.log('ok');`;
    const res = await execa(process.execPath, ['--import', tsx, '--input-type=module', '--eval', script], {
      reject: false,
    });
    expect(res.stderr).not.toContain('before initialization');
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('ok');
  }, 30_000);

  it('the runtime imports of user-install.ts do not reach stacks.ts or detect.ts', () => {
    const reached = reachableFrom(file('user-install.ts'));
    expect(reached.has(file('android.ts'))).toBe(true);
    expect(reached.has(file('stacks.ts'))).toBe(false);
    expect(reached.has(file('detect.ts'))).toBe(false);
  });

  it('skip-dirs.ts has no import statement', () => {
    const src = readFileSync(file('skip-dirs.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\b/m);
    expect(src).not.toMatch(/\bfrom\s+['"]/);
  });
});
