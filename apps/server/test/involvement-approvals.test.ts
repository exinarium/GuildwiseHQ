import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementKind, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { designer, roleInput } from './helpers/designer.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { pipeline } from './helpers/pipeline.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Involvement levels (GW2-07) on workflow approval steps and DevOps approvals: Ada decides the owner's step without a
 * passkey only when the level or the switch hands it to her; the owner-reserved items reach the Desk at every level and
 * with every switch set to Ada.
 */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
let d: ReturnType<typeof designer>;
let org: string;
let shiftId: string;

const outcome = (id: string, to: string, kind: 'success' | 'failure' = 'success', over = {}) => ({
  id,
  label: id,
  kind,
  to,
  event: 'StageCompleted',
  ...over,
});
const stages = (approver: Record<string, unknown>) => [
  {
    id: 'intake',
    label: 'Intake',
    column: 'Intake',
    kind: 'manual',
    claimRole: null,
    doneCriteria: 'Intake',
    outcomes: [outcome('ready', 'work', 'success', { event: 'CardSpecified' })],
  },
  {
    id: 'work',
    label: 'Work',
    column: 'Work',
    kind: 'agent',
    claimRole: 'doer',
    doneCriteria: 'It is done.',
    outcomes: [outcome('done', 'approval')],
  },
  {
    id: 'approval',
    label: 'Owner approves',
    column: 'Approval',
    kind: 'human',
    human: { purpose: 'approval', approver },
    claimRole: null,
    doneCriteria: 'A person decides.',
    outcomes: [outcome('approve', 'fin'), outcome('send_back', 'work', 'failure', { rework: true })],
  },
  {
    id: 'fin',
    label: 'fin',
    column: 'fin',
    kind: 'terminal',
    claimRole: null,
    doneCriteria: '',
    outcomes: [],
  },
];
const flow = (key: string, approver: Record<string, unknown>) => ({
  key,
  name: key,
  department: 'support',
  fieldSet: 'custom',
  customFields: [{ key: 'note', label: 'Note', type: 'text', required: false }],
  cardTypes: ['support'],
  initialStage: 'intake',
  stages: stages(approver),
});
const enabled = new Set<string>();
const publish = async (wf: { key: string }) => {
  await d.publish('workflows', wf);
  enabled.add(wf.key);
  await ok(
    w.t.req('PUT', `/api/projects/${w.projectId}/workflows`, {
      cookie: w.owner.cookie,
      body: {
        enabled: [...new Set(['code', ...enabled])].map((workflowKey) => ({
          workflowKey,
          defaultCardTypes: [],
        })),
      },
    }),
  );
};
const tick = async () => {
  for (let i = 0; i < 4; i++) await w.t.app.ctx.services.scheduler.run();
};
const row = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0] as any;
/** A card that has arrived at an approval step of the owner. */
const cardAtApproval = async (key: string) => {
  const card = (
    await ok<any>(
      w.t.req('POST', '/api/cards', {
        cookie: w.owner.cookie,
        body: {
          projectId: w.projectId,
          title: `Ticket ${key}`,
          cardType: 'support',
          fields: {},
          specify: true,
          workflowKey: key,
        },
      }),
      201,
    )
  ).card;
  await p.run('Dan', { kind: 'outcome', outcomeId: 'done', note: 'done', data: {} });
  await tick();
  expect(await row(card.id)).toMatchObject({ stage: 'approval', status: 'waiting' });
  return card.id as string;
};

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

