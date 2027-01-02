import { describe, expect, it } from 'vitest';
import { bundleImports, nonBuiltinImports } from './bundle-imports.ts';

describe('bundle import check', () => {
  it.each([
    ["import { z } from 'zod';", ['zod']],
    ["export * from 'left-pad';", ['left-pad']],
    ["export { a } from 'some-pkg';", ['some-pkg']],
    ["await import('some-pkg');", ['some-pkg']],
    ['const name = "x"; import(name);', ['<import() of a computed name>']],
    ["import x from './chunk-ABC.mjs';", ['./chunk-ABC.mjs']],
    ["import { readFileSync } from 'node:fs';\nimport yaml from 'yaml';", ['yaml']],
  ])('fails a real import of a package that is not bundled: %s', (src, want) => {
    expect(nonBuiltinImports(src)).toEqual(want);
  });

  it('passes node built-ins and ignores import-looking text in strings and comments', () => {
    const src = [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'path';",
      "const T = String.raw`import { cap } from './cap.mjs';\nimport z from 'zod';\n`;",
      'const S = "import y from \'yaml\'";',
      "// import q from 'q'",
      "/* export * from 'left-pad'; */",
      'console.log(readFileSync, join, T, S);',
    ].join('\n');
    expect(bundleImports(src)).toEqual(['node:fs', 'path']);
    expect(nonBuiltinImports(src)).toEqual([]);
  });
});
