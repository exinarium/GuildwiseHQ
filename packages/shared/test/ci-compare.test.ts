import { describe, expect, it } from 'vitest';
import {
  type CiEvidence,
  classifyFailures,
  failureFromSection,
  mergeTestFiles,
  parseTestFileResults,
  type RegressionFailure,
  renderCiCounts,
  renderSandboxOnlySection,
  resolveTestFile,
  sandboxOnlyItems,
} from '../src/index.ts';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const file = (path: string, status: 'passed' | 'failed' | 'skipped' = 'passed', skipped = 0, failed = 0) => ({
  path,
  status,
  tests: 5,
  failed,
  skipped,
});
const evidence = (
  files: ReturnType<typeof file>[],
  over: Partial<CiEvidence['sources'][0]> = {},
): CiEvidence => ({
  repoId: 'r',
  commit: SHA,
  sources: [
    {
      source: 'hosted',
      state: 'result',
      jobs: [{ name: 'Server tests', status: 'passed', url: 'https://ci/1', filesComplete: true, files }],
      ...over,
    },
  ],
});
const unit = (path: string, key = `test:unit:server:${path}`): RegressionFailure => ({
  key,
  kind: 'unit',
  suite: 'server',
  file: path,
  message: 'boom',
});

describe('parseTestFileResults', () => {
  const ctx = { cwd: '', packages: { '@aom/server': 'apps/server', '@aom/shared': 'packages/shared' } };
  it('reads passed, skipped, partly skipped and failed file lines under the pnpm header', () => {
    const log = [
      '2026-12-20T10:00:00.1234567Z > @aom/server@1.0.0 test /work/apps/server',
      '2026-12-20T10:00:01.0000000Z  ✓ test/a.test.ts (12 tests | 2 skipped) 340ms',
      ' ↓ test/b.test.ts (4 tests | 4 skipped)',
      ' ❯ test/c.test.ts (3 tests | 1 failed) 20ms',
      ' ✓ |unit| test/d.spec.ts (1 test) 5ms',
      ' Test Files  1 failed | 3 passed (4)',
    ].join('\n');
    const r = parseTestFileResults(log, ctx);
    expect(r.complete).toBe(true);
    expect(r.files.map((f) => [f.path, f.status, f.skipped, f.failed])).toEqual([
      ['apps/server/test/a.test.ts', 'passed', 2, 0],
      ['apps/server/test/b.test.ts', 'skipped', 4, 0],
      ['apps/server/test/c.test.ts', 'failed', 0, 1],
      ['apps/server/test/d.spec.ts', 'passed', 0, 0],
    ]);
  });
  it('maps the pnpm recursive prefix to the package folder and strips ANSI', () => {
    const log = [
      'packages/shared test:  \u001b[32m✓\u001b[39m test/x.test.ts (2 tests) 3ms',
      'Test Files  1 passed (1)',
    ].join('\n');
    expect(parseTestFileResults(log, ctx).files[0]!.path).toBe('packages/shared/test/x.test.ts');
  });
  it('is incomplete when the summary count differs, there is no summary, or the output is unknown', () => {
    expect(parseTestFileResults(' ✓ a.test.ts (1 test)\n Test Files  2 passed (2)', ctx).complete).toBe(
      false,
    );
    expect(parseTestFileResults(' ✓ a.test.ts (1 test)', ctx).complete).toBe(false);
    expect(parseTestFileResults('nothing here', ctx)).toEqual({ files: [], complete: false });
  });
  it('rejects paths that leave the repository', () => {
    const r = parseTestFileResults(' ✓ ../../../x.test.ts (1 test)\n Test Files  1 passed (1)', {
      ...ctx,
      cwd: 'a',
    });
    expect(r.files).toEqual([]);
    expect(r.complete).toBe(false);
    expect(resolveTestFile('/abs/x.test.ts', '')).toBeNull();
    expect(resolveTestFile('./test/x.test.ts', 'apps/server')).toBe('apps/server/test/x.test.ts');
  });
  it('merges one path: failed beats skipped beats passed, sorted by path', () => {
    const m = mergeTestFiles([
      file('b.ts'),
      file('a.ts', 'skipped', 5),
      file('a.ts', 'failed', 0, 1),
      file('a.ts'),
    ]);
    expect(m.map((f) => [f.path, f.status])).toEqual([
      ['a.ts', 'failed'],
      ['b.ts', 'passed'],
    ]);
  });
});

