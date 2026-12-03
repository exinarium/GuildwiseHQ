import { uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp, waitUntil } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-34: the held re-check session. A request held for a yes longer than 30 minutes is looked at again in the safety
 * box: closed as no longer needed (the shift ends, the held record goes, the command never runs), noted as still needed
 * (stays held), or left held when the session says nothing.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';

class BoxScripted extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
}

type Recheck = (input: ShiftStartInput, ctl: Ctl, call: number) => Promise<unknown>;

async function setup(recheck: Recheck, serverOpts: Record<string, unknown> = {}) {
  const dir = tmp('aom-rc-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  let calls = 0;
  const adapter = new BoxScripted(async (input, ctl) => {
    calls++;
    if (calls === 1) {
      await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'docker', why: 'recreate the container' },
      });
      await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
      return;
    }
    return recheck(input, ctl, calls);
  });
  h = await startHarness(serverOpts, {
    authority: new FileAuthority(store),
    policyDir: dir,
    approvalsPollMs: 50,
    recheckScanMs: 50,
    adapters: new Map([['mock', adapter]]),
  });
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  const base = makeDevopsStart({ summary: 'recreate postgres-test', agentId }) as Record<string, any>;
  const msg = { ...base, orgId: ORG, devops: { ...base.devops } } as Record<string, any>;
  return { dir, store, adapter, harness: h, msg, held: () => new HeldStore(dir) };
}

const age = (held: HeldStore, id: string, minutes: number) =>
  held.update(id, (r) => ({ ...r, createdAt: new Date(Date.now() - minutes * 60_000).toISOString() }));

async function holdIt(env: Awaited<ReturnType<typeof setup>>) {
  env.harness.server.send('shift.start', env.msg);
  const heldMsg = await env.harness.server.waitFor('approvals.held', (m) =>
    m.items.some((i) => i.kind === 'devops.task'),
  );
  return heldMsg.items.find((i) => i.kind === 'devops.task')?.id as string;
}

