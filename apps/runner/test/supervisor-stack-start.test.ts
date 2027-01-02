import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShiftBrief } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { recordTip } from '../src/git/pushable-tips.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * Build ahead: a shift of a card built on another card's branch takes that card's commit as its base (the guard and the
 * agent count only the commits after it), and still reads origin's default branch and tips at the start, so the guard
 * keeps protecting them.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const OUTCOMES: ShiftBrief['shift']['outcomes'] = [
  { id: 'done', label: 'Done', kind: 'success', data: 'none' },
];

const activeDir = (h: Harness) => join(h.dataDir, 'active-shifts');
const persisted = (h: Harness): Record<string, unknown> => {
  const f = readdirSync(activeDir(h)).find((n) => n.endsWith('.json'));
  return JSON.parse(readFileSync(join(activeDir(h), f as string), 'utf8')) as Record<string, unknown>;
};

describe('build ahead: the start of a stacked shift', () => {
  it("bases the shift on the base card's commit and still reads origin's default branch and tips", async () => {
    let state: Record<string, unknown> = {};
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      state = persisted(h!);
      await ctl.post('/v1/report', { report: { kind: 'outcome', outcomeId: 'done', note: 'ok', data: {} } });
    });
    const logged: string[] = [];
    const log = {
      info() {},
      warn: (m: string) => void logged.push(m),
      error: (m: string) => void logged.push(m),
    };
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), log });
    // card TOY-1's branch with a reviewed commit the runner recorded
    const aPath = join(tmp(), 'a-wt');
    sh(h.repo.clone, 'git', ['worktree', 'add', '-q', '-b', 'aom/toy-1-base', aPath, 'main']);
    writeFileSync(join(aPath, 'a.ts'), 'a');
    sh(aPath, 'git', ['add', '-A']);
    sh(aPath, 'git', ['commit', '-qm', 'a']);
    const reviewed = sh(aPath, 'git', ['rev-parse', 'HEAD']);
    await recordTip(h.repo.clone, 'refs/heads/aom/toy-1-base', reviewed, 'shift-end');
    const originMain = sh(h.repo.origin, 'git', ['rev-parse', 'refs/heads/main']);
    const { ended } = await h
      .runShift({
        stage: 'build',
        ref: 'TOY-2',
        outcomes: OUTCOMES,
        worktreeExtra: {
          stack: { baseCardRef: 'TOY-1', baseBranch: 'aom/toy-1-base', baseSha: reviewed },
        },
      })
      .catch((err: unknown) => {
        throw new Error(`${String(err)}\n${logged.join('\n')}`);
      });
    expect(ended.outcome).toBe('reported');
    expect(state.baseSha).toBe(reviewed);
    // the base card's commit is not on origin: never a trusted origin base
    expect(state.baseFromOrigin).toBeFalsy();
    expect(state.originHead).toBe('main');
    expect((state.originStartTips as Record<string, string>).main).toBe(originMain);
    // the base card's branch was not moved
    expect(sh(h.repo.clone, 'git', ['rev-parse', 'refs/heads/aom/toy-1-base'])).toBe(reviewed);
  }, 90_000);
});
