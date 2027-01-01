import { afterEach, describe, expect, it } from 'vitest';
import { SUITE_JOB_RULE } from '../src/shifts/suite-results.ts';
import { ENVIRONMENT_RULES } from '../src/testing/environment-note.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

// APP-12 AC1/AC2 through the runner: two card shifts of one role (different card, agent, time limit and worktree)
// get byte-identical instruction files from the shift supervisor; every per-shift value is in the first message.

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const handoff = async (ctl: Ctl) =>
  ctl.post('/v1/report', { report: { kind: 'outcome', outcomeId: 'handoff', note: 'n', data: {} } });

describe('the runner writes one instruction block for every agent of a role', () => {
  it('two builder shifts on two cards: the written instructions are equal, the per-shift values are in the first message', async () => {
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      await handoff(ctl);
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    await h.runShift({
      stage: 'build',
      ref: 'TOY-1',
      title: 'Add login page',
      agentId: '019e3f6a-7b1c-7a2d-8c3e-0000000000a1',
      agentName: 'Barbara',
      maxShiftMinutes: 60,
    });
    await h.runShift({
      stage: 'build',
      ref: 'TOY-2',
      title: 'Fix the menu',
      agentId: '019e3f6a-7b1c-7a2d-8c3e-0000000000a2',
      agentName: 'Margaret',
      maxShiftMinutes: 45,
    });
    expect(adapter.instructions).toHaveLength(2);
    const [a, b] = adapter.instructions as [string, string];
    expect(a).toBe(b);
    const [pa, pb] = adapter.inputs.map((i) => i.prompt) as [string, string];
    for (const [prompt, own] of [
      [pa, ['Barbara', 'TOY-1', '60 minutes', 'Base commit']],
      [pb, ['Margaret', 'TOY-2', '45 minutes', 'Base commit']],
    ] as const) {
      expect(prompt.startsWith('# This shift')).toBe(true);
      for (const v of own) {
        expect(prompt, v).toContain(v);
        expect(a, v).not.toContain(v);
      }
    }
    // the worktree path (readable folders) differs per shift and is only in the first message
    expect(pa).toContain('TOY-1');
    expect(pb).toContain('TOY-2');
  });

  it('two tester shifts, one with an environment and a suite job and one with neither: the written instructions are equal', async () => {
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
    h = await startHarness(
      {},
      {
        adapters: new Map([['mock', adapter]]),
        envChecker: async () => null,
        probeTarget: async () => null,
      },
    );
    const environment = {
      mode: 'remote' as const,
      flakyRetry: 1,
      suites: [],
      target: {
        id: '019e3f6a-7b1c-7a2d-8c3e-0000000000f1',
        name: 'staging',
        url: 'https://staging.example.test/app',
        hosts: ['api.staging.example.test'],
        destructiveOk: false,
        secretNames: ['TEST_USER_PASSWORD'],
      },
    };
    const suiteJob = {
      jobId: '019e3f6a-7b1c-7a2d-8c3e-0000000000b1',
      status: 'done',
      verdict: 'passed' as const,
      commit: 'abcdef1234567890',
      counts: { passed: 2, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 2 },
      batches: [],
      notRun: [],
      resultsSha256: null,
    };
    await h.runShift({
      stage: 'test',
      mode: 'create',
      ref: 'TOY-1',
      agentId: '019e3f6a-7b1c-7a2d-8c3e-0000000000a1',
      agentName: 'Grace',
      briefExtra: { environment, suiteJob },
    });
    await h.runShift({
      stage: 'test',
      mode: 'create',
      ref: 'TOY-2',
      agentId: '019e3f6a-7b1c-7a2d-8c3e-0000000000a2',
      agentName: 'Edsger',
    });
    expect(adapter.instructions).toHaveLength(2);
    const [a, b] = adapter.instructions as [string, string];
    expect(a).toBe(b);
    // the rules are in the block of both shifts, worded for their case
    expect(a).toContain(ENVIRONMENT_RULES);
    expect(a).toContain(SUITE_JOB_RULE);
    const [pa, pb] = adapter.inputs.map((i) => i.prompt) as [string, string];
    // the values are only in the first message of the shift that has them
    for (const v of [
      'deployed target "staging"',
      'api.staging.example.test',
      '## The suite has already run',
    ]) {
      expect(pa, v).toContain(v);
      expect(pb, v).not.toContain(v);
      expect(a, v).not.toContain(v);
    }
    // no rule sentence moved into the first message
    for (const rule of [
      'never print, save or commit them',
      'do not run the suite again',
      'Do not run the suite again',
    ])
      expect(pa, rule).not.toContain(rule);
  }, 120_000);
});
