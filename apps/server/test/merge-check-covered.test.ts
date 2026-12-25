import { unitSuiteKey } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { wholeSuiteKeys } from '../src/commands/merge-check-queue.ts';
import { coveredSuites } from '../src/commands/merge-check-verdict.ts';

const s = (name: string, cmd = ['pnpm', 'test']) => ({
  name,
  repoId: '0192f3a0-0000-7000-8000-0000000000b1',
  cwd: '.',
  cmd,
  kind: 'unit' as const,
  timeoutMin: 30,
  destructive: false,
  confirmed: true,
});
const keys = {
  server: unitSuiteKey(s('server')),
  web: unitSuiteKey(s('web')),
  runner: unitSuiteKey(s('runner')),
};

describe('coveredSuites: what a landing covered', () => {
  it('a passed suite is covered as passed; a failure only in base or known failures as not passed', () => {
    expect(
      coveredSuites(
        [
          { name: 'Server', outcome: 'passed' },
          { name: 'web', outcome: 'failed' },
        ],
        keys,
        [],
      ),
    ).toEqual([
      { name: 'Server', key: keys.server, passed: true },
      { name: 'web', key: keys.web, passed: false },
    ]);
  });

  it('never covers a flaky suite, one that could not run or timed out, or one without a key', () => {
    expect(
      coveredSuites(
        [
          { name: 'server', outcome: 'failed' },
          { name: 'web', outcome: 'could_not_run' },
          { name: 'runner', outcome: 'timed_out' },
          { name: 'other', outcome: 'passed' },
        ],
        keys,
        [{ suite: 'Server', failing: [] }],
      ),
    ).toEqual([]);
  });

  it('a job recorded before the keys covers nothing', () => {
    expect(coveredSuites([{ name: 'server', outcome: 'passed' }], null, [])).toEqual([]);
  });

  it('the job keys list only the suites run whole', () => {
    expect(wholeSuiteKeys([{ suite: s('Server') }, { suite: s('web'), files: ['a.test.ts'] }])).toEqual({
      server: unitSuiteKey(s('Server')),
    });
  });

  it('an edited command is another suite', () => {
    expect(unitSuiteKey(s('server', ['pnpm', 'test:all']))).not.toBe(keys.server);
    expect(unitSuiteKey(s(' Server '))).toBe(keys.server);
  });
});
