import { describe, expect, it } from 'vitest';
import {
  type CiDefinition,
  ciDiff,
  isCiReservedEnv,
  isGlibcLoaderEnv,
  parseCiDefinition,
  serializeCiDefinition,
  validateCiDefinition,
} from '../src/delivery/index.ts';

const def = (job: Record<string, unknown>): CiDefinition => {
  const r = validateCiDefinition({
    version: 1,
    repo: 'acme/web',
    jobs: [{ name: 'test', steps: [{ name: 's', run: 'x' }], ...job }],
  });
  if (!r.ok) throw new Error(r.error);
  return r.definition;
};

describe('CI checks: variables and step folders', () => {
  it('a definition without the new fields keeps its exact bytes', () => {
    const text = serializeCiDefinition(def({ workdir: 'web' }));
    expect(text).toBe(
      "# CI checks for acme/web. Edit them on the Environments page; any change needs the Owner's approval.\nversion: 1\nrepo: acme/web\njobs:\n  - name: test\n    workdir: web\n    steps:\n      - name: s\n        run: x\n",
    );
  });

  it('round-trips env and workdir with sorted keys, and leaves empty env out', () => {
    const d = def({
      env: { ZED: '1', ALPHA: 'a' },
      steps: [
        { name: 'one', workdir: 'api', env: { B: '2', A: '1' }, run: 'make' },
        { name: 'two', env: {}, run: 'ls' },
      ],
    });
    const text = serializeCiDefinition(d);
    expect(text).toContain('    env:\n      ALPHA: a\n      ZED: "1"\n');
    expect(text).toContain(
      '      - name: one\n        workdir: api\n        env:\n          A: "1"\n          B: "2"\n        run: make\n',
    );
    expect(text).toContain('      - name: two\n        run: ls\n');
    const back = parseCiDefinition(text);
    expect(back.ok && serializeCiDefinition(back.definition)).toBe(text);
  });

  it('refuses reserved names, secret names and the Postgres URL variable', () => {
    const v = (job: Record<string, unknown>) =>
      validateCiDefinition({
        version: 1,
        repo: 'r',
        jobs: [{ name: 'j', steps: [{ name: 's', run: 'x' }], ...job }],
      });
    expect(v({ env: { PATH: '/x' } })).toMatchObject({
      ok: false,
      error: expect.stringContaining('managed by the Guildwise app'),
    });
    expect(v({ secrets: ['NPM_TOKEN'], env: { NPM_TOKEN: 'x' } })).toMatchObject({ ok: false });
    expect(
      v({ services: [{ kind: 'postgres' }], steps: [{ name: 's', env: { DATABASE_URL: 'x' }, run: 'x' }] }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('step 1'),
    });
    expect(v({ env: { '1BAD': 'x' } }).ok).toBe(false);
    expect(v({ steps: [{ name: 's', workdir: '../up', run: 'x' }] }).ok).toBe(false);
  });

  it('refuses the names that change how a process starts, in job and step variables', () => {
    const v = (job: Record<string, unknown>) =>
      validateCiDefinition({
        version: 1,
        repo: 'r',
        jobs: [{ name: 'j', steps: [{ name: 's', run: 'x' }], ...job }],
      });
    for (const name of [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'LD_AUDIT',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'ENV',
      'IFS',
      'NODE_OPTIONS',
      'NODE_PATH',
      'PYTHONPATH',
      'PERL5LIB',
      'RUBYLIB',
      'GIT_DIR',
      'GLIBC_TUNABLES',
      'GCONV_PATH',
      'LOCPATH',
      'MALLOC_ARENA_MAX',
      'MALLOC_CHECK_',
      'MALLOC_PERTURB_',
      'NLSPATH',
      'HOSTALIASES',
      'RES_OPTIONS',
      'LOCALDOMAIN',
      'TZDIR',
      'GETCONF_DIR',
      'AOM_TOKEN',
      'CLAUDE_CONFIG_DIR',
      'ANTHROPIC_API_KEY',
      'npm_config_registry',
    ]) {
      expect(v({ env: { [name]: './x.so' } })).toMatchObject({
        ok: false,
        error: expect.stringContaining(`job "j": the variable ${name} is managed by the Guildwise app`),
      });
      expect(v({ steps: [{ name: 's', env: { [name]: './x.so' }, run: 'x' }] })).toMatchObject({
        ok: false,
        error: expect.stringContaining(`step 1 ("s"): the variable ${name} is managed by the Guildwise app`),
      });
    }
    // ordinary names, and names that only start like a reserved one, stay allowed
    expect(
      v({ env: { NODE_ENV: 'test', GITHUB_ACTIONS: 'true', LDFLAGS: '-s', ENVIRONMENT: 'ci' } }).ok,
    ).toBe(true);
  });

  it('refuses a secret or a test Postgres URL variable with a name the runner manages', () => {
    const v = (job: Record<string, unknown>) =>
      validateCiDefinition({
        version: 1,
        repo: 'r',
        jobs: [{ name: 'j', steps: [{ name: 's', run: 'x' }], ...job }],
      });
    expect(v({ secrets: ['GLIBC_TUNABLES'] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('the secret GLIBC_TUNABLES'),
    });
    expect(v({ secrets: ['LD_PRELOAD'] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('the secret LD_PRELOAD'),
    });
    expect(v({ services: [{ kind: 'postgres', urlEnv: 'LD_PRELOAD' }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('LD_PRELOAD'),
    });
    // the runner makes the URL itself: an AOM_* name for it is fine
    expect(v({ services: [{ kind: 'postgres', urlEnv: 'AOM_TEST_DB_URL' }] }).ok).toBe(true);
  });

  it('ciDiff names variables and folders, never values', () => {
    const a = def({ env: { A: 'secret-ish', B: 'b' }, steps: [{ name: 's', run: 'x' }] });
    const b = def({
      env: { A: 'other', C: 'c' },
      steps: [{ name: 's', workdir: 'web', env: { X: '1' }, run: 'x' }],
    });
    const changes = ciDiff(a, b);
    expect(changes).toEqual([
      'Job test: variable A changed',
      'Job test: variable C set',
      'Job test: variable B removed',
      'Job test: step 1 folder changed to web',
      'Job test: step 1 variables changed',
    ]);
    expect(changes.join(' ')).not.toContain('other');
  });
});

describe('glibc variables', () => {
  it('are reserved for CI; MALLOC_ is a prefix, the others exact; the loader group is a subset', () => {
    for (const n of [
      'GLIBC_TUNABLES',
      'GCONV_PATH',
      'LOCPATH',
      'MALLOC_CHECK_',
      'MALLOC_ARENA_MAX',
      'NLSPATH',
      'HOSTALIASES',
      'RES_OPTIONS',
      'LOCALDOMAIN',
      'TZDIR',
      'GETCONF_DIR',
    ])
      expect(isCiReservedEnv(n)).toBe(true);
    for (const n of ['MALLOCX', 'TZ', 'LOCPATHS', 'NLSPATH2']) expect(isCiReservedEnv(n)).toBe(false);
    expect(isGlibcLoaderEnv('TZDIR')).toBe(false);
    expect(isGlibcLoaderEnv('MALLOC_PERTURB_')).toBe(true);
  });
});
