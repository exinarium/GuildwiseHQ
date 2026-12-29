import { TOOL_ANSWER_FEATURE, TOOL_POLICY_FEATURE } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { HeldRecord } from '../src/policy/held.ts';
import type { InstalledStore } from '../src/toolbox/installed.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, waitUntil } from './helpers.ts';

cleanupTmp();

/**
 * A tool request held for the computer's own answer: the yes or no given on the computer (or with the passkey, or a
 * refusal relayed from the web) is kept on the request record and sent to the server as `tool.answered`.
 */

const P = '0192f3a0-0000-7000-8000-000000000001';
const O = '0192f3a0-0000-7000-8000-0000000000aa';
const R1 = '0192f3a0-0000-7000-8000-0000000000a1';
const R2 = '0192f3a0-0000-7000-8000-0000000000a2';

let hs: Harness[] = [];
afterEach(async () => {
  for (const h of hs) await h.stop().catch(() => undefined);
  hs = [];
});

const NEW_SERVER = [TOOL_POLICY_FEATURE, TOOL_ANSWER_FEATURE];

async function start(features: string[] | undefined, opts: { dataDir?: string; autoAck?: boolean } = {}) {
  const h = await startHarness(
    { ...(features ? { features } : {}), ...(opts.autoAck === false ? { autoAck: false } : {}) },
    opts.dataDir ? { dataDir: opts.dataDir } : {},
  );
  hs.push(h);
  return h;
}

type Internals = {
  toolStore(): InstalledStore;
  runApproved(r: HeldRecord): Promise<void>;
  refuseHeld(r: HeldRecord, reason: string, opts?: { denied?: boolean }): void;
  toolAnswer(command: 'tool.install' | 'tool.decline', requestId: string): { ok: boolean };
  approvals: { withdraw(match: (r: HeldRecord) => boolean, why: string): void };
};
const inner = (h: Harness) => h.runner as unknown as Internals;

function waiting(h: Harness, requestId: string): void {
  inner(h).toolStore().addRequest({
    requestId,
    id: 'go',
    version: '1.25.0',
    platform: 'linux-x64',
    projectId: P,
    orgId: O,
    onList: false,
    state: 'waiting',
    raisedAt: '2026-12-29T10:00:00.000Z',
  });
}

const held = (requestId: string, decidedBy?: HeldRecord['decidedBy']): HeldRecord =>
  ({
    id: 'h1',
    kind: 'tool.approve',
    state: decidedBy ? 'approved' : 'held',
    replay: { type: 'tool.approve', body: { requestId } },
    ...(decidedBy ? { decidedBy } : {}),
    createdAt: new Date().toISOString(),
  }) as unknown as HeldRecord;

const answers = (h: Harness) =>
  h.server.of('tool.answered').map((m) => ({ requestId: m.requestId, decision: m.decision, how: m.how }));

