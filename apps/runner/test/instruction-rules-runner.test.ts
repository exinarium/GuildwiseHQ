import { CARD_ATTACHMENTS_RULE, renderCardAttachments, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BROWSER_RULE, browserNote } from '../src/browser/note.ts';
import { DEVOPS_RECHECK_ONLY_RULE, devopsRecheckNote } from '../src/devops/requests.ts';
import { SCRATCH_CLONE_RULE, scratchCloneNote } from '../src/git/scratch-clone.ts';
import { noTestServicesNote, testServicesNote, testServicesRule } from '../src/sandbox/test-services.ts';
import { SUITE_JOB_RULE, suiteJobInstructions } from '../src/shifts/suite-results.ts';
import { ENVIRONMENT_RULES, environmentNote } from '../src/testing/environment-note.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { grantedAuthority } from './test-authority.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

// APP-12 R4 / AC4: the runner notes that moved to the first message keep their rule sentences in the instruction block;
// only the values go to `# This shift`.

cleanupTmp();

const job = {
  jobId: '019e3f6a-7b1c-7a2d-8c3e-00000000j0b1',
  status: 'done',
  verdict: 'passed',
  commit: 'abcdef1234567890',
  counts: { total: 2, passed: 2, failed: 0, skipped: 0, flaky: 0 },
  batches: [],
  notRun: [],
  resultsSha256: null,
} as const;

describe('a tester shift: the rule sentences stay in the instruction file', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  it('browser, local test services and attachment rules are in the block and not in the first message', async () => {
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'pass',
          note: 'ok',
          data: { summary: 'ok', commands: [], outputExcerpt: '' },
        },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), envChecker: async () => null });
    await h.runShift({ stage: 'test', mode: 'create' });
    const block = adapter.instructions[0] ?? '';
    const prompt = adapter.inputs[0]?.prompt ?? '';
    // the per-shift facts are in the first message
    expect(prompt).toContain('## Browser');
    expect(prompt).toContain('## Local test services');
    // every rule sentence is in the block, none of them in the first message
    for (const rule of [
      'Do not run `playwright install`',
      'playwright install',
      'Any other local port is closed in this shift',
      '(and to no other local port)',
      'Do not run the suite again',
      'do not run the suite again',
      'never commit them',
    ]) {
      expect(prompt, rule).not.toContain(rule);
    }
    for (const rule of [
      BROWSER_RULE,
      testServicesRule(true),
      CARD_ATTACHMENTS_RULE,
      'Any other local port is closed in this shift',
    ])
      expect(block, rule).toContain(rule);
  }, 60_000);

  it('a builder card shift also gets the attachment rule in its block (the same for every card shift)', async () => {
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'handoff', note: 'n', data: {} },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    await h.runShift({ stage: 'build' });
    expect(adapter.instructions[0] ?? '').toContain(CARD_ATTACHMENTS_RULE);
    expect(adapter.instructions[0] ?? '').not.toContain(SUITE_JOB_RULE);
    expect(adapter.instructions[0] ?? '').not.toContain(BROWSER_RULE);
  }, 60_000);
});

