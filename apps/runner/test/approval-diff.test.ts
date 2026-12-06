import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approvalDiff } from '../src/git/approval-diff.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

function commit(dir: string, files: Record<string, string>, msg: string): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-m', msg]);
  return sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
}

describe('approvalDiff', () => {
  it('lists the paths changed between the approved commit and the head', async () => {
    const c = makeRepo().clone;
    const a = commit(c, { 'src/a.ts': 'one\n' }, 'a');
    const b = commit(c, { 'e2e/x.spec.ts': 'x\n', 'docs/g.md': 'g\n' }, 'b');
    const d = await approvalDiff(c, a, b);
    expect(d).toEqual({ from: a, to: b, paths: ['docs/g.md', 'e2e/x.spec.ts'] });
  });

  it('lists both sides of a rename', async () => {
    const c = makeRepo().clone;
    const a = commit(c, { 'src/foo.ts': 'export const foo = 1;\n'.repeat(5) }, 'a');
    mkdirSync(join(c, 'docs'), { recursive: true });
    sh(c, 'git', ['mv', 'src/foo.ts', 'docs/foo.md']);
    sh(c, 'git', ['commit', '-am', 'move']);
    const b = sh(c, 'git', ['rev-parse', 'HEAD']).trim();
    const d = await approvalDiff(c, a, b);
    expect(d.paths).toEqual(['docs/foo.md', 'src/foo.ts']);
  });

  it('reports an error for a commit that is not in the clone', async () => {
    const c = makeRepo().clone;
    const b = commit(c, { 'a.txt': 'a\n' }, 'a');
    const d = await approvalDiff(c, 'deadbeefdeadbeef', b);
    expect(d.paths).toEqual([]);
    expect(d.error).toMatch(/not in this clone/);
  });

  it('is empty for the same tree', async () => {
    const c = makeRepo().clone;
    const a = commit(c, { 'a.txt': 'a\n' }, 'a');
    expect((await approvalDiff(c, a, a)).paths).toEqual([]);
  });
});