describe('the answer to a tool request given on this computer', () => {
  it('a local yes is sent as approved, a passkey yes as approved by passkey', async () => {
    const h = await start(NEW_SERVER);
    waiting(h, R1);
    waiting(h, R2);
    await inner(h).runApproved(held(R1, 'local'));
    await inner(h).runApproved(held(R2, 'passkey'));
    await waitUntil(() => answers(h).length === 2, 5_000, 'two answers');
    expect(answers(h)).toEqual([
      { requestId: R1, decision: 'approved', how: 'local' },
      { requestId: R2, decision: 'approved', how: 'passkey' },
    ]);
    expect(inner(h).toolStore().request(R1)?.state).toBe('approved');
    expect(inner(h).toolStore().request(R1)?.answer?.queued).toBe(true);
    expect(inner(h).toolStore().pendingAnswers()).toEqual([]);
  });

  it('a local no and a refusal relayed from the web are sent as refused', async () => {
    const h = await start(NEW_SERVER);
    waiting(h, R1);
    waiting(h, R2);
    inner(h).refuseHeld(held(R1), 'denied on this computer', { denied: true });
    inner(h).refuseHeld(held(R2, 'web'), 'denied from the web', { denied: true });
    await waitUntil(() => answers(h).length === 2, 5_000, 'two answers');
    expect(answers(h)).toEqual([
      { requestId: R1, decision: 'refused', how: 'local' },
      { requestId: R2, decision: 'refused', how: 'web' },
    ]);
    expect(inner(h).toolStore().request(R1)?.state).toBe('declined');
  });

  it('a hold that expired, or a request no longer waiting, sends nothing', async () => {
    const h = await start(NEW_SERVER);
    waiting(h, R1);
    inner(h).refuseHeld(held(R1), 'not answered in 24 hours');
    expect(inner(h).toolStore().request(R1)?.state).toBe('declined');
    // already declined: a later yes changes nothing and sends nothing
    await inner(h).runApproved(held(R1, 'local'));
    inner(h).refuseHeld(held(R1), 'no', { denied: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(answers(h)).toEqual([]);
    expect(inner(h).toolStore().pendingAnswers()).toEqual([]);
  });

  it('an older server gets nothing; the answer waits on the record and is sent after a restart on a newer server', async () => {
    const old = await start(undefined);
    waiting(old, R1);
    await inner(old).runApproved(held(R1, 'local'));
    await new Promise((r) => setTimeout(r, 200));
    expect(old.server.received.some((m) => m.type === 'tool.answered')).toBe(false);
    expect(
      inner(old)
        .toolStore()
        .pendingAnswers()
        .map((a) => a.requestId),
    ).toEqual([R1]);
    await old.stop();
    hs = [];

    const again = await start(NEW_SERVER, { dataDir: old.dataDir });
    await waitUntil(() => answers(again).length === 1, 5_000, 'the kept answer');
    expect(answers(again)).toEqual([{ requestId: R1, decision: 'approved', how: 'local' }]);
    expect(inner(again).toolStore().pendingAnswers()).toEqual([]);
  });

  it('an answer the server did not acknowledge is sent again after a reconnect, and not after the ack', async () => {
    const h = await start(NEW_SERVER, { autoAck: false });
    waiting(h, R1);
    await inner(h).runApproved(held(R1, 'local'));
    await waitUntil(() => answers(h).length === 1, 5_000, 'first answer');
    const helloes = h.server.helloCount;
    h.server.drop();
    await waitUntil(() => h.server.helloCount > helloes && h.runner.client.isReady, 15_000, 'reconnect');
    await waitUntil(() => answers(h).length >= 2, 15_000, 'the answer sent again');
    expect(answers(h)[1]).toEqual({ requestId: R1, decision: 'approved', how: 'local' });

    // acknowledged now: the next reconnect sends nothing more
    h.server.autoAck = true;
    const last = h.server.of('tool.answered').at(-1);
    h.server.send('ack', { ackOf: (last as { id: string }).id });
    await new Promise((r) => setTimeout(r, 200));
    const sent = answers(h).length;
    const helloes2 = h.server.helloCount;
    h.server.drop();
    await waitUntil(() => h.server.helloCount > helloes2 && h.runner.client.isReady, 15_000, 'reconnect');
    await new Promise((r) => setTimeout(r, 300));
    expect(answers(h).length).toBe(sent);
  });

  it('an answer on the Desk withdraws the hold on this computer and sends no answer', async () => {
    const h = await start(NEW_SERVER);
    waiting(h, R1);
    const withdrawn: string[] = [];
    const orig = inner(h).approvals.withdraw.bind(inner(h).approvals);
    inner(h).approvals.withdraw = (match, why) => {
      if (match(held(R1))) withdrawn.push(why);
      expect(match(held(R2))).toBe(false);
      orig(match, why);
    };
    expect(inner(h).toolAnswer('tool.decline', R1)).toEqual({ ok: true });
    expect(withdrawn).toEqual(['answered on the Desk']);
    await new Promise((r) => setTimeout(r, 200));
    expect(answers(h)).toEqual([]);
  });
});
