import { e2eTestPathMatcher } from '../testing/index.ts';
import { globToRegExp } from './high-risk.ts';

/** What a changed path is. Everything but `code` is non-code: an owner approval carries over a change made only of these. */
export type ChangeKind = 'e2e' | 'unit_test' | 'docs' | 'changelog' | 'whats_new' | 'code';

/** Paths that always count as code, even when a non-code pattern also matches (code wins). */
export const ALWAYS_CODE_GLOBS: readonly string[] = [
  // test and tool configuration
  '**/*.config.*',
  '**/vitest.workspace.*',
  '**/tsconfig*.json',
  '**/.mocharc*',
  '**/cypress.json',
  // dependencies
  '**/package.json',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/.npmrc',
  '**/.yarnrc*',
  // CI
  '.github/**',
  '.gitlab-ci.yml',
  '.gitlab/**',
  '.circleci/**',
  '.buildkite/**',
  '**/azure-pipelines*.yml',
  '**/Jenkinsfile',
  // scripts
  'scripts/**',
  '**/scripts/**',
  '**/*.sh',
  '**/*.bash',
  '**/*.ps1',
  '**/Makefile',
  // containers
  '**/Dockerfile',
  '**/Dockerfile.*',
  '**/*.Dockerfile',
  '**/*.dockerfile',
  '**/Containerfile',
  '**/.dockerignore',
  '**/docker-compose*.yml',
  '**/docker-compose*.yaml',
  '**/compose.yml',
  '**/compose.yaml',
  '**/compose.*.yml',
  '**/compose.*.yaml',
  // migrations and schema
  '**/migrations/**',
  '**/migration/**',
  '**/data-migrations/**',
  '**/*.sql',
  '**/prisma/**',
  '**/alembic/**',
  'apps/server/src/db/**',
  // submodules
  '.gitmodules',
];

/** Test setup files (globalSetup, setupFiles): the basename says setup or teardown and has a script extension. */
const SETUP_FILE =
  /(?:^|[-_.])(?:global[-_]?)?(?:setup|teardown)(?:[-_.][^/]*)?\.[cm]?[jt]sx?$|^setupTests\.[cm]?[jt]sx?$/i;
const TEST_FILE = /\.(?:test|spec)\./i;

export const UNIT_TEST_GLOBS: readonly string[] = [
  '**/test/**',
  '**/tests/**',
  '**/__tests__/**',
  '**/*.test.*',
  '**/*.spec.*',
];
/** Document files only: any other file under `docs/` (a script, a config, source code) is code. */
export const DOC_GLOBS: readonly string[] = [
  '**/*.md',
  '**/*.mdx',
  'docs/**/*.txt',
  'docs/**/*.rst',
  'docs/**/*.adoc',
  'docs/**/*.png',
  'docs/**/*.jpg',
  'docs/**/*.jpeg',
  'docs/**/*.gif',
  'docs/**/*.webp',
  'docs/**/*.svg',
];
export const WHATS_NEW_GLOBS: readonly string[] = ['apps/web/src/whats-new/entries/*.md'];

const compile = (globs: readonly string[]) => globs.map(globToRegExp);
const ALWAYS_CODE = compile(ALWAYS_CODE_GLOBS);
const UNIT_TEST = compile(UNIT_TEST_GLOBS);
const DOCS = compile(DOC_GLOBS);
const WHATS_NEW = compile(WHATS_NEW_GLOBS);

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

/** The kind of one repository-relative path. Order: always-code, changelog, what's-new, E2E, unit tests, docs, else code. */
export function changeKindOf(path: string, e2eGlobs: readonly string[]): ChangeKind {
  const p = norm(path);
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (ALWAYS_CODE.some((re) => re.test(p))) return 'code';
  if (SETUP_FILE.test(base) && !TEST_FILE.test(base)) return 'code';
  if (base.toLowerCase() === 'changelog.md') return 'changelog';
  if (WHATS_NEW.some((re) => re.test(p))) return 'whats_new';
  if (e2eTestPathMatcher(e2eGlobs)(p)) return 'e2e';
  if (UNIT_TEST.some((re) => re.test(p))) return 'unit_test';
  if (DOCS.some((re) => re.test(p))) return 'docs';
  return 'code';
}

export function isNonCodePath(path: string, e2eGlobs: readonly string[]): boolean {
  return changeKindOf(path, e2eGlobs) !== 'code';
}

/** Splits the changed paths; an empty `code` list means the owner approval may carry over. */
export function classifyChangedPaths(
  paths: readonly string[],
  e2eGlobs: readonly string[],
): { code: string[]; nonCode: string[] } {
  const code: string[] = [];
  const nonCode: string[] = [];
  for (const p of paths) (isNonCodePath(p, e2eGlobs) ? nonCode : code).push(p);
  return { code, nonCode };
}

/** Docs, changelog and what's-new: the only changes a test pass carries over. */
export function isDocsOnlyKind(kind: ChangeKind): boolean {
  return kind === 'docs' || kind === 'changelog' || kind === 'whats_new';
}

/** Splits the changed paths for a test verdict: an empty `blocking` list (no code, E2E or unit test) means it carries over. */
export function classifyForTest(
  paths: readonly string[],
  e2eGlobs: readonly string[],
): { blocking: string[]; docs: string[] } {
  const blocking: string[] = [];
  const docs: string[] = [];
  for (const p of paths) (isDocsOnlyKind(changeKindOf(p, e2eGlobs)) ? docs : blocking).push(p);
  return { blocking, docs };
}

/** "a, b, c and 4 more" for thread and Desk texts. */
export function pathListText(paths: readonly string[], max = 10): string {
  if (paths.length <= max) return paths.join(', ');
  return `${paths.slice(0, max).join(', ')} and ${paths.length - max} more`;
}