describe('a held DevOps request is re-checked in the box', () => {
  it('is not re-checked before it has waited 30 minutes', async () => {
    const env = await setup(async () => undefined);
    const id = await holdIt(env);
    age(env.held(), id, 10);
    await new Promise((r) => setTimeout(r, 600));
    expect(env.adapter.inputs).toHaveLength(1);
    expect(
      env
        .held()
        .list()
        .some((r) => r.id === id && r.state === 'held'),
    ).toBe(true);
  }, 60_000);

  it('closes it as not needed: the shift ends, the held record goes, nothing runs', async () => {
    const env = await setup(async (_input, ctl) => {
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_not_needed',
          note: 'already fixed',
          data: { checked: 'the container already has a larger shm-size', commands: [] },
        },
      });
    });
    const id = await holdIt(env);
    const acceptedBefore = env.harness.server.of('shift.accepted').length;
    age(env.held(), id, 40);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === env.msg.shiftId, 60_000);
    const rep = env.harness.server.of('shift.report').find((m) => m.shiftId === env.msg.shiftId);
    expect((rep?.report as { outcomeId?: string } | undefined)?.outcomeId).toBe('devops_not_needed');
    // no lifecycle messages for the re-check itself
    expect(env.harness.server.of('shift.accepted')).toHaveLength(acceptedBefore);
    await waitUntil(
      () =>
        !env
          .held()
          .list()
          .some((r) => r.id === id),
      10_000,
      'the held record is withdrawn',
    );
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.adapter.inputs[1]?.devopsBox).toBe(true);
  }, 90_000);

  it('notes that it is still needed and keeps it held; a second look waits two hours', async () => {
    const env = await setup(async (_input, ctl) => {
      await ctl.post('/v1/rpc', {
        method: 'devops.still_needed',
        params: { checked: 'the container still has the small shm-size' },
      });
      await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
    });
    const id = await holdIt(env);
    age(env.held(), id, 40);
    await waitUntil(
      () =>
        env
          .held()
          .list()
          .find((r) => r.id === id)
          ?.detail.includes('still needed') === true,
      30_000,
      'the held item is annotated',
    );
    const rec = env
      .held()
      .list()
      .find((r) => r.id === id);
    expect(rec?.state).toBe('held');
    expect(rec?.detail).toContain('the container still has the small shm-size');
    await new Promise((r) => setTimeout(r, 800));
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.harness.server.of('shift.ended').some((m) => m.shiftId === env.msg.shiftId)).toBe(false);
  }, 90_000);

  it('leaves it held when the session reports nothing', async () => {
    const env = await setup(async () => undefined);
    const id = await holdIt(env);
    age(env.held(), id, 40);
    await waitUntil(() => env.adapter.inputs.length === 2, 30_000, 'the re-check starts');
    await new Promise((r) => setTimeout(r, 800));
    expect(
      env
        .held()
        .list()
        .find((r) => r.id === id)?.state,
    ).toBe('held');
    expect(env.harness.server.of('shift.ended').some((m) => m.shiftId === env.msg.shiftId)).toBe(false);
  }, 90_000);

  it('refuses finishing, approving or leaving the box from a re-check', async () => {
    const seen: Record<string, any> = {};
    const env = await setup(async (_input, ctl) => {
      seen.done = await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_done',
          note: 'done',
          data: { summary: 'done', commands: [] },
        },
      });
      seen.outside = await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'docker', why: 'again' },
      });
    });
    const id = await holdIt(env);
    age(env.held(), id, 40);
    await waitUntil(() => seen.outside !== undefined, 30_000, 'the re-check ran');
    expect(JSON.stringify(seen.done)).toMatch(/only re-checks/);
    expect(JSON.stringify(seen.outside)).toMatch(/only re-checks/);
    expect(
      env
        .held()
        .list()
        .find((r) => r.id === id)?.state,
    ).toBe('held');
  }, 90_000);

  it('a yes during a re-check is deferred: the record stays approved and runs after the re-check ends', async () => {
    const env = await setup(async (_input, ctl, call) => {
      if (call === 2) {
        await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
        return;
      }
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_done',
          note: 'done',
          data: { summary: 'done', commands: [] },
        },
      });
    });
    const id = await holdIt(env);
    age(env.held(), id, 40);
    await waitUntil(() => env.adapter.inputs.length === 2, 30_000, 'the re-check starts');
    env.held().decide(id, 'approved', 'passkey');
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === env.msg.shiftId, 60_000);
    // the yes ran the request after the re-check stopped: a third session, outside the box
    expect(env.adapter.inputs).toHaveLength(3);
    expect(env.adapter.inputs[2]?.devopsBox).toBeUndefined();
  }, 90_000);

  it('with no free slot it does not start, sends nothing for the held shift and keeps the record', async () => {
    const env = await setup(
      async (_input, ctl, call) => {
        if (call === 2) {
          // the card shift that fills the only slot
          await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
          return;
        }
        await ctl.post('/v1/report', {
          report: {
            kind: 'outcome',
            outcomeId: 'devops_done',
            note: 'done',
            data: { summary: 'done', commands: [] },
          },
        });
      },
      { maxConcurrentShifts: 1 },
    );
    const id = await holdIt(env);
    const card = makeShiftStart({ remoteNormalized: env.harness.repo.remoteNormalized }) as Record<
      string,
      any
    >;
    env.harness.server.send('shift.start', card);
    await waitUntil(() => env.adapter.inputs.length === 2, 30_000, 'the card shift runs');
    age(env.held(), id, 40);
    await new Promise((r) => setTimeout(r, 800));
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === env.msg.shiftId)).toBe(false);
    expect(
      env
        .held()
        .list()
        .find((r) => r.id === id)?.state,
    ).toBe('held');
    // a yes now runs it as usual once the slot is free
    env.harness.server.send('shift.stop', { shiftId: card.shiftId, reason: 'manager' });
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === card.shiftId, 30_000);
    env.held().decide(id, 'approved', 'passkey');
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === env.msg.shiftId, 60_000);
  }, 120_000);
});