describe('the values-only notes leave the rule out and the rule text carries it', () => {
  it('environment (local and deployed target)', () => {
    const local = environmentNote({ mode: 'local', flakyRetry: 1, suites: [] } as never, null, {
      rules: false,
    });
    expect(local).not.toContain('nothing else on this machine is reachable');
    expect(local).not.toContain('Never print, save or commit');
    const target = {
      name: 'staging',
      url: 'https://staging.example.test',
      hosts: ['api.staging.example.test'],
      destructiveOk: false,
      secretNames: ['PW'],
    };
    const remote = environmentNote({ mode: 'remote', flakyRetry: 1, suites: [], target } as never, null, {
      rules: false,
    });
    expect(remote).toContain('api.staging.example.test');
    expect(remote).toContain('Test accounts: PW');
    expect(remote).toContain('This target does not allow tests that write or delete data.');
    for (const rule of [
      'nothing else',
      'Never print, save or commit',
      'never print, save or commit',
      'destructive',
    ]) {
      expect(remote, rule).not.toContain(rule);
    }
    for (const rule of [
      'nothing else on this machine is reachable',
      'and the package registries, nothing else',
      'never print, save or commit them',
      'suites marked destructive are not run here',
      'Never print, save or commit passwords, tokens or keys',
    ])
      expect(ENVIRONMENT_RULES, rule).toContain(rule);
    // the default (both together) is unchanged for the other callers
    expect(environmentNote({ mode: 'remote', flakyRetry: 1, suites: [], target } as never)).toContain(
      'Never print, save or commit them.',
    );
  });

  it('DevOps check-only session', () => {
    const note = devopsRecheckNote({ attempt: 2 }, 'only', { rules: false });
    expect(note).toContain('this is attempt 2');
    expect(note).toContain('aom devops-still-needed');
    expect(note).not.toContain('Read and look only');
    expect(note).not.toContain('are not used here');
    const rule = oneLine(DEVOPS_RECHECK_ONLY_RULE);
    expect(rule).toContain(
      'read and look only (do not install, start, stop or change anything, and write only in your scratch folder)',
    );
    expect(rule).toContain(
      '`aom devops-outside`, `aom devops-done` and `aom devops-approval` are not used in it.',
    );
    // the default text is the one the combined tests read
    expect(devopsRecheckNote({ attempt: 2 }, 'only')).toContain(
      '(it keeps waiting for the yes).\n`aom devops-outside`, `aom devops-done` and `aom devops-approval` are not used here.',
    );
  });

  it('local test services', () => {
    const d = [{ name: 'pg', host: '127.0.0.1', port: 5433, state: 'allowed' as const }];
    const note = testServicesNote(d as never, { autoBridged: true, rules: false });
    expect(note).toContain('- pg: 127.0.0.1:5433');
    expect(note).not.toContain('no other local port');
    expect(note).not.toContain('Any other local port is closed');
    expect(noTestServicesNote({ rules: false })).not.toContain('Any other local port is closed');
    expect(testServicesRule(false)).toContain('(and to no other local port)');
    expect(testServicesRule(false)).not.toContain('Any other local port is closed');
    expect(testServicesRule(true)).toContain('Any other local port is closed');
  });

  it('browser', () => {
    for (const shell of [
      { available: true as const, browsersPath: '/tc/pw' },
      { available: false as const, reason: 'no cache' },
    ]) {
      const note = browserNote({ tool: { available: false, reason: 'off' }, shell, rules: false });
      expect(note).not.toContain('playwright install');
    }
    expect(BROWSER_RULE).toContain('Do not run `playwright install`');
  });

  it('scratch clone', () => {
    const note = scratchCloneNote('/s/clone', 'main', { rules: false });
    expect(note).toContain('/s/clone');
    expect(note).not.toContain('not in a main clone or');
    expect(note).not.toContain('is refused on some runners');
    expect(SCRATCH_CLONE_RULE).toContain('not in a main clone or a card worktree');
    expect(SCRATCH_CLONE_RULE).toContain('a compound `cd` plus `git` is');
  });

  it('card attachments and suite job', () => {
    const list = renderCardAttachments('/t/att', [{ name: 'a.png', size: 10, path: '/t/att/a.png' }], {
      rules: false,
    });
    expect(list).toContain('/t/att/a.png');
    expect(list).not.toContain('never commit');
    expect(CARD_ATTACHMENTS_RULE).toContain('never commit them');
    for (const dir of ['/r', null]) {
      const note = suiteJobInstructions(job as never, dir, { rules: false });
      expect(note).not.toMatch(/do not run the suite/i);
    }
    expect(suiteJobInstructions(job as never, null)).toContain('do not run the suite.');
    expect(SUITE_JOB_RULE).toContain('do not run the suite again');
  });

  it('the rules that every shift of the role gets are worded for their case (true with or without the note)', () => {
    expect(ENVIRONMENT_RULES).toContain('When this shift has an environment');
    expect(SUITE_JOB_RULE.startsWith('When the end-to-end suite of this card already ran')).toBe(true);
    expect(SCRATCH_CLONE_RULE).toContain('When this request resolves a conflict in a scratch clone');
  });

  it('the check-only rule scopes every sentence to a check-only session (a normal request reads the same block)', () => {
    const rule = oneLine(DEVOPS_RECHECK_ONLY_RULE);
    expect(rule).toContain(
      'A session whose "# This shift" (in the first message) has the note "Only check: is this request still needed?" is a check-only session.',
    );
    // the unscoped sentences of the note's own text are not in the rule
    expect(rule).not.toContain('This session does not do the request');
    expect(rule).not.toContain('are not used here');
    // every sentence after the heading names the check-only case
    for (const sentence of sentences(rule.replace(/^# [^\n]*?session /, '')))
      expect(sentence, sentence).toMatch(/check-only session/);
    // the heading of the note the rule names is the one the note really has
    expect(devopsRecheckNote({}, 'only', { rules: false })).toMatch(
      /^# Only check: is this request still needed\?\n/,
    );
  });
});

describe('a DevOps request in the box: the check-only and conflict-work rules are in every box block (AC1)', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  it('a plain request (no re-check, no conflict) gets both rules; no check-only or clone note in the first message', async () => {
    class BoxScripted extends ScriptedAdapter {
      boxMissing(): string | null {
        return null;
      }
    }
    const ORG = '0190a000-0000-7000-8000-000000000001';
    const agentId = uuidv7();
    const adapter = new BoxScripted(async (_i, ctl) => {
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_done',
          note: 'done',
          data: { summary: 'done', commands: [] },
        },
      });
    });
    h = await startHarness(
      {},
      {
        adapters: new Map([['mock', adapter]]),
        authority: grantedAuthority({ devops: { agents: { [ORG]: agentId } } }),
      },
    );
    const base = makeDevopsStart({ summary: 'look at the logs', agentId }) as { shiftId: string };
    const msg = { ...base, orgId: ORG };
    h.server.send('shift.start', msg);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(adapter.inputs[0]?.devopsBox).toBe(true);
    const block = adapter.instructions[0] ?? '';
    const prompt = adapter.inputs[0]?.prompt ?? '';
    expect(block).toContain('You work inside the safety box');
    expect(block).toContain(DEVOPS_RECHECK_ONLY_RULE);
    expect(block).toContain(SCRATCH_CLONE_RULE);
    expect(prompt).not.toContain('Only check: is this request still needed?');
    expect(prompt).not.toContain('Read and look only');
    expect(prompt).not.toContain('not in a main clone or a card worktree');
    // a normal request is still told to report with `aom devops-done`, and nothing in its block tells it otherwise:
    // the only sentence that says devops-done is not used is scoped to a check-only session
    expect(block).toContain('Report with `aom devops-done`');
    expect(block).not.toContain('This session does not do the request');
    expect(block).not.toContain('`aom devops-approval` are not used here');
    const notUsed = doneNotUsedSentences(block);
    expect(notUsed.length).toBeGreaterThan(0);
    for (const sentence of notUsed) expect(sentence, sentence).toMatch(/^A check-only session /);
  }, 90_000);
});

