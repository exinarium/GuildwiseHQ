import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CiDefinition, CiJob } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckLaunch } from '../src/checks/run.ts';
import { type CiJobsInput, ciLogTail, runCiJobs } from '../src/ci/run-jobs.ts';
import { redact, registeredSecretCount, registerSecret, unregisterSecret } from '../src/secrets/redact.ts';

const RUN = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';

function job(name: string, steps: Array<[string, string]>, extra: Partial<CiJob> = {}): CiJob {
  return { name, services: [], secrets: [], steps: steps.map(([n, run]) => ({ name: n, run })), ...extra };
}

function input(jobs: CiJob[], over: Partial<CiJobsInput> = {}): CiJobsInput & { launches: string[][] } {
  const dir = mkdtempSync(join(tmpdir(), 'ci-jobs-'));
  const checkout = join(dir, 'checkout');
  mkdirSync(checkout);
  const launches: string[][] = [];
  const definition: CiDefinition = { version: 1, repo: 'acme/web', jobs };
  return {
    runId: RUN,
    checkout,
    definition,
    env: (j) => ({ CI: 'true', GUILDWISE_CI_JOB: j.name }),
    secretsFor: () => ({ env: {}, report: [] }),
    services: {
      up: async () => {
        throw new Error('no services expected');
      },
    },
    // a pass-through launch: the argv runs as is, with the extra env (no bubblewrap in unit tests)
    launch: async (argv, key, o) => {
      launches.push([key, ...argv]);
      return {
        cmd: argv[0] as string,
        args: argv.slice(1),
        env: { PATH: process.env.PATH ?? '', ...o.extraEnv },
        sandbox: 'sandboxed',
      } satisfies CheckLaunch;
    },
    logDir: join(dir, 'logs'),
    launches,
    ...over,
  };
}

const secretsToClean: string[] = [];
afterEach(() => {
  for (const s of secretsToClean.splice(0)) unregisterSecret(s);
});

