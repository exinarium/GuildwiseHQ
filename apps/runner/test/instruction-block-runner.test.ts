import { afterEach, describe, expect, it } from 'vitest';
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
});
