import { describe, expect, it } from 'vitest';
import { TEST_FAIL_OUTPUT_MAX, TEST_REWORK_NOTE_MAX, testReworkNote } from '../src/index.ts';

const base = {
  ref: 'GWP-9',
  title: 'Login fails',
  note: 'Click login, nothing happens',
  evidence: {
    commands: ['pnpm e2e login'],
    summary: 'Click login, nothing happens',
    outputExcerpt: 'Error: boom',
  },
  testedSha: 'abcdef0123456789',
  suites: [
    {
      suite: 'e2e',
      kind: 'e2e',
      status: 'failed',
      passed: 3,
      failed: 2,
      skipped: 0,
      failures: ['a > b', 'c > d'],
    },
    { suite: 'unit', kind: null, status: 'passed', passed: 9, failed: 0, skipped: 0, failures: [] },
  ],
};

describe('testReworkNote', () => {
  it('carries notes, commit, suites with failing tests, repro commands and output', () => {
    const n = testReworkNote(base);
    expect(n).toContain('Test failed on GWP-9 at commit abcdef012345: Login fails');
    expect(n).toContain('Tester notes:\nClick login, nothing happens');
    expect(n).toContain('- e2e (e2e): failed, 2 failed / 3 passed / 0 skipped');
    expect(n).toContain('  - a > b');
    expect(n).toContain('  - c > d');
    expect(n).not.toContain('- unit');
    expect(n).toContain('Repro commands:\n- pnpm e2e login');
    expect(n).toContain('Error: boom');
    expect(n).not.toContain('Evidence:');
  });
  it('caps the output and the whole note', () => {
    const long = testReworkNote({ ...base, evidence: { ...base.evidence, outputExcerpt: 'x'.repeat(5000) } });
    expect((long.match(/x/g) ?? []).length).toBe(TEST_FAIL_OUTPUT_MAX);
    const huge = testReworkNote({ ...base, note: 'n'.repeat(20000) });
    expect(huge.length).toBe(TEST_REWORK_NOTE_MAX);
  });
  it('says unknown when the commit is not known and shows a differing summary', () => {
    const n = testReworkNote({
      ...base,
      testedSha: null,
      evidence: { ...base.evidence, summary: 'different' },
    });
    expect(n).toContain('at commit unknown');
    expect(n).toContain('Evidence: different');
  });
});
