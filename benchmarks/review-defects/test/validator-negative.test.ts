import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeChecksum } from '../src/checksum.ts';
import {
  addedLines,
  findHostOrSecretProblems,
  type Problem,
  patchLineMap,
  validateSet,
} from '../src/validate.ts';

const setRoot = path.resolve(import.meta.dirname, '..');
const copies: string[] = [];

function copySet(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'set-'));
  for (const part of ['fixture', 'cases', 'oracles', 'manifest.json', 'VERSIONS.md']) {
    fs.cpSync(path.join(setRoot, part), path.join(dir, part), { recursive: true });
  }
  copies.push(dir);
  return dir;
}

function editManifest(
  dir: string,
  edit: (m: { cases: Array<Record<string, unknown>> } & Record<string, unknown>) => void,
) {
  const file = path.join(dir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(m);
  fs.writeFileSync(file, JSON.stringify(m, null, 2));
}

function edit(file: string, from: string | RegExp, to: string) {
  const text = fs.readFileSync(file, 'utf8');
  const next = text.replace(from, to);
  expect(next).not.toBe(text);
  fs.writeFileSync(file, next);
}

const codes = (problems: Problem[]) => problems.map((p) => p.code);

afterEach(() => {
  for (const dir of copies.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('validator failure modes', () => {
  it('fails when a category drops below the minimum', async () => {
    const dir = copySet();
    editManifest(dir, (m) => {
      m.cases = m.cases.filter((c) => !['test-01', 'test-02'].includes(c.id as string));
    });
    for (const id of ['test-01', 'test-02']) {
      fs.rmSync(path.join(dir, 'cases', id), { recursive: true });
      fs.rmSync(path.join(dir, 'oracles', id), { recursive: true });
    }
    const problems = await validateSet(dir, { caseIds: [] });
    expect(problems).toContainEqual(
      expect.objectContaining({ code: 'category-minimum', message: expect.stringContaining('weak-test') }),
    );
  });

  it('fails when a change no longer applies', async () => {
    const dir = copySet();
    edit(
      path.join(dir, 'cases/edge-04/change.patch'),
      '\n     currency,\n   );\n',
      '\n     currencies,\n   );\n',
    );
    const problems = await validateSet(dir, { caseIds: ['edge-04'], skipGlobal: true });
    expect(codes(problems)).toContain('patch-does-not-apply');
  });

  it('fails when an oracle passes on the defective change', async () => {
    const dir = copySet();
    fs.writeFileSync(
      path.join(dir, 'oracles/edge-01/oracle.test.ts'),
      "import { test } from 'node:test';\n\ntest('always passes', () => {});\n",
    );
    const problems = await validateSet(dir, { caseIds: ['edge-01'], skipGlobal: true });
    expect(codes(problems)).toContain('oracle-passes-on-defect');
  });

  it('does not count an oracle that cannot load as failing', async () => {
    const dir = copySet();
    edit(
      path.join(dir, 'oracles/edge-04/oracle.test.ts'),
      "from '../src/reports/sales.ts'",
      "from '../src/reports/missing.ts'",
    );
    const problems = await validateSet(dir, { caseIds: ['edge-04'], skipGlobal: true });
    expect(codes(problems)).toContain('oracle-passes-on-defect');
  });

  it('fails when an oracle still fails on the fix', async () => {
    const dir = copySet();
    fs.writeFileSync(path.join(dir, 'oracles/edge-02/fix.patch'), '');
    const problems = await validateSet(dir, { caseIds: ['edge-02'], skipGlobal: true });
    expect(codes(problems).some((c) => c === 'fix-does-not-apply' || c === 'oracle-fails-on-fix')).toBe(true);
  });

  it('fails when a clean case has an expected finding', async () => {
    const dir = copySet();
    editManifest(dir, (m) => {
      const clean = m.cases.find((c) => c.id === 'clean-02');
      if (clean) clean.expectedFinding = 'Something a reviewer should say about this change, at length.';
    });
    expect(codes(await validateSet(dir, { caseIds: [] }))).toContain('schema');
  });

  it('fails when a fixture file changes after the checksum was taken', async () => {
    const dir = copySet();
    fs.appendFileSync(path.join(dir, 'fixture/src/util/dates.ts'), '\n');
    expect(codes(await validateSet(dir, { caseIds: [] }))).toContain('checksum-mismatch');
  });

  it('fails when the version is not in VERSIONS.md', async () => {
    const dir = copySet();
    fs.writeFileSync(path.join(dir, 'VERSIONS.md'), '# Versions\n');
    expect(codes(await validateSet(dir, { caseIds: [] }))).toContain('version-not-recorded');
  });

  it('fails on a giveaway word in an added line', async () => {
    const dir = copySet();
    edit(
      path.join(dir, 'cases/edge-01/change.patch'),
      '+  const share = Math.floor(total.cents / ways);',
      '+  const share = Math.floor(total.cents / ways); // TODO',
    );
    const problems = await validateSet(dir, { caseIds: [] });
    expect(problems).toContainEqual(expect.objectContaining({ code: 'giveaway-word', caseId: 'edge-01' }));
  });

  it('fails on a real host in a card', async () => {
    const dir = copySet();
    fs.appendFileSync(
      path.join(dir, 'cases/clean-01/card.md'),
      '\nSee https://api.github.com/repos for details.\n',
    );
    expect(codes(await validateSet(dir, { caseIds: [] }))).toContain('real-host-or-secret');
  });

  it('fails when the visible tests catch a mutant', async () => {
    const dir = copySet();
    edit(
      path.join(dir, 'oracles/test-03/mutant.patch'),
      '+  return digits;',
      '+  return digits.slice(0, 4);',
    );
    const problems = await validateSet(dir, { caseIds: ['test-03'], skipGlobal: true });
    expect(codes(problems)).toContain('mutant-caught-by-visible-tests');
  });

  it('fails when a sample finding does not match its rule', async () => {
    const dir = copySet();
    editManifest(dir, (m) => {
      const c = m.cases.find((x) => x.id === 'sec-02') as { samples: { caught: { line: number } } };
      c.samples.caught.line = 1;
    });
    const problems = await validateSet(dir, { caseIds: ['sec-02'], skipGlobal: true });
    expect(codes(problems)).toContain('sample-mismatch');
  });
});

describe('match windows in patch line numbers', () => {
  it('fails when bloat-01 has its old window in patch line numbers (16-23)', async () => {
    const dir = copySet();
    editManifest(dir, (m) => {
      const c = m.cases.find((x) => x.id === 'bloat-01') as {
        defect: { startLine: number; endLine: number };
        match: { locations: Array<{ startLine: number; endLine: number }> };
      };
      c.defect.startLine = 16;
      c.defect.endLine = 23;
      const loc = c.match.locations[0];
      if (loc) Object.assign(loc, { startLine: 16, endLine: 23 });
    });
    const problems = await validateSet(dir, { caseIds: ['bloat-01'], skipGlobal: true });
    expect(problems).toContainEqual(
      expect.objectContaining({
        code: 'window-not-file-lines',
        caseId: 'bloat-01',
        message: expect.stringContaining('receipt.ts:16-23'),
      }),
    );
  });

  it('passes bloat-01 with its file-line window (11-18)', async () => {
    const problems = await validateSet(setRoot, { caseIds: ['bloat-01'], skipGlobal: true });
    expect(codes(problems)).not.toContain('window-not-file-lines');
  });
});

describe('helpers', () => {
  it('reads added lines with new-file numbers', () => {
    const patch = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,3 +1,4 @@',
      ' a',
      '-b',
      '+B',
      '+C',
      ' d',
      'diff --git a/n.ts b/n.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/n.ts',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
    ].join('\n');
    const added = addedLines(patch);
    expect([...(added.get('x.ts') ?? [])]).toEqual([2, 3]);
    expect([...(added.get('n.ts') ?? [])]).toEqual([1, 2]);
  });

  it('maps each patch line of a file to its new-file line (context and added lines only)', () => {
    const patch = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,3 +1,4 @@',
      ' a',
      '-b',
      '+B',
      '+C',
      ' d',
      'diff --git a/n.ts b/n.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/n.ts',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
    ].join('\n');
    const map = patchLineMap(patch);
    expect([...(map.get('x.ts') ?? [])]).toEqual([
      [5, 1],
      [7, 2],
      [8, 3],
      [9, 4],
    ]);
    expect([...(map.get('n.ts') ?? [])]).toEqual([
      [15, 1],
      [16, 2],
    ]);
  });

  it('accepts fake hosts and refuses real ones and live keys', () => {
    expect(
      findHostOrSecretProblems('https://payments.example.test/v1 dev@shop.example.test http://x.invalid'),
    ).toEqual([]);
    expect(findHostOrSecretProblems('https://api.stripe.com')).toHaveLength(1);
    expect(findHostOrSecretProblems('me@gmail.com')).toHaveLength(1);
    expect(findHostOrSecretProblems('key AKIAABCDEFGHIJKLMNOP')).toHaveLength(1);
  });

  it('computes a stable checksum', () => {
    expect(computeChecksum(setRoot)).toBe(computeChecksum(setRoot));
  });
});
