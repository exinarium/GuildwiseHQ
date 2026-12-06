import { describe, expect, it } from 'vitest';
import { approvalCarry } from '../src/commands/owner-approval-carry.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const E2E = ['e2e/**'];
const run = (paths: string[], over: Record<string, unknown> = {}) =>
  approvalCarry({
    approvedSha: A,
    headSha: B,
    e2eGlobs: E2E,
    diff: { from: A, to: B, paths, ...over },
  });

describe('approvalCarry', () => {
  it.each([
    [['e2e/a.spec.ts']],
    [['apps/server/test/a.test.ts']],
    [['docs/a.md', 'CHANGELOG.md']],
    [['e2e/a.spec.ts', 'apps/web/src/a.test.tsx', 'docs/a.md', 'CHANGELOG.md']],
    [[]],
  ])('keeps the approval for %j', (paths) => {
    expect(run(paths)).toEqual({ kept: true, from: A, paths });
  });

  it.each([
    'apps/server/src/index.ts',
    'apps/server/vitest.config.ts',
    'pnpm-lock.yaml',
    'package.json',
    '.github/workflows/ci.yml',
    'scripts/x.ts',
    'Dockerfile',
    'docker-compose.yml',
    'apps/server/src/db/migrations/1.ts',
  ])('lapses for %s and names it', (p) => {
    const r = run(['docs/a.md', p]);
    expect(r).toEqual({ kept: false, from: A, codePaths: [p] });
  });

  it('fails closed when the changes are not known', () => {
    const base = { approvedSha: A, headSha: B, e2eGlobs: E2E };
    expect(approvalCarry({ ...base, diff: undefined })).toMatchObject({ kept: false });
    expect(run([], { error: 'boom' })).toMatchObject({
      kept: false,
      reason: expect.stringContaining('boom'),
    });
    expect(run(['docs/a.md'], { truncated: true })).toMatchObject({ kept: false });
    expect(run(['docs/a.md'], { to: A })).toMatchObject({ kept: false });
  });
});