describe('runCiJobs', () => {
  it('runs the jobs in declaration order and every step of a passing job', async () => {
    const i = input([
      job('lint', [['Lint', 'echo linting']]),
      job('test', [
        ['Install', 'echo installing'],
        ['Test', 'echo testing'],
      ]),
    ]);
    const r = await runCiJobs(i);
    expect(r.map((j) => [j.name, j.status])).toEqual([
      ['lint', 'passed'],
      ['test', 'passed'],
    ]);
    expect(i.launches.map((l) => l[0])).toEqual([
      `ci-${RUN.slice(0, 8)}-0`,
      `ci-${RUN.slice(0, 8)}-1`,
      `ci-${RUN.slice(0, 8)}-1`,
    ]);
    expect(i.launches[0]?.slice(1, 7)).toEqual(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c']);
    expect(r[1]?.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
    expect(r[1]?.logTail).toContain('testing');
    expect(r[1]?.failingStep).toBeNull();
  });

  it('records the test files a step log shows as per-file results, and marks a log it could not read', async () => {
    const i = input([
      job('tests', [
        [
          'Test',
          "printf ' ✓ test/a.test.ts (3 tests) 5ms\\n ↓ test/b.test.ts (2 tests | 2 skipped)\\n Test Files  2 passed (2)\\n'",
        ],
      ]),
      job('plain', [['Build', 'echo building']]),
    ]);
    const r = await runCiJobs(i);
    expect(r[0]?.testFiles?.map((f) => [f.path, f.status])).toEqual([
      ['test/a.test.ts', 'passed'],
      ['test/b.test.ts', 'skipped'],
    ]);
    expect(r[0]?.testFilesComplete).toBe(true);
    expect(r[1]?.testFiles).toBeUndefined();
    expect(r[1]?.testFilesComplete).toBeUndefined();
  });

  it('stops a job at the failing step, names it, and still runs the next job', async () => {
    const i = input([
      job('test', [
        ['Install', 'echo ok'],
        ['Test', 'echo boom >&2; exit 3'],
        ['After', 'echo never'],
      ]),
      job('build', [['Build', 'echo built']]),
    ]);
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('failed');
    expect(r[0]?.failingStep).toEqual({ index: 1, name: 'Test', command: 'echo boom >&2; exit 3' });
    expect(r[0]?.summary).toBe('step 2 "Test" failed (exit 3)');
    expect(r[0]?.steps.map((s) => s.status)).toEqual(['passed', 'failed', 'not_run']);
    expect(r[0]?.steps[1]?.exitCode).toBe(3);
    expect(r[0]?.logTail).toContain('boom');
    expect(r[0]?.logTail.join('\n')).not.toContain('never');
    expect(r[1]?.status).toBe('passed');
  });

  it('uses pipefail: a failing command early in a pipe fails the step', async () => {
    const r = await runCiJobs(input([job('t', [['Pipe', 'false | cat']])]));
    expect(r[0]?.status).toBe('failed');
  });

  it('times a job out on its own limit, shared by its steps', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let t = 0;
      const i = input([job('slow', [['Sleep', 'sleep 5']], { timeoutMin: 1 })], {
        now: () => t,
        launch: async (argv, _k, o) => {
          // the job's whole minute is used up by the time the step launches: capture gets ~0 ms
          t += 60_000 - 50;
          return {
            cmd: argv[0] as string,
            args: argv.slice(1),
            env: { PATH: process.env.PATH ?? '', ...o.extraEnv },
          };
        },
      });
      const r = await runCiJobs(i);
      expect(r[0]?.status).toBe('timed_out');
      expect(r[0]?.failingStep?.name).toBe('Sleep');
      expect(r[0]?.summary).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('a launch that throws (no sandbox) makes the job error, never a host run', async () => {
    const i = input([job('a', [['A', 'echo a']]), job('b', [['B', 'echo b']])], {
      launch: async () => {
        throw new Error('CI checks run only in the sandbox');
      },
    });
    const r = await runCiJobs(i);
    expect(r.map((j) => j.status)).toEqual(['error', 'error']);
    expect(r[0]?.summary).toContain('could not run here: CI checks run only in the sandbox');
  });

  it('exit 127 (missing tool) and an offline install are error, not failed', async () => {
    const r = await runCiJobs(
      input([
        job('tool', [['Missing', 'definitely-not-a-tool-xyz']]),
        job('offline', [['Install', 'echo "ERR_PNPM_NO_OFFLINE_META foo" >&2; exit 1']]),
      ]),
    );
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).toContain('could not run here');
    expect(r[1]?.status).toBe('error');
    expect(r[1]?.summary).toContain('offline');
  });

  it('a workdir that does not exist makes the job error', async () => {
    const r = await runCiJobs(input([job('w', [['A', 'echo a']], { workdir: 'nope' })]));
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).toContain('nope');
  });

  it('gives a step the job variables, then its own (the step wins), and the base variables stay', async () => {
    const i = input([
      {
        name: 'v',
        services: [],
        secrets: [],
        env: { MODE: 'job', ONLY_JOB: 'j' },
        steps: [
          {
            name: 'Own',
            env: { MODE: 'step', ONLY_STEP: 's' },
            run: 'echo "[$MODE|$ONLY_JOB|$ONLY_STEP|$CI]"',
          },
          { name: 'Plain', run: 'echo "[$MODE|${ONLY_STEP:-none}]"' },
        ],
      },
    ]);
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('passed');
    expect(r[0]?.logTail).toContain('[step|j|s|true]');
    expect(r[0]?.logTail).toContain('[job|none]');
  });

  it('never passes a variable the runner manages (LD_PRELOAD, BASH_ENV, GIT_*) to the sandbox launch', async () => {
    const seen: Array<Record<string, string>> = [];
    const i = input(
      [
        {
          name: 'v',
          services: [],
          secrets: [],
          env: { LD_PRELOAD: './x.so', KEEP_JOB: 'j' },
          steps: [
            {
              name: 'Own',
              env: { LD_LIBRARY_PATH: '.', BASH_ENV: './evil.sh', GIT_DIR: '/x', KEEP_STEP: 's' },
              run: 'echo ok',
            },
          ],
        },
      ],
      {
        launch: async (argv, _k, o) => {
          seen.push(o.extraEnv);
          // never hand the refused names to a real process in the test either
          return { cmd: argv[0] as string, args: argv.slice(1), env: { PATH: process.env.PATH ?? '' } };
        },
      },
    );
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('passed');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ KEEP_JOB: 'j', KEEP_STEP: 's', CI: 'true' });
    for (const k of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'BASH_ENV', 'GIT_DIR'])
      expect(seen[0]).not.toHaveProperty(k);
    expect(r[0]?.logTail.join('\n')).toContain('left out: LD_PRELOAD (managed by the Guildwise app)');
  });

  it('runs a step in its own folder (relative to the repository), else in the job folder', async () => {
    const i = input([]);
    mkdirSync(join(i.checkout, 'app', 'web'), { recursive: true });
    mkdirSync(join(i.checkout, 'tools'));
    i.definition.jobs.push({
      name: 'w',
      services: [],
      secrets: [],
      workdir: 'app',
      steps: [
        { name: 'Job folder', run: 'echo "in=$(basename "$PWD")"' },
        { name: 'Step folder', workdir: 'tools', run: 'echo "in=$(basename "$PWD")"' },
        { name: 'Nested', workdir: 'app/web', run: 'echo "in=$(basename "$PWD")"' },
      ],
    });
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('passed');
    expect(r[0]?.logTail.filter((l) => l.startsWith('in='))).toEqual(['in=app', 'in=tools', 'in=web']);
  });

  it('a step folder that does not exist fails that step with an error and runs nothing after it', async () => {
    const r = await runCiJobs(
      input([
        {
          name: 's',
          services: [],
          secrets: [],
          steps: [
            { name: 'A', run: 'echo a' },
            { name: 'B', workdir: 'missing', run: 'echo b' },
            { name: 'C', run: 'echo c' },
          ],
        },
      ]),
    );
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).toContain('missing');
    expect(r[0]?.failingStep?.index).toBe(1);
    expect(r[0]?.steps.map((s) => s.status)).toEqual(['passed', 'error', 'not_run']);
  });

  it('masks a registered secret in the log file and the tail, and gives it only to its own job', async () => {
    const value = 'sup3r-s3cret-value-123';
    registerSecret(value);
    secretsToClean.push(value);
    const i = input(
      [
        job('a', [['Print', 'echo "token=$MY_TOKEN"; echo "raw $MY_TOKEN"; exit 1']], {
          secrets: ['MY_TOKEN'],
        }),
        job('b', [['Print', 'echo "b sees [${MY_TOKEN:-nothing}]"']]),
      ],
      {
        secretsFor: (
          j,
        ): { env: Record<string, string>; report: Array<{ name: string; supplied: boolean }> } =>
          j.name === 'a'
            ? { env: { MY_TOKEN: value }, report: [{ name: 'MY_TOKEN', supplied: true }] }
            : { env: {}, report: [] },
      },
    );
    const r = await runCiJobs(i);
    const logA = readFileSync(r[0]?.logPath as string, 'utf8');
    expect(logA).not.toContain(value);
    expect(r[0]?.logTail.join('\n')).not.toContain(value);
    expect(r[0]?.logTail.join('\n')).toContain('raw ***');
    expect(r[1]?.logTail).toContain('b sees [nothing]');
    expect(r[0]?.secrets).toEqual([{ name: 'MY_TOKEN', supplied: true }]);
  });

  it('a blocked secret makes the job error and no step runs', async () => {
    const i = input([job('a', [['A', 'echo a']], { secrets: ['X_KEY'] })], {
      secretsFor: () => ({
        env: {},
        report: [{ name: 'X_KEY', supplied: false, reason: 'not released here' }],
        blocked: 'waiting for your yes to give X_KEY to this job',
      }),
    });
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).toContain('waiting for your yes');
    expect(i.launches).toHaveLength(0);
  });

  it('brings services up once per job and down after a failure, with their env and forwards', async () => {
    const up = vi.fn(async () => ({
      env: { DATABASE_URL: 'postgres://x' },
      forwards: [{ name: 'postgres', host: '127.0.0.1', port: 55432 }],
      report: [{ kind: 'postgres' as const, version: '16', image: 'postgres@sha256:abc' }],
      down,
    }));
    const down = vi.fn(async () => {});
    const seen: unknown[] = [];
    const base = input([
      job('db', [['Query', 'echo "$DATABASE_URL"; exit 1']], {
        services: [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }],
      }),
    ]);
    const r = await runCiJobs({
      ...base,
      services: { up },
      launch: async (argv, k, o) => {
        seen.push(o.services);
        return base.launch(argv, k, o);
      },
    });
    expect(up).toHaveBeenCalledTimes(1);
    expect(down).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual([{ name: 'postgres', host: '127.0.0.1', port: 55432 }]);
    expect(r[0]?.status).toBe('failed');
    expect(r[0]?.logTail).toContain('postgres://x');
    expect(r[0]?.services[0]?.image).toBe('postgres@sha256:abc');
  });

  it('a service that cannot start makes the job error and no step runs', async () => {
    const i = input(
      [
        job('db', [['A', 'echo a']], {
          services: [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }],
        }),
      ],
      {
        services: {
          up: async () => {
            throw new Error('Docker is off');
          },
        },
      },
    );
    const r = await runCiJobs(i);
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).toBe('the test Postgres could not start: Docker is off');
    expect(i.launches).toHaveLength(0);
  });

  it('an abort makes the jobs after it skipped', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runCiJobs(
      input([job('a', [['A', 'echo a']]), job('b', [['B', 'echo b']])], { signal: ac.signal }),
    );
    expect(r.map((j) => j.status)).toEqual(['skipped', 'skipped']);
  });
});

