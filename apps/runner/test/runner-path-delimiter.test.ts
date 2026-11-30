import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// runner.ts builds PATH lists through toolchain/path-env.ts (799b4144), not by joining or splitting with `delimiter`
// itself; a hand-built PATH there would bypass the tested helper.
describe('runner.ts PATH handling', () => {
  it('builds PATH lists through the path-env helpers, never with delimiter directly', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'runner.ts'), 'utf8');
    const helperImport = src.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/toolchain\/path-env\.ts'/);
    expect(helperImport).not.toBeNull();
    const names = helperImport![1]!.split(',').map((s) => s.trim());
    expect(names).toEqual(expect.arrayContaining(['toolchainPathDirs', 'toolchainPathValue']));
    expect(src).not.toMatch(/\bjoin\(delimiter\)|split\(delimiter\)/);
  });
});
