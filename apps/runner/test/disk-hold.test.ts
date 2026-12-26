import { afterEach, describe, expect, it } from 'vitest';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOLD = 'disk_low: /data has 3.5 GB free, under the stop limit of 5 GB.';

async function start(
  script: ConstructorParameters<typeof ScriptedAdapter>[0],
  supervisorOverrides: Record<string, unknown>,
) {
  const adapter = new ScriptedAdapter(script);
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), supervisorOverrides });
  return adapter;
}

function send() {
  const msg = makeShiftStart({
    agentId: AGENT,
    stage: 'build',
    remoteNormalized: (h as Harness).repo.remoteNormalized,
  });
  (h as Harness).server.send('shift.start', msg);
  return msg.shiftId as string;
}

describe('low-disk stop limit before a shift', () => {
  it('holds a new shift with busy and the disk_low reason, and starts nothing', async () => {
    const adapter = await start(async () => {}, {
      diskHold: async () => HOLD,
      diskHoldReason: () => 'busy',
    });
    const shiftId = send();
    const rej = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === shiftId, 15_000);
    expect(rej.reason).toBe('busy');
    expect(rej.detail).toBe(HOLD);
    expect(rej.atLimit).toBe('disk');
    expect(adapter.inputs).toHaveLength(0);
  });

  it('uses worktree_failed for a server without the disk guard (its back-off applies)', async () => {
    await start(async () => {}, { diskHold: async () => HOLD, diskHoldReason: () => 'worktree_failed' });
    const shiftId = send();
    const rej = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === shiftId, 15_000);
    expect(rej.reason).toBe('worktree_failed');
  });

  it('a guard that throws never refuses a shift', async () => {
    const adapter = await start(async () => {}, {
      diskHold: async () => {
        throw new Error('statfs failed');
      },
    });
    const { ended } = await h!.runShift({ stage: 'build' });
    expect(ended).toBeDefined();
    expect(adapter.inputs).toHaveLength(1);
  });

  it('a running shift goes on when the hold starts, and new shifts start again once it lifts', async () => {
    let hold: string | null = null;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = await start(
      async () => {
        await gate;
      },
      { diskHold: async () => hold, diskHoldReason: () => 'busy' },
    );
    const first = send();
    await h!.server.waitFor('shift.started', (m) => m.shiftId === first, 15_000);
    hold = HOLD;
    const second = send();
    const rej = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === second, 15_000);
    expect(rej.detail).toBe(HOLD);
    await sleep(50);
    expect(h!.server.of('shift.ended').filter((m) => m.shiftId === first)).toHaveLength(0);
    release();
    await h!.server.waitFor('shift.ended', (m) => m.shiftId === first, 15_000);
    hold = null;
    const third = send();
    await h!.server.waitFor('shift.started', (m) => m.shiftId === third, 15_000);
    expect(adapter.inputs.length).toBeGreaterThanOrEqual(2);
  });
});