describe('a tester shift without an environment or a suite job still gets their rules (AC1)', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  it('the environment and suite-job rules are in the block, no environment or suite note in the first message', async () => {
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'pass',
          note: 'ok',
          data: { summary: 'ok', commands: [], outputExcerpt: '' },
        },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), envChecker: async () => null });
    await h.runShift({ stage: 'test', mode: 'create' });
    const block = adapter.instructions[0] ?? '';
    const prompt = adapter.inputs[0]?.prompt ?? '';
    expect(block).toContain(ENVIRONMENT_RULES);
    expect(block).toContain(SUITE_JOB_RULE);
    expect(prompt).not.toContain('## Environment\n');
    expect(prompt).not.toContain('## The suite has already run');
  }, 60_000);
});

/** Joins the wrapped lines of a rule text into one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The sentences of a one-line text (split after a full stop). */
function sentences(text: string): string[] {
  return text
    .split(/(?<=\.)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The sentences of an instruction block that say `aom devops-done` is not used (in the same clause: "Report with
 * `aom devops-done` ... as usual; `aom devops-approval` is not used here." does not count).
 */
function doneNotUsedSentences(block: string): string[] {
  return sentences(oneLine(block)).filter((s) => /`aom devops-done`[^.;]*\bnot used\b/.test(s));
}
