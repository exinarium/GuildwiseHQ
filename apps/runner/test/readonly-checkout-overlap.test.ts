import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShiftBrief } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, sh, waitUntil } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

// GWP-725: the server starts the design shift of a card as soon as its planning shift has reported, a few seconds before
// the planning shift has ended on the runner. Both are read-only; the planning shift's end must not take the design
// shift's checkout.

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const REPORT = 'docs/investigations/TOY-1-add-greeting.md';
const investigation = (): NonNullable<ShiftBrief['investigation']> => ({
  reportPath: REPORT,
  location: 'repo',
  folder: 'docs/investigations',
  investigationOnly: false,
  mergeMainFirst: false,
  readOnly: true,
  unlandedDependencies: [{ ref: 'TOY-0', title: 'Base', status: 'queued' }],
});
const handoff = {
  report: {
    kind: 'outcome',
    outcomeId: 'handoff',
    note: 'done',
    data: {
      reportPath: 'report.md',
      summary: 'Build it.',
      location: 'repo',
      noAssumptions: 'self-contained',
    },
  },
};

const checkoutOf = (dirs: readonly string[] | undefined): string | undefined =>
  (dirs ?? []).find((d) => existsSync(join(d, '.git')));

describe('two read-only shifts of one card that overlap', () => {
  it('the end of the first shift leaves the second shift its checkout, and both are gone afterwards', async () => {
    let releaseFirst!: () => void;
    const firstMayEnd = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    const seen: Record<string, any> = {};
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      const n = ++calls;
      const checkout = checkoutOf(i.readDirs);
      seen[`checkout${n}`] = checkout;
      writeFileSync(join(i.sandbox.tmp, 'report.md'), '# design\n');
      seen[`busy${n}`] = h?.runner.supervisor.worktreePaths();
      if (n === 1) {
        seen.r1 = await ctl.post('/v1/report', handoff);
        await firstMayEnd;
        return;
      }
      // the second shift: let the first one end while this one still works in its checkout
      releaseFirst();
      await waitUntil(() => seen.firstSettled === true, 60_000, 'first shift settled');
      seen.existsAfter = !!checkout && existsSync(checkout);
      seen.readme =
        checkout && existsSync(join(checkout, 'README.md'))
          ? readFileSync(join(checkout, 'README.md'), 'utf8')
          : null;
      try {
        seen.status = checkout ? sh(checkout, 'git', ['status', '--porcelain']) : null;
      } catch (err) {
        seen.status = err instanceof Error ? `error: ${err.message}` : 'error';
      }
      seen.r2 = await ctl.post('/v1/report', handoff);
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    const first = makeShiftStart({
      stage: 'investigate',
      mode: 'readonly',
      briefExtra: { investigation: investigation() },
      remoteNormalized: h.repo.remoteNormalized,
    });
    const second = makeShiftStart({
      stage: 'investigate',
      mode: 'readonly',
      briefExtra: { investigation: investigation() },
      remoteNormalized: h.repo.remoteNormalized,
    });
    const firstId = first.shiftId as string;
    const secondId = second.shiftId as string;
    h.server.send('shift.start', first);
    await waitUntil(() => seen.r1 !== undefined, 60_000, 'first shift reported');
    h.server.send('shift.start', second);
    const settledFirst = h.runner.supervisor.whenSettled(firstId);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === firstId, 60_000);
    await settledFirst;
    seen.firstSettled = true;
    await h.server.waitFor('shift.ended', (m) => m.shiftId === secondId, 60_000);
    await h.runner.supervisor.whenSettled(secondId);

    expect(seen.checkout1).toBeTruthy();
    expect(seen.checkout2).toBeTruthy();
    expect(seen.checkout1).not.toBe(seen.checkout2);
    // each running shift's checkout is on the busy list the sweep and the leftover clean-up leave alone
    expect(seen.busy1).toContain(seen.checkout1);
    expect(seen.busy2).toEqual(expect.arrayContaining([seen.checkout1, seen.checkout2]));
    // after the first shift has ended, the second shift's checkout still exists and can be read
    expect(seen.existsAfter).toBe(true);
    expect(seen.readme).toBe('# toy\n');
    expect(seen.status).toBe('');
    expect(seen.r2.status).toBe(200);

    // both have ended: no read-only checkout folder and no worktree entry is left
    const root = join(h.dataDir, 'worktrees');
    const left: string[] = [];
    if (existsSync(root))
      for (const proj of readdirSync(root))
        for (const e of readdirSync(join(root, proj))) if (e.includes('-design')) left.push(join(proj, e));
    expect(left).toEqual([]);
    expect(existsSync(seen.checkout1)).toBe(false);
    expect(existsSync(seen.checkout2)).toBe(false);
    expect(sh(h.repo.clone, 'git', ['worktree', 'list', '--porcelain'])).not.toContain('-design');
  });
});
