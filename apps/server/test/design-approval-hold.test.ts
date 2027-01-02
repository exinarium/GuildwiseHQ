import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementKind, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { designHoldsKeptForAda, escalateDesignToOwner } from '../src/ceo/design-hold.ts';
import { sweep } from '../src/ceo/signals.ts';
import { SYSTEM_ACTOR } from '../src/commands/common.ts';
import { act, appoint, ceo, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * A design approval held for Ada (GW2-07 switch 1 "Ada decides"): at hands-off no release path puts it on the owner's
 * Desk; at check-ins (switch hand-set to Ada) the deadline and Ada's escalation release it to the owner.
 */
let w: World;
let org: string;
let ownerUserId: string;
let ceoAgentId: string;
let runner: Awaited<ReturnType<World['connectRunner']>>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  runner = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  org = w.owner.id;
  ownerUserId = (await q('SELECT owner_user_id FROM organizations WHERE id=$1', [org]))[0]!
    .owner_user_id as string;
  ceoAgentId = (await q(`SELECT id FROM agents WHERE role_key='ceo' AND status <> 'retired' LIMIT 1`))[0]!
    .id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const set = async (inv: ReturnType<typeof involvementPreset>) => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: { policy: { ...cur, involvement: inv }, confirmDelegation: true, confirmInvolvement: true },
    }),
  );
};

const row = async (id: string) =>
  (await q(`SELECT status, triage, held_for FROM desk_items WHERE id=$1`, [id]))[0] as {
    status: string;
    triage: string;
    held_for: string | null;
  };

/** The design gate's approval step, as `enterHumanStep` asks it of the owner. */
const askDesignGate = async () => {
  const id = randomUUID();
  await w.t.app.ctx.store.append([
    {
      streamId: streamId.desk(id),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: id,
          projectId: w.projectId,
          askedBy: { kind: 'system' },
          doing: 'A design is waiting for approval.',
          question: 'Approve the design',
          options: [],
          blocking: false,
          routedTo: 'manager',
          dedupLedgerIds: [],
          affectedCardIds: [],
          pinned: false,
          subkind: 'approval_step',
          addresseeUserId: ownerUserId,
          data: { stageId: 'design_gate', design: { reportPath: 'docs/investigations/x.md' } },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: { orgId: org, projectId: w.projectId, audience: 'project' },
    },
  ]);
  return id;
};

const expire = (id: string) =>
  q(`UPDATE desk_items SET triage_deadline = $2 WHERE id=$1`, [
    id,
    new Date(w.t.clock.now().getTime() - 60_000),
  ]);

describe('a design approval held for Ada', () => {
  it('Hands-off: it stays with Ada past the hold deadline and never reaches the owner', async () => {
    await keepOnline(w);
    await set(involvementPreset('hands_off'));
    const id = await askDesignGate();
    expect(await row(id)).toMatchObject({ status: 'open', triage: 'pending', held_for: 'approval_step' });
    expect([...(await designHoldsKeptForAda(w.t.app.ctx.pool, [id]))]).toEqual([id]);
    await expire(id);
    await keepOnline(w);
    await sweep(w.t.app.ctx);
    expect(await row(id)).toMatchObject({ triage: 'pending', held_for: 'approval_step' });
  });

  it('Check-ins with the switch hand-set to Ada: the deadline releases it to the owner', async () => {
    await keepOnline(w);
    const inv = involvementPreset('check_ins');
    inv.kinds.design_approval = 'ada';
    inv.handSet = ['design_approval' as InvolvementKind];
    await set(inv);
    const id = await askDesignGate();
    expect(await row(id)).toMatchObject({ triage: 'pending', held_for: 'approval_step' });
    expect((await designHoldsKeptForAda(w.t.app.ctx.pool, [id])).size).toBe(0);
    await expire(id);
    await keepOnline(w);
    await sweep(w.t.app.ctx);
    expect((await row(id)).triage).not.toBe('pending');
  });

  it("Check-ins: Ada's escalation puts it on the owner's Desk with her note", async () => {
    await keepOnline(w);
    const inv = involvementPreset('check_ins');
    inv.kinds.design_approval = 'ada';
    inv.handSet = ['design_approval' as InvolvementKind];
    await set(inv);
    const id = await askDesignGate();
    expect((await row(id)).triage).toBe('pending');
    const n = await escalateDesignToOwner(
      w.t.app.ctx,
      randomUUID(),
      id,
      'two architects disagree',
      ceoAgentId,
    );
    expect(n).toBe(1);
    expect((await row(id)).triage).not.toBe('pending');
  });

  it('Hands-off: a recommendation on the held design approval is refused, so it never reaches the owner', async () => {
    await keepOnline(w);
    await set(involvementPreset('hands_off'));
    const id = await askDesignGate();
    await wakeNow(w);
    const { shiftId } = await startCeoShift(w, runner);
    const resp = await ceo(runner, shiftId, {
      op: 'recommend',
      item: id,
      text: 'approve it',
      reason: 'looks fine',
      confidence: 0.6,
      evidence: [],
    });
    expect(resp.ok, JSON.stringify(resp)).toBe(true);
    expect(resp.result).toMatchObject({ status: 'refused', message: expect.stringContaining('hands-off') });
    expect(await row(id)).toMatchObject({ triage: 'pending', held_for: 'approval_step' });
  });

  it("Hands-off: Ada's triage annotate on the held design approval is refused and it stays pending", async () => {
    await keepOnline(w);
    await set(involvementPreset('hands_off'));
    const id = await askDesignGate();
    await wakeNow(w);
    const { shiftId } = await startCeoShift(w, runner);
    const resp = await act(runner, shiftId, 'triage', { item: id, do: 'annotate', note: 'looks fine' });
    expect(resp.ok, JSON.stringify(resp)).toBe(true);
    expect(resp.result).toMatchObject({ status: 'refused', message: expect.stringContaining('hands-off') });
    expect(await row(id)).toMatchObject({ triage: 'pending', held_for: 'approval_step' });
  });
});
