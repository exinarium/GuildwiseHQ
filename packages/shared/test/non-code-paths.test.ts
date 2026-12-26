import { describe, expect, it } from 'vitest';
import {
  changeKindOf,
  classifyChangedPaths,
  classifyForTest,
  isNonCodePath,
  pathListText,
} from '../src/workflows/non-code-paths.ts';

const E2E = ['e2e/**', 'tests/e2e/**', 'playwright/**'];

describe('non-code path classifier', () => {
  it.each([
    ['e2e/login.spec.ts', 'e2e'],
    ['e2e/fixtures/user.json', 'e2e'],
    ['apps/server/test/a.test.ts', 'unit_test'],
    ['apps/web/src/__tests__/x.tsx', 'unit_test'],
    ['apps/web/src/a.test.tsx', 'unit_test'],
    ['packages/x/src/b.spec.ts', 'unit_test'],
    ['docs/USER-GUIDE.md', 'docs'],
    ['apps/web/README.md', 'docs'],
    ['CHANGELOG.md', 'changelog'],
    ['apps/web/src/whats-new/entries/2026-12-06-x.md', 'whats_new'],
  ])('%s is non-code (%s)', (path, kind) => {
    expect(changeKindOf(path, E2E)).toBe(kind);
    expect(isNonCodePath(path, E2E)).toBe(true);
  });

  it.each([
    'apps/server/vitest.config.ts',
    'e2e/playwright.config.ts',
    'apps/server/test/global-setup.ts',
    'e2e/guide-global-setup.ts',
    'apps/web/src/test/setup.ts',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'package.json',
    'packages/x/test/package.json',
    '.github/workflows/ci.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    'scripts/release.ts',
    'deploy/run.sh',
    'Dockerfile',
    'apps/server/Dockerfile.prod',
    'docker-compose.yml',
    'compose.yaml',
    'apps/server/src/db/migrations/012.ts',
    'docs/x.sql',
    'apps/server/src/index.ts',
    'apps/web/src/whats-new/entries.ts',
  ])('%s is code', (path) => {
    expect(changeKindOf(path, E2E)).toBe('code');
  });

  it('keeps a test of a setup-named module non-code', () => {
    expect(changeKindOf('apps/server/test/setup-wizard.test.ts', E2E)).toBe('unit_test');
  });

  it('uses the project E2E globs', () => {
    expect(changeKindOf('qa/flows/a.ts', ['qa/**'])).toBe('e2e');
    expect(changeKindOf('qa/flows/a.ts', [])).toBe('code');
  });

  it('classifies a list and normalises separators', () => {
    const r = classifyChangedPaths(['./docs/a.md', 'e2e\\a.spec.ts', 'src/a.ts', 'package.json'], E2E);
    expect(r.nonCode).toEqual(['./docs/a.md', 'e2e\\a.spec.ts']);
    expect(r.code).toEqual(['src/a.ts', 'package.json']);
  });

  it('truncates a long list', () => {
    expect(pathListText(['a', 'b'])).toBe('a, b');
    expect(pathListText(['a', 'b', 'c'], 2)).toBe('a, b and 1 more');
  });
});

describe('narrowed docs classifier', () => {
  it.each(['docs/evil.ts', 'docs/conf.py', 'docs/x.json', 'docs/build.js'])(
    '%s under docs/ is code',
    (path) => {
      expect(changeKindOf(path, E2E)).toBe('code');
    },
  );

  it.each(['docs/a.md', 'docs/img/a.png', 'docs/notes.txt', 'CHANGELOG.md', 'README.md'])(
    '%s is non-code',
    (path) => {
      expect(isNonCodePath(path, E2E)).toBe(true);
    },
  );

  it("lets only docs, changelog and what's-new through a test verdict", () => {
    const r = classifyForTest(
      [
        'docs/a.md',
        'CHANGELOG.md',
        'apps/web/src/whats-new/entries/x.md',
        'e2e/a.spec.ts',
        'src/a.test.ts',
        'src/a.ts',
      ],
      E2E,
    );
    expect(r.docs).toEqual(['docs/a.md', 'CHANGELOG.md', 'apps/web/src/whats-new/entries/x.md']);
    expect(r.blocking).toEqual(['e2e/a.spec.ts', 'src/a.test.ts', 'src/a.ts']);
  });
});
