import { describe, expect, it } from 'vitest';
import {
  CI_PASSES_AGAIN,
  type CiFailureFacts,
  type CiFailureJob,
  type CiFailureRepo,
  CreateCiFixCardRequestSchema,
  canRunCiManually,
  ciExcerpt,
  ciFailureComment,
  ciFixCardDraft,
  ciPassesAgainNote,
} from '../src/index.ts';

const WEB: CiFailureRepo = {
  repoId: 'r-web',
  repoName: 'acme/web',
  commit: '3f2a1c9'.padEnd(40, '0'),
  shortSha: '3f2a1c9',
  resultLink: '/p/ACME/environments#ci-acme-web',
  error: null,
  jobs: [
    { name: 'lint', status: 'passed', durationMs: 4000, summary: 'passed', failedStep: null, logTail: [] },
    {
      name: 'test',
      status: 'failed',
      durationMs: 61_000,
      summary: '2 tests failed',
      failedStep: { index: 3, name: 'Run tests' },
      logTail: ['FAIL src/a.test.ts', 'expected 1 to be 2'],
    },
  ],
};
const TEST_JOB = WEB.jobs[1] as CiFailureJob;
const CORE: CiFailureRepo = {
  repoId: 'r-core',
  repoName: 'acme/core',
  commit: '9b1e0d2'.padEnd(40, '0'),
  shortSha: '9b1e0d2',
  resultLink: '/p/ACME/environments#ci-acme-core',
  error: 'no computer of the project can run CI checks',
  jobs: [],
};
const facts = (repos: CiFailureRepo[]): CiFailureFacts => ({
  projectKey: 'ACME',
  env: 'uat',
  envLabel: 'UAT',
  workingBranch: 'development',
  since: '2026-12-05T10:00:00.000Z',
  repos,
});

describe('ciFixCardDraft', () => {
  it('one repository: title, job, step, duration, link, excerpt and the acceptance criterion', () => {
    const d = ciFixCardDraft(facts([WEB]));
    expect(d.title).toBe('Fix failing CI: acme/web (3f2a1c9)');
    expect(d.fields.context).toContain(
      'CI fails for UAT, so deploys to it are blocked. Failing since 2026-12-05',
    );
    expect(d.fields.context).toContain('### acme/web on 3f2a1c9');
    expect(d.fields.context).toContain('**Job test** (failed) (61 s): 2 tests failed');
    expect(d.fields.context).toContain("Failing step: step 4 'Run tests'");
    expect(d.fields.context).toContain('[Full results](/p/ACME/environments#ci-acme-web)');
    expect(d.fields.context).toContain('```\nFAIL src/a.test.ts\nexpected 1 to be 2\n```');
    expect(d.fields.context).toContain('Passed: lint');
    expect(d.fields.acceptanceCriteria).toEqual([
      'CI passes for acme/web on the working branch',
      'acme/web: job test passes',
    ]);
    expect(d.fields.requirements).toContain('on the working branch (development)');
    expect(d.fields.testPlan).not.toContain('Run tests');
  });

  it('two repositories: both named, in the given (deploy) order; a run that could not run says why', () => {
    const d = ciFixCardDraft(facts([WEB, CORE]));
    expect(d.title).toBe('Fix failing CI: acme/web, acme/core');
    expect(d.fields.context.indexOf('acme/web on')).toBeLessThan(d.fields.context.indexOf('acme/core on'));
    expect(d.fields.context).toContain('CI could not run: no computer of the project can run CI checks');
    expect(d.fields.acceptanceCriteria[0]).toBe('CI passes for acme/web and acme/core on the working branch');
  });

  it('only: one repository of several', () => {
    const d = ciFixCardDraft(facts([WEB, CORE]), 'r-core');
    expect(d.title).toBe('Fix failing CI: acme/core (9b1e0d2)');
    expect(d.fields.context).not.toContain('acme/web');
  });

  it('more than three repositories are shortened in the title', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ ...CORE, repoId: n, repoName: `acme/${n}` }));
    expect(ciFixCardDraft(facts(many)).title).toBe('Fix failing CI: acme/a, acme/b, acme/c and 2 more');
  });

  it('caps the context at 20 000 characters and names the jobs left out', () => {
    const jobs = Array.from({ length: 30 }, (_, i) => ({
      name: `job${i}`,
      status: 'failed',
      durationMs: null,
      summary: 'failed',
      failedStep: null,
      logTail: Array.from({ length: 40 }, () => 'x'.repeat(99)),
    }));
    const d = ciFixCardDraft(facts([{ ...WEB, jobs }]));
    expect(d.fields.context.length).toBeLessThanOrEqual(20_000);
    expect(d.fields.context).toMatch(/\d+ more failing jobs: see the \[full results\]/);
  });

  it('a fence survives backticks in the log', () => {
    const d = ciFixCardDraft(facts([{ ...WEB, jobs: [{ ...TEST_JOB, logTail: ['a ``` b', '````'] }] }]));
    expect(d.fields.context).toContain('`````\na ``` b\n````\n`````');
  });

  it('never copies an unmasked token from a log tail', () => {
    const token = `ghp_${'A'.repeat(36)}`;
    const d = ciFixCardDraft(facts([{ ...WEB, jobs: [{ ...TEST_JOB, logTail: [`token ${token}`] }] }]));
    expect(d.fields.context).not.toContain(token);
  });
});