describe('classifyFailures', () => {
  const one = (f: RegressionFailure, ev: CiEvidence | null, commit: string | null = SHA) =>
    classifyFailures([f], ev, commit)[0]!;
  it('CI passed the same file on the same commit: sandbox only, with the CI link', () => {
    const c = one(unit('apps/server/test/a.test.ts'), evidence([file('apps/server/test/a.test.ts')]));
    expect(c).toMatchObject({ kind: 'sandbox_only', job: 'Server tests', url: 'https://ci/1' });
  });
  it('CI failed the file: filed as ci_failed', () => {
    const c = one(unit('x.test.ts'), evidence([file('x.test.ts', 'failed', 0, 2)]));
    expect(c).toMatchObject({ kind: 'file', ciCase: 'ci_failed', url: 'https://ci/1' });
  });
  it('a partly skipped file is never suppressed', () => {
    expect(one(unit('x.test.ts'), evidence([file('x.test.ts', 'passed', 2)]))).toMatchObject({
      kind: 'file',
      ciCase: 'ci_not_run',
    });
  });
  it('a file CI does not show is ci_not_run, also when the job passed (job level never suppresses)', () => {
    const ev = evidence([file('other.test.ts')]);
    ev.sources[0]!.jobs[0]!.filesComplete = false;
    const c = one(unit('x.test.ts'), ev);
    expect(c).toMatchObject({ kind: 'file', ciCase: 'ci_not_run' });
    expect((c as { detail: string }).detail).toContain('did not report per-file results');
  });
  it('no evidence, pending or not configured: no CI result', () => {
    expect(one(unit('x.test.ts'), null)).toMatchObject({ ciCase: 'no_ci_result' });
    const pending = evidence([], { state: 'pending', detail: 'CI was still running' });
    const c = one(unit('x.test.ts'), pending);
    expect(c).toMatchObject({ ciCase: 'no_ci_result', detail: 'CI was still running' });
    expect(one(unit('x.test.ts'), evidence([], { state: 'not_configured' }))).toMatchObject({
      ciCase: 'no_ci_result',
    });
  });
  it('evidence for another commit, or a 7 character prefix of the same commit, is never used', () => {
    const ev = evidence([file('x.test.ts')]);
    expect(one(unit('x.test.ts'), { ...ev, commit: OTHER })).toMatchObject({ ciCase: 'no_ci_result' });
    expect(one(unit('x.test.ts'), { ...ev, commit: SHA.slice(0, 7) }, SHA)).toMatchObject({
      ciCase: 'no_ci_result',
    });
    expect(one(unit('x.test.ts'), ev, SHA.slice(0, 7))).toMatchObject({ ciCase: 'no_ci_result' });
    expect(one(unit('x.test.ts'), ev, null)).toMatchObject({ ciCase: 'no_ci_result' });
  });
  it('e2e, other kinds and failures without a file are ci_not_run', () => {
    const ev = evidence([file('e2e/a.spec.ts')]);
    const base = { key: 'k', suite: '', message: '' };
    expect(one({ ...base, kind: 'e2e', file: 'e2e/a.spec.ts' }, ev)).toMatchObject({ ciCase: 'ci_not_run' });
    expect(one({ ...base, kind: 'other', file: null }, ev)).toMatchObject({ ciCase: 'ci_not_run' });
    expect(one({ ...base, kind: 'unit', file: null }, ev)).toMatchObject({ ciCase: 'ci_not_run' });
  });
  it('is deterministic: shuffled input gives the same output', () => {
    const ev = evidence([file('a.test.ts'), file('c.test.ts', 'failed', 0, 1)]);
    const fs = [unit('c.test.ts'), unit('a.test.ts'), unit('b.test.ts')];
    const a = classifyFailures(fs, ev, SHA);
    const b = classifyFailures([...fs].reverse(), ev, SHA);
    expect(b).toEqual(a);
    expect(a.map((c) => c.kind)).toEqual(['sandbox_only', 'file', 'file']);
  });
});

describe('sections and rendering', () => {
  it('turns report sections into failures', () => {
    const o = { e2eRoot: 'e2e' };
    const b = (test: string | undefined) => ({ title: 't', test, body: 'x', failureKey: 'k' });
    expect(failureFromSection(b('unit:server:apps/server/test/a.test.ts'), o)).toMatchObject({
      kind: 'unit',
      suite: 'server',
      file: 'apps/server/test/a.test.ts',
    });
    expect(failureFromSection(b('unit:server:error'), o)).toMatchObject({ kind: 'other', file: null });
    expect(failureFromSection(b('login.spec.ts > logs in'), o)).toMatchObject({
      kind: 'e2e',
      file: 'e2e/login.spec.ts',
    });
    expect(failureFromSection(b(undefined), o)).toMatchObject({ kind: 'other', file: null });
  });
  it('renders the sandbox only section and the counts', () => {
    const c = classifyFailures([unit('a.test.ts')], evidence([file('a.test.ts')]), SHA);
    const items = sandboxOnlyItems(c);
    expect(renderSandboxOnlySection(items)).toEqual([
      '- a.test.ts (server): boom (CI passed: Server tests, https://ci/1)',
    ]);
    expect(renderCiCounts({ filed: 2, sandboxOnly: 1, alreadyOpen: 1, overLimit: 0 })).toBe(
      'Filed: 2 · Only on the computer: 1 · Not filed for other reasons: 1 (already open: 1, past the limit: 0)',
    );
  });
});
