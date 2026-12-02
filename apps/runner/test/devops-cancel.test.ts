import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Approvals } from '../src/policy/approvals.ts';
import { gateCommand } from '../src/policy/gate.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import { PolicyStore } from '../src/policy/store.ts';

const CLI = 'guildwise-runner';
const REQ = '0190a000-0000-7000-8000-0000000000a1';
const OTHER = '0190a000-0000-7000-8000-0000000000a2';
const SHIFT = '0190a000-0000-7000-8000-000000000003';

function env(denied: Array<{ id: string; why: string; opts?: { denied?: boolean } }> = []) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-cancel-'));
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  const held = new HeldStore(dir);
  const lines: string[] = [];
  const sent: Array<{ items: Array<Record<string, unknown>> }> = [];
  const approvals = new Approvals({
    policy: store,
    held,
    passkeys: new PasskeyStore(dir),
    pairing: '/data/pairing-1',
    serverOrigin: 'https://hq.example',
    send: (_t, p) => sent.push(p as never),
    execute: async () => undefined,
    refuse: (r, why, opts) => denied.push({ id: r.id, why, ...(opts ? { opts } : {}) }),
    log: { info: (l: string) => lines.push(l), warn: vi.fn(), error: vi.fn() },
    cli: CLI,
  });
  return { approvals, held, lines, sent };
}

const holdRequest = (a: Approvals, requestId: string, shiftId = SHIFT) =>
  a.hold({
    decision: {
      action: 'hold',
      kind: 'devops.task',
      summary: 'Install chromium',
      detail: 'Install chromium',
      commandHash: 'c'.repeat(64),
    },
    replay: { type: 'shift.start', body: { shiftId, kind: 'devops', devops: { requestId } } },
    requestKey: `devops:${requestId}`,
  });

describe('cancelling a held DevOps request', () => {
  it('withdrawRequest drops only the held item of that request and says who cancelled', () => {
    const t = env();
    holdRequest(t.approvals, REQ);
    const other = holdRequest(t.approvals, OTHER, '0190a000-0000-7000-8000-000000000004');
    expect(t.approvals.withdrawRequest(REQ, 'cancelled by Pieter')).toBe(1);
    expect(t.lines.some((l) => l.includes('withdrawn: cancelled by Pieter'))).toBe(true);
    const ids = (t.sent.at(-1)?.items ?? []).map((i) => i.id);
    expect(ids).toEqual([other.id]);
    // idempotent: a second cancel drops nothing
    expect(t.approvals.withdrawRequest(REQ, 'cancelled by Pieter')).toBe(0);
  });

  it('publishes the request id of a held DevOps shift', () => {
    const t = env();
    holdRequest(t.approvals, REQ);
    expect(t.sent.at(-1)?.items[0]?.requestId).toBe(REQ);
  });

  it('the hold line and the "still waits" line say how to cancel (web button, then the terminal)', () => {
    const t = env();
    const r = holdRequest(t.approvals, REQ);
    const hold = t.lines.find((l) => l.startsWith('held devops.task'));
    expect(hold).toContain('Not needed any more? Press Cancel on the request in Guildwise');
    expect(hold).toContain(`guildwise-runner deny ${r.id}`);
    holdRequest(t.approvals, REQ, '0190a000-0000-7000-8000-000000000005');
    const again = t.lines.find((l) => l.includes('still waits for your yes'));
    expect(again).toContain('Press Cancel');
    expect(again).toContain(`deny ${r.id}`);
  });

  it('a deny is reported as a deny (so the server cancels); an expiry is not', async () => {
    const refused: Array<{ id: string; why: string; opts?: { denied?: boolean } }> = [];
    const t = env(refused);
    const r = holdRequest(t.approvals, REQ);
    t.held.decide(r.id, 'denied', 'local');
    await t.approvals.tick();
    expect(refused).toEqual([{ id: r.id, why: 'denied on the workstation', opts: { denied: true } }]);
  });
});

describe('devops.cancel command', () => {
  it('runs without a local yes (it only removes work)', () => {
    const d = gateCommand(
      { ...new PolicyStore(mkdtempSync(join(tmpdir(), 'p-'))).get(), setupDone: true },
      'devops.cancel',
      {
        requestId: REQ,
        attempt: 1,
        by: 'Pieter',
      },
    );
    expect(d.action).toBe('run');
  });
});
