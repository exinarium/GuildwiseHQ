import { describe, expect, it } from 'vitest';
import {
  bundleHash,
  type CiDefinition,
  ciDiff,
  ciFileHash,
  ciFilePath,
  isCiPath,
  lintCiDefinition,
  parseCiDefinition,
  type RecipeInspectResult,
  serializeCiDefinition,
  validateCiDefinition,
  withoutCiFiles,
} from '../src/delivery/index.ts';

const base = (): Record<string, unknown> => ({
  version: 1,
  repo: 'acme/web',
  jobs: [
    {
      name: 'test',
      workdir: 'apps/server',
      timeoutMin: 30,
      services: [{ kind: 'postgres' }],
      secrets: ['NPM_TOKEN'],
      steps: [
        { name: 'Install', run: 'pnpm install --frozen-lockfile' },
        { name: 'Run tests', run: 'pnpm test' },
      ],
    },
  ],
});

const valid = (): CiDefinition => {
  const r = validateCiDefinition(base());
  if (!r.ok) throw new Error(r.error);
  return r.definition;
};

describe('CI definition schema', () => {
  it('accepts a job with a test Postgres and fills the service defaults', () => {
    const d = valid();
    expect(d.jobs[0]?.services).toEqual([
      { kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' },
    ]);
    expect(d.jobs[0]?.steps.map((s) => s.name)).toEqual(['Install', 'Run tests']);
  });

  it('refuses an empty command and names the job and the step', () => {
    const b = base();
    (b.jobs as Array<{ steps: Array<{ run: string }> }>)[0]!.steps[1]!.run = '   ';
    const r = validateCiDefinition(b);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('job "test", step 2 ("Run tests"): the command is empty');
  });

  it('refuses a duplicate job name, case-insensitive', () => {
    const b = base();
    const jobs = b.jobs as Array<Record<string, unknown>>;
    jobs.push({ name: 'Test', steps: [{ name: 'x', run: 'true' }] });
    const r = validateCiDefinition(b);
    expect(r).toEqual({ ok: false, error: 'job "Test" is listed twice' });
  });

  it('refuses an unknown service kind with a plain message', () => {
    const b = base();
    (b.jobs as Array<Record<string, unknown>>)[0]!.services = [{ kind: 'redis' }];
    const r = validateCiDefinition(b);
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.error).toContain(
        'job "test", service 1: unknown service "redis": only a test Postgres (kind: postgres) is supported',
      );
  });

  it('refuses two Postgres services in one job', () => {
    const b = base();
    (b.jobs as Array<Record<string, unknown>>)[0]!.services = [{ kind: 'postgres' }, { kind: 'postgres' }];
    const r = validateCiDefinition(b);
    expect(r).toEqual({ ok: false, error: 'job "test" has two test Postgres services: one is enough' });
  });

  it('refuses an unknown field (a typo is an error, not ignored)', () => {
    const b = base();
    (b.jobs as Array<Record<string, unknown>>)[0]!.step = [];
    const r = validateCiDefinition(b);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('job "test": unknown field "step"');
  });

  it('refuses a bad secret name and a duplicate secret', () => {
    const b = base();
    (b.jobs as Array<Record<string, unknown>>)[0]!.secrets = ['npm_token'];
    const r = validateCiDefinition(b);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('a secret name is UPPER_SNAKE_CASE');
    (b.jobs as Array<Record<string, unknown>>)[0]!.secrets = ['NPM_TOKEN', 'NPM_TOKEN'];
    expect(validateCiDefinition(b)).toEqual({
      ok: false,
      error: 'job "test" asks for the secret NPM_TOKEN twice',
    });
  });

  it('refuses a workdir that leaves the repository and a job without steps', () => {
    const b = base();
    (b.jobs as Array<Record<string, unknown>>)[0]!.workdir = '../x';
    expect(validateCiDefinition(b).ok).toBe(false);
    const c = base();
    (c.jobs as Array<Record<string, unknown>>)[0]!.steps = [];
    const r = validateCiDefinition(c);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('a job needs at least one step');
  });

  it('reports invalid YAML and an empty file without throwing', () => {
    expect(parseCiDefinition('jobs: [').ok).toBe(false);
    expect(parseCiDefinition('')).toEqual({
      ok: false,
      error: 'the CI checks file is empty or not a list of jobs',
    });
  });
});

describe('serializeCiDefinition and the file hash', () => {
  it('round-trips through parseCiDefinition', () => {
    const d = valid();
    const text = serializeCiDefinition(d);
    expect(text.startsWith('# CI checks for acme/web.')).toBe(true);
    expect(parseCiDefinition(text)).toEqual({ ok: true, definition: d });
  });

  it('gives the same bytes and hash for the same definition, another hash for one changed step', () => {
    const a = serializeCiDefinition(valid());
    const b = serializeCiDefinition(valid());
    expect(a).toBe(b);
    expect(ciFileHash(a)).toBe(ciFileHash(b));
    expect(ciFileHash(a)).toMatch(/^[0-9a-f]{64}$/);
    const changed = valid();
    changed.jobs[0]!.steps[1]!.run = 'pnpm test --run';
    expect(ciFileHash(serializeCiDefinition(changed))).not.toBe(ciFileHash(a));
  });

  it('does not depend on the key order of the input', () => {
    const r = validateCiDefinition({
      jobs: [{ steps: [{ run: 'true', name: 'ok' }], name: 'lint' }],
      repo: 'acme/web',
      version: 1,
    });
    const s = validateCiDefinition({
      version: 1,
      repo: 'acme/web',
      jobs: [{ name: 'lint', steps: [{ name: 'ok', run: 'true' }] }],
    });
    if (!r.ok || !s.ok) throw new Error('invalid');
    expect(serializeCiDefinition(r.definition)).toBe(serializeCiDefinition(s.definition));
  });
});