const raise = async (
  subkind: string,
  over: { kind?: string; data?: Record<string, unknown> } = {},
): Promise<{ id: string; status: string; triage: string }> => {
  const id = randomUUID();
  await w.t.app.ctx.store.append([
    {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: (over.kind ?? 'alert') as 'alert',
          subkind,
          title: `Item ${subkind}`,
          body: '',
          options: [],
          blocking: true,
          pinned: true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          ...(over.data ? { data: over.data } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(org),
    },
  ]);
  return (await q(`SELECT id, status, triage FROM desk_items WHERE id=$1`, [id]))[0] as any;
};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  d = designer(w);
  org = w.owner.id;
  await ok(w.t.req('POST', '/api/departments', { cookie: w.owner.cookie, body: { name: 'support' } }), 201);
  await d.publish('roles', roleInput('doer', [['inv-owner', '*']]));
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  p = pipeline(w, r);
  await w.hire('Dan', 'doer', 'junior');
  await publish(flow('inv-owner', { kind: 'org_owner' }));
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

describe('approve-step', () => {
  it('Hands-on: the owner keeps the step, the call is only recommended', async () => {
    const id = await cardAtApproval('inv-owner');
    await appoint(w, 'Ada Prime');
    await wakeNow(w);
    shiftId = (await startCeoShift(w, r, r.received.length)).shiftId;
    await act(r, shiftId, 'approve-step', { card: id, decision: 'approve', note: 'fine' });
    expect(await row(id)).toMatchObject({ stage: 'approval', status: 'waiting' });
    expect((await row(id)).approval).toMatchObject({ state: 'open' });
  });

  it('Hands-off: Ada approves the step without a passkey and the decision is recorded', async () => {
    await set(involvementPreset('hands_off'));
    const id = await cardAtApproval('inv-owner');
    const res = await act(r, shiftId, 'approve-step', { card: id, decision: 'approve', note: 'fine' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await row(id)).stage).toBe('fin');
    const decided = (await q(
      `SELECT payload FROM events WHERE type='ApprovalDecided' AND payload->>'cardId'=$1`,
      [id],
    )) as any[];
    expect(decided[0].payload).toMatchObject({ decision: 'approved', byAgentId: expect.any(String) });
    const rec = await q(`SELECT matter, level, section FROM involvement_decisions WHERE org_id=$1`, [org]);
    expect(rec.some((x: any) => x.level === 'hands_off' && String(x.matter).includes('owner_approval'))).toBe(
      true,
    );
  });

  it('Check-ins: Ada sends a step back for the owner too', async () => {
    await set(involvementPreset('check_ins'));
    const id = await cardAtApproval('inv-owner');
    const res = await act(r, shiftId, 'approve-step', { card: id, decision: 'send_back', note: 'redo' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await row(id)).stage).toBe('work');
    await p.run('Dan', { kind: 'outcome', outcomeId: 'done', note: 'again', data: {} });
  });

  it('refuses a step whose approver is not the organization Owner', async () => {
    await set(involvementPreset('hands_off'));
    const id = await cardAtApproval('inv-owner');
    await q(
      `UPDATE cards SET approval = jsonb_set(approval, '{approverUserId}', to_jsonb($2::text)) WHERE id=$1`,
      [id, randomUUID()],
    );
    const res = await act(r, shiftId, 'approve-step', { card: id, decision: 'approve', note: 'fine' });
    expect(JSON.stringify(res)).toMatch(/not the owner's to hand over/);
    expect((await row(id)).stage).toBe('approval');
  });

  it('refuses a card that is not waiting for an approval', async () => {
    const res = await act(r, shiftId, 'approve-step', {
      card: randomUUID(),
      decision: 'approve',
      note: 'fine',
    });
    expect(JSON.stringify(res)).toMatch(/not found/);
  });
});

describe('approve-devops', () => {
  const devopsItem = (data: Record<string, unknown>) =>
    raise('devops', { kind: 'approval', data: { devopsRequestId: randomUUID(), ...data } });

  it("refuses a computer's own safety switch item at every level", async () => {
    for (const level of ['hands_on', 'check_ins', 'hands_off'] as const) {
      await set(involvementPreset(level));
      const item = await devopsItem({ devopsSwitch: 'allowDocker' });
      const res = await act(r, shiftId, 'approve-devops', {
        item: item.id,
        decision: 'approve',
        note: 'fine',
      });
      expect(JSON.stringify(res), level).toMatch(/safety settings stay the owner's/);
      expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [item.id]))[0]!.status).toBe('open');
    }
  });

  it('a destructive request stays open for the owner on Hands-off', async () => {
    await set(involvementPreset('hands_off'));
    const item = await devopsItem({ destructive: true });
    await act(r, shiftId, 'approve-devops', { item: item.id, decision: 'approve', note: 'fine' });
    const after = (await q(`SELECT status, triage FROM desk_items WHERE id=$1`, [item.id]))[0]!;
    expect(after.status).toBe('open');
    expect(after.triage).toBe('none');
  });

  it('refuses an unknown item', async () => {
    const res = await act(r, shiftId, 'approve-devops', {
      item: randomUUID(),
      decision: 'approve',
      note: 'fine',
    });
    expect(JSON.stringify(res)).toMatch(/not found/);
  });
});

describe('DevOps approvals by level and switch (routing)', () => {
  it('Hands-on reaches the owner; Hands-off and Check-ins hold a plain one for Ada', async () => {
    await set(involvementPreset('hands_on'));
    expect((await raise('devops', { kind: 'approval', data: { destructive: false } })).triage).toBe('none');
    for (const level of ['hands_off', 'check_ins'] as const) {
      const inv = involvementPreset(level);
      inv.kinds.devops_outside = 'ada';
      await set(inv);
      expect((await raise('devops', { kind: 'approval', data: { destructive: false } })).triage, level).toBe(
        'pending',
      );
    }
  });

  it('the devops_outside switch back to the owner sends only DevOps approvals to the Desk', async () => {
    const inv = involvementPreset('hands_off');
    inv.kinds.devops_outside = 'owner';
    inv.handSet = ['devops_outside' as InvolvementKind];
    await set(inv);
    expect((await raise('devops', { kind: 'approval', data: { destructive: false } })).triage).toBe('none');
    expect((await raise('ci_blocked')).triage).toBe('pending');
  });
});

describe('the owner-reserved items reach the owner at every level and switch combination', () => {
  const RESERVED: Array<[string, string, Record<string, unknown> | undefined]> = [
    ['alert', 'ship_release', undefined],
    ['alert', 'release_failed', undefined],
    ['alert', 'budget_paused', undefined],
    ['alert', 'vault_conflict', undefined],
    ['alert', 'repo_create', undefined],
    ['alert', 'working_branch', undefined],
    ['alert', 'manual_qa', undefined],
    ['alert', 'outbound', undefined],
    ['approval', 'definition', undefined],
    ['approval', 'devops', { destructive: true }],
  ];
  for (const level of ['hands_on', 'check_ins', 'hands_off'] as const) {
    for (const switches of ['owner', 'ada'] as const) {
      it(`${level}, every switch at ${switches}`, async () => {
        const inv = involvementPreset(level);
        const hand: InvolvementKind[] = [];
        for (const k of Object.keys(inv.kinds) as InvolvementKind[]) {
          if (k === 'release_production') continue;
          inv.kinds[k] = switches;
          hand.push(k);
        }
        inv.handSet = hand;
        await set(inv);
        for (const [kind, sub, data] of RESERVED) {
          const item = await raise(sub, { kind, ...(data ? { data } : {}) });
          expect(item.triage, `${sub} at ${level}/${switches}`).toBe('none');
          expect(item.status, sub).toBe('open');
        }
      });
    }
  }
});
