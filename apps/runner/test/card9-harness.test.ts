import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/log.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, sh } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * card 9 (T9 harness): a person's commit on another local branch (`scratch`, in the owner's checkout) while a real
 * builder shift runs no longer stops the shift: the handoff is accepted, with a WARN in the log and on the card's activity.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const outcome = (outcomeId: string, note = 'n') => ({
  report: { kind: 'outcome', outcomeId, note, data: {} },
});

describe('card 9: a hand commit on another local branch during a shift', () => {
  it('the handoff is accepted (200), no guard violation, the shift reports, and the WARN is visible', async () => {
    const warn: string[] = [];
    const log: Logger = { info() {}, warn: (m: string) => void warn.push(m), error() {} };
    const seen: Record<string, { status: number; json: any }> = {};
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      // a person, in the owner's checkout, makes a branch and commits on it while the builder works
      const clone = h!.repo.clone;
      sh(clone, 'git', ['checkout', '-q', '-b', 'scratch']);
      writeFileSync(join(clone, 'HAND.md'), 'hand\n');
      sh(clone, 'git', ['add', '-A']);
      sh(clone, 'git', ['commit', '-qm', 'hand commit on scratch']);
      sh(clone, 'git', ['checkout', '-q', 'main']);
      writeFileSync(join(i.cwd, 'card.txt'), 'card\n');
      sh(i.cwd, 'git', ['add', '-A']);
      sh(i.cwd, 'git', ['commit', '-qm', 'card work']);
      seen.handoff = (await ctl.post('/v1/report', outcome('handoff', 'built'))) as {
        status: number;
        json: any;
      };
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), log });
    const { shiftId, ended } = await h.runShift({ stage: 'build' });
    expect(seen.handoff?.status).toBe(200);
    expect(ended.outcome).toBe('reported');
    expect(ended.guardViolations ?? []).toEqual([]);
    const line = 'scratch gained commits during the shift outside this worktree; not counted';
    expect(warn.some((l) => l.includes(line))).toBe(true);
    const progress = h.server
      .of('shift.progress')
      .filter((m) => m.shiftId === shiftId)
      .flatMap((m) => m.items.map((x) => x.text));
    expect(progress).toContain(`note: ${line}`);
  });
});