describe('ciExcerpt', () => {
  it('masks tokens, passwords and URL credentials, strips ANSI and keeps the last 40 lines', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    lines.push(
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
      `ghp_${'B'.repeat(36)}`,
      'password=hunter2hunter2',
      'postgres://user:secretpw@localhost/db',
      '\u001b[31mred\u001b[0m',
    );
    const out = ciExcerpt(lines);
    expect(out.split('\n')).toHaveLength(40);
    expect(out).not.toContain('line 0\n');
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(out).not.toContain('B'.repeat(36));
    expect(out).not.toContain('hunter2hunter2');
    expect(out).not.toContain('secretpw');
    expect(out).toContain('red');
    expect(out).not.toContain('\u001b');
  });

  it('is at most 4000 characters', () => {
    expect(ciExcerpt(Array.from({ length: 40 }, () => 'y'.repeat(500))).length).toBeLessThanOrEqual(4000);
  });
});

describe('ciFailureComment', () => {
  it('starts with who ran it and lists the failures', () => {
    const c = ciFailureComment(facts([WEB]), { by: 'Ada', at: '2026-12-05' });
    expect(c.startsWith('Run CI now by Ada on 2026-12-05: still failing.')).toBe(true);
    expect(c).toContain('### acme/web on 3f2a1c9');
  });

  it('a per-repository card whose repository passes now says so and names the other cards', () => {
    const c = ciFailureComment(facts([CORE]), {
      only: 'r-web',
      repoName: 'acme/web',
      by: 'Ada',
      at: '2026-12-05',
      otherRefs: ['ACME-7'],
    });
    expect(c).toBe(
      'Run CI now by Ada on 2026-12-05: acme/web passes now; the remaining failures are tracked on ACME-7.',
    );
  });
});

describe('ciPassesAgainNote', () => {
  it('is exactly the plain note without a fix card, and names one or several cards', () => {
    expect(ciPassesAgainNote([])).toBe('CI passes again');
    expect(ciPassesAgainNote([])).toBe(CI_PASSES_AGAIN);
    expect(ciPassesAgainNote(['GWP-1'])).toBe('CI passes again. Fix card: GWP-1.');
    expect(ciPassesAgainNote(['GWP-1', 'GWP-2'])).toBe('CI passes again. Fix cards: GWP-1, GWP-2.');
  });
});

describe('canRunCiManually', () => {
  it('project owner or manager, or an org Owner or Admin', () => {
    expect(canRunCiManually('owner', null)).toBe(true);
    expect(canRunCiManually('manager', 'member')).toBe(true);
    expect(canRunCiManually(null, 'owner')).toBe(true);
    expect(canRunCiManually(null, 'admin')).toBe(true);
    expect(canRunCiManually(null, 'member')).toBe(false);
    expect(canRunCiManually(undefined, null)).toBe(false);
  });
});

describe('CreateCiFixCardRequestSchema', () => {
  it('defaults to one card', () => {
    expect(CreateCiFixCardRequestSchema.parse({})).toEqual({ split: 'one' });
    expect(CreateCiFixCardRequestSchema.safeParse({ split: 'many' }).success).toBe(false);
  });
});
