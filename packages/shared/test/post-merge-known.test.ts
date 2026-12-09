import { describe, expect, it } from 'vitest';
import {
  KnownEnvFailuresSchema,
  knownFailureOf,
  parseFailingLabel,
  postMergeFingerprint,
  SetPostMergeKnownFailuresRequestSchema,
} from '../src/index.ts';

const REPO = '0192f3a0-0000-7000-8000-000000000001';
const OTHER = '0192f3a0-0000-7000-8000-000000000002';

describe('post-merge failure fingerprint', () => {
  it('is repository + suite + test file + test name, normalised', () => {
    const fp = postMergeFingerprint(REPO, 'Server', { file: './test/a.test.ts', name: 'adds  >  two ' });
    expect(postMergeFingerprint(REPO, 'server ', { file: 'test/a.test.ts', name: 'adds > two' })).toBe(fp);
    expect(postMergeFingerprint(OTHER, 'server', { file: 'test/a.test.ts', name: 'adds > two' })).not.toBe(
      fp,
    );
    expect(postMergeFingerprint(REPO, 'web', { file: 'test/a.test.ts', name: 'adds > two' })).not.toBe(fp);
    expect(postMergeFingerprint(REPO, 'server', { file: 'test/b.test.ts', name: 'adds > two' })).not.toBe(fp);
    expect(postMergeFingerprint(REPO, 'server', { file: 'test/a.test.ts', name: 'adds > three' })).not.toBe(
      fp,
    );
  });
});

describe('known environment-only failures', () => {
  const list = KnownEnvFailuresSchema.parse([
    {
      id: '0192f3a0-0000-7000-8000-0000000000a1',
      repoId: null,
      suite: 'Runner',
      file: './test/installer.test.ts',
      environment: 'CI container',
      reason: 'needs systemd',
    },
    {
      id: '0192f3a0-0000-7000-8000-0000000000a2',
      repoId: OTHER,
      suite: 'server',
      file: 'test/x.test.ts',
      test: 'only this',
      environment: 'devbox',
      reason: 'flaky clock',
    },
  ]);
  it('an empty test covers the whole file in every repository; the suite ignores case', () => {
    expect(
      knownFailureOf(list, REPO, 'runner', { file: 'test/installer.test.ts', name: 'any' })?.reason,
    ).toBe('needs systemd');
    expect(knownFailureOf(list, REPO, 'runner', { file: 'test/other.test.ts', name: 'any' })).toBeUndefined();
  });
  it('a named test and a repository must match', () => {
    expect(knownFailureOf(list, OTHER, 'server', { file: 'test/x.test.ts', name: 'only this' })).toBeTruthy();
    expect(
      knownFailureOf(list, OTHER, 'server', { file: 'test/x.test.ts', name: 'another' }),
    ).toBeUndefined();
    expect(
      knownFailureOf(list, REPO, 'server', { file: 'test/x.test.ts', name: 'only this' }),
    ).toBeUndefined();
  });
  it('a request may leave out the id; an entry needs a reason', () => {
    expect(
      SetPostMergeKnownFailuresRequestSchema.safeParse({
        entries: [{ repoId: null, suite: 's', file: 'f', test: '', environment: 'e', reason: 'r' }],
      }).success,
    ).toBe(true);
    expect(
      SetPostMergeKnownFailuresRequestSchema.safeParse({
        entries: [{ repoId: null, suite: 's', file: 'f', test: '', environment: 'e', reason: '' }],
      }).success,
    ).toBe(false);
  });
  it('a stored label parses back to file and name', () => {
    expect(parseFailingLabel('test/a.test.ts > x > y')).toEqual({ file: 'test/a.test.ts', name: 'x > y' });
    expect(parseFailingLabel('test/a.test.ts')).toEqual({ file: 'test/a.test.ts', name: '' });
  });
});
