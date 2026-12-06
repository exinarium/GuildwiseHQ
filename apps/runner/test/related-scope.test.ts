import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { narrowUnitRun, relatedScope, relativeImports } from '../src/checks/related-scope.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const make = (files: Record<string, string>): string => {
  const dir = tmp('aom-rel-');
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
};

describe('relativeImports', () => {
  it('finds static, re-export, dynamic, require and vi.mock specifiers; skips type-only and bare ones', () => {
    const text = [
      "import { a } from './a.js';",
      "import type { T } from './types.ts';",
      "export * from './re';",
      "export type { U } from './u';",
      "import './side?raw';",
      "const x = await import('../dyn.ts');",
      "const y = require('./req');",
      "vi.mock('./mocked.ts');",
      "import { z } from 'vitest';",
    ].join('\n');
    expect(relativeImports(text).sort()).toEqual(
      ['./a.js', './re', './side', '../dyn.ts', './req', './mocked.ts'].sort(),
    );
  });
});

describe('relatedScope', () => {
  it('resolves .js to .ts and index files, follows imports transitively and counts changed tests', async () => {
    const dir = make({
      'src/core.ts': 'export {};',
      'src/lib/index.ts': "import './../core.js';",
      'test/a.test.ts': "import '../src/lib';",
      'test/b.test.ts': 'export {};',
      'test/lib.test.ts': 'export {};',
    });
    const s = await relatedScope(dir, ['src/core.ts']);
    expect(s).toMatchObject({ suiteFiles: 3, wouldSelect: 1, direct: [] });
    const idx = await relatedScope(dir, ['src/lib/index.ts']);
    expect(idx?.direct).toEqual(['test/a.test.ts', 'test/lib.test.ts']);
    const t = await relatedScope(dir, ['test/b.test.ts']);
    expect(t).toMatchObject({ wouldSelect: 1, direct: ['test/b.test.ts'] });
  });

  it('skips type-only imports', async () => {
    const dir = make({
      'src/t.ts': 'export type T = 1;',
      'test/a.test.ts': "import type { T } from '../src/t.ts';",
    });
    expect((await relatedScope(dir, ['src/t.ts']))?.wouldSelect).toBe(0);
  });

  it('a package.json or config change selects the whole suite', async () => {
    const dir = make({ 'test/a.test.ts': '', 'test/b.test.ts': '', 'package.json': '{}' });
    expect(await relatedScope(dir, ['package.json'])).toMatchObject({ suiteFiles: 2, wouldSelect: 2 });
    expect((await relatedScope(dir, ['vitest.config.ts']))?.wouldSelect).toBe(2);
  });

  it('does not follow symlinks or enter node_modules', async () => {
    const dir = make({ 'test/a.test.ts': '', 'node_modules/x/n.test.ts': '' });
    const other = make({ 'o.test.ts': '' });
    symlinkSync(other, join(dir, 'linked'));
    expect((await relatedScope(dir, ['test/a.test.ts']))?.suiteFiles).toBe(1);
  });

  it('gives no estimate for a suite without JS/TS test files, or past a cap', async () => {
    expect(await relatedScope(make({ 'a.py': '' }), ['a.py'])).toBeUndefined();
    const dir = make({ 'test/a.test.ts': '', 'test/b.test.ts': '' });
    expect(await relatedScope(dir, ['test/a.test.ts'], { filesMax: 1 })).toBeUndefined();
    let t = 0;
    expect(await relatedScope(dir, ['test/a.test.ts'], { now: () => (t += 10_000) })).toBeUndefined();
  });
});

describe('narrowUnitRun', () => {
  const suite = { handoffCmd: ['vitest', 'related', '{files}'] } as never;
  const run = (files: string[]) => ({ suite, argv: ['vitest', 'related', ...files], files, whole: false });

  it('leaves a whole-suite run and an unreadable folder as they are', async () => {
    const whole = { ...run([]), whole: true };
    expect(await narrowUnitRun(whole, '/nonexistent-dir')).toBe(whole);
    const r = run(['src/x.ts']);
    expect(await narrowUnitRun(r, '/nonexistent-dir')).toBe(r);
  });

  it('narrows only over the share', async () => {
    const files: Record<string, string> = { 'src/c.ts': '', 'src/d.ts': '' };
    for (let n = 1; n <= 4; n++) files[`test/t${n}.test.ts`] = "import '../src/c.ts';";
    files['test/u.test.ts'] = "import '../src/d.ts';";
    const dir = make(files);
    const wide = await narrowUnitRun(run(['src/c.ts']), dir);
    expect(wide.narrowed).toEqual({ wouldSelect: 4, suiteFiles: 5, ran: 4 });
    expect(wide.argv).toEqual(['vitest', 'related', ...wide.files]);
    const narrow = run(['src/d.ts']);
    expect(await narrowUnitRun(narrow, dir)).toBe(narrow);
  });
});