describe('ciFilePath', () => {
  it('slugs a repository name into one flat file under ci/', () => {
    expect(ciFilePath('acme/web')).toBe('ci/acme__web.yml');
    expect(ciFilePath('Group/Sub/Project')).toBe('ci/group__sub__project.yml');
    expect(ciFilePath('acme/my repo!')).toBe('ci/acme__my-repo-.yml');
    expect(isCiPath('ci/acme__web.yml')).toBe(true);
    expect(isCiPath('ci')).toBe(true);
    expect(isCiPath('cid/x.sh')).toBe(false);
    expect(isCiPath('recipe.yaml')).toBe(false);
  });
});

describe('withoutCiFiles', () => {
  const sha = (c: string) => c.repeat(64);
  const inspect = (
    files: Array<{ path: string; mode: '755' | '644'; sha256: string }>,
  ): RecipeInspectResult => ({
    ok: true,
    present: true,
    vaultCommit: 'abc1234',
    hash: bundleHash(files),
    files,
    recipe: { version: 1, environments: [] },
    lint: [{ level: 'error', code: 'secret_in_file', path: 'ci/acme__web.yml', message: 'x' }],
  });

  it('turns a bundle of only CI files into an absent recipe', () => {
    const r = withoutCiFiles(inspect([{ path: 'ci/acme__web.yml', mode: '644', sha256: sha('a') }]));
    expect(r.ok && r.present).toBe(false);
    if (r.ok) {
      expect(r.recipe).toBeNull();
      expect(r.lint).toEqual([]);
      expect(r.files).toEqual([]);
      expect(r.parseError).toBeUndefined();
    }
  });

  it('gives the recipe-only hash when the bundle also holds CI files', () => {
    const recipeFiles = [
      { path: 'recipe.yaml', mode: '644' as const, sha256: sha('b') },
      { path: 'deploy.sh', mode: '755' as const, sha256: sha('c') },
    ];
    const r = withoutCiFiles(
      inspect([...recipeFiles, { path: 'ci/acme__web.yml', mode: '644', sha256: sha('a') }]),
    );
    expect(r.ok && r.hash).toBe(bundleHash(recipeFiles));
    if (r.ok) {
      expect(r.present).toBe(true);
      expect(r.files.map((f) => f.path)).toEqual(['recipe.yaml', 'deploy.sh']);
      expect(r.lint).toEqual([]);
    }
  });

  it('leaves a result without CI files as it is', () => {
    const i = inspect([{ path: 'recipe.yaml', mode: '644', sha256: sha('b') }]);
    expect(withoutCiFiles(i)).toBe(i);
  });
});

describe('ciDiff and lint', () => {
  it('describes changes in plain words', () => {
    const a = valid();
    const o = valid();
    o.jobs[0]!.steps[1]!.run = 'pnpm test --run';
    o.jobs[0]!.secrets = ['NPM_TOKEN', 'SENTRY_TOKEN'];
    o.jobs.push({ name: 'lint', services: [], secrets: [], steps: [{ name: 'Lint', run: 'pnpm lint' }] });
    expect(ciDiff(a, o)).toEqual([
      'New job lint',
      'Job test: asks for secret SENTRY_TOKEN',
      'Job test: step 2 command changed',
    ]);
    expect(ciDiff(null, o)).toEqual(['New CI checks']);
    expect(ciDiff(a, null)).toEqual(['The CI checks were removed']);
    expect(ciDiff(a, valid())).toEqual(['The file changed (formatting only)']);
  });

  it('reports a requested secret until it is granted, a repo mismatch and a secret in the file', () => {
    const d = valid();
    const l = lintCiDefinition({ path: 'ci/acme__web.yml', definition: d, repoName: 'acme/web' });
    expect(l.map((x) => x.code)).toEqual(['ci_secret_requested']);
    expect(
      lintCiDefinition({
        path: 'ci/acme__web.yml',
        definition: d,
        repoName: 'acme/web',
        grants: [{ job: 'test', secret: 'NPM_TOKEN' }],
      }),
    ).toEqual([]);
    const other = lintCiDefinition({ path: 'ci/acme__core.yml', definition: d, repoName: 'acme/core' });
    expect(other.map((x) => x.code)).toContain('ci_repo_mismatch');
    const secret = lintCiDefinition({
      path: 'ci/acme__web.yml',
      definition: null,
      parseError: 'bad',
      secret: 'a GitHub token',
    });
    expect(secret.map((x) => [x.level, x.code])).toEqual([
      ['error', 'ci_secret_in_file'],
      ['error', 'ci_parse_error'],
    ]);
  });
});