describe('ciLogTail', () => {
  it('keeps the last 200 non-empty lines, at most 500 characters each and 16 KB in all', () => {
    const many = Array.from({ length: 500 }, (_, n) => `line ${n}`).join('\n\n');
    const t = ciLogTail(many);
    expect(t).toHaveLength(200);
    expect(t.at(-1)).toBe('line 499');
    const wide = Array.from({ length: 100 }, () => 'x'.repeat(900)).join('\n');
    const w = ciLogTail(wide);
    expect(w.every((l) => l.length === 500)).toBe(true);
    expect(w.reduce((n, l) => n + l.length + 1, 0)).toBeLessThanOrEqual(16_000);
  });

  it('keeps 20 lines when asked (a passed job)', () => {
    expect(ciLogTail(Array.from({ length: 50 }, (_, n) => `l${n}`).join('\n'), 20)).toHaveLength(20);
  });

  it('strips ANSI colours', () => {
    expect(ciLogTail('\u001b[31mred\u001b[0m')).toEqual(['red']);
  });
});

describe('the job password is dropped when the job ends', () => {
  const PW = 'job-password-0123456789';
  const pgJob = (steps: Array<[string, string]>) =>
    job('db', steps, {
      services: [{ kind: 'postgres', version: '16', database: 'app', urlEnv: 'DATABASE_URL' }],
    });
  function withServices(over: Partial<CiJobsInput> = {}) {
    const events: string[] = [];
    const release = vi.fn(() => {
      events.push('release');
      unregisterSecret(PW);
    });
    const services: CiJobsInput['services'] = {
      up: async () => {
        registerSecret(PW);
        return {
          env: { PGPASSWORD: PW },
          forwards: [],
          report: [],
          down: async () => {
            events.push('down');
          },
          release,
        };
      },
    };
    return { release, events, services, over };
  }

  it('a passing job: registered during the job, released after down, size back to before', async () => {
    const before = registeredSecretCount();
    const { release, events, services } = withServices();
    let during = '';
    const i = input([pgJob([['Echo', 'echo "$PGPASSWORD"']])], { services });
    const r = await runCiJobs({
      ...i,
      launch: async (argv, key, o) => {
        during = redact(PW);
        return i.launch(argv, key, o);
      },
    });
    expect(r[0]?.status).toBe('passed');
    expect(during).toBe('***');
    expect(r[0]?.logTail).toContain('***');
    expect(release).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['down', 'release']);
    expect(redact(PW)).toBe(PW);
    expect(registeredSecretCount()).toBe(before);
  });

  it('a failing step: released once', async () => {
    const before = registeredSecretCount();
    const { release, services } = withServices();
    const r = await runCiJobs(input([pgJob([['Fail', 'exit 4']])], { services }));
    expect(r[0]?.status).toBe('failed');
    expect(release).toHaveBeenCalledTimes(1);
    expect(registeredSecretCount()).toBe(before);
  });

  it('an aborted job: released once', async () => {
    const before = registeredSecretCount();
    const ac = new AbortController();
    const { release, services } = withServices();
    const r = await runCiJobs(
      input([pgJob([['Echo', 'echo hi']])], {
        signal: ac.signal,
        services: {
          up: async (j, ix) => {
            const s = await services.up(j, ix);
            ac.abort();
            return s;
          },
        },
      }),
    );
    expect(r[0]?.summary).toBe('stopped: the runner stopped');
    expect(release).toHaveBeenCalledTimes(1);
    expect(registeredSecretCount()).toBe(before);
  });

  it('a timed-out job: released once', async () => {
    const before = registeredSecretCount();
    const { release, services } = withServices();
    let calls = 0;
    // started, the deadline, the step start: then the time limit is used up
    const now = () => (++calls > 3 ? 10 * 60 * 60_000 : 0);
    const r = await runCiJobs(input([pgJob([['Echo', 'echo hi']])], { services, now }));
    expect(r[0]?.status).toBe('timed_out');
    expect(release).toHaveBeenCalledTimes(1);
    expect(registeredSecretCount()).toBe(before);
  });

  it('the summary is masked before the password is dropped', async () => {
    const { release, services } = withServices();
    const r = await runCiJobs(
      input([pgJob([['Echo', 'echo hi']])], {
        services,
        launch: async () => {
          throw new Error(`launch refused: ${PW}`);
        },
      }),
    );
    expect(r[0]?.status).toBe('error');
    expect(r[0]?.summary).not.toContain(PW);
    expect(r[0]?.summary).toContain('***');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a release that throws does not replace the result', async () => {
    const r = await runCiJobs(
      input([pgJob([['Echo', 'echo hi']])], {
        services: {
          up: async () => ({
            env: {},
            forwards: [],
            report: [],
            down: async () => {},
            release: () => {
              throw new Error('boom');
            },
          }),
        },
      }),
    );
    expect(r[0]?.status).toBe('passed');
  });
});
