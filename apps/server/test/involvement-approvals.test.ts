import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementKind, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { uniqueEmail } from './helpers/app.ts';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { twoStoredOptions } from './helpers/questions.ts';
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
  over: { kind?: string; data?: Record<string, unknown>; addressee?: string } = {},
): Promise<{ id: string; status: string; triage: string }> => {
  const id = randomUUID();
  const addressee =
    over.addressee ??
    ((await q('SELECT owner_user_id FROM organizations WHERE id=$1', [org]))[0]!.owner_user_id as string);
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
          ...twoStoredOptions(),
          blocking: true,
          pinned: true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          addresseeUserId: addressee,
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

  it("refuses a request on another person's computer at every level", async () => {
    const other = await w.t.userSession(uniqueEmail('inv-other'));
    for (const level of ['check_ins', 'hands_off'] as const) {
      await set(involvementPreset(level));
      const item = await raise('devops', {
        kind: 'approval',
        data: { devopsRequestId: randomUUID(), destructive: false },
        addressee: other.id,
      });
      expect(item.triage, level).toBe('none');
      const res = await act(r, shiftId, 'approve-devops', {
        item: item.id,
        decision: 'approve',
        note: 'fine',
      });
      expect(JSON.stringify(res), level).toMatch(/another person's computer/);
      expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [item.id]))[0]!.status).toBe('open');
    }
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

describe('approve-devops happy path', () => {
  it('Ada approves a plain request on Hands-off: the request moves on and the decision is recorded', async () => {
    const inv = involvementPreset('hands_off');
    inv.kinds.devops_outside = 'ada';
    inv.handSet = ['devops_outside' as InvolvementKind];
    await set(inv);
    const created = await ok<any>(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary: 'install docker', origin: 'app', context: {} },
      }),
      201,
    );
    const reqId = created.request.id as string;
    const item = await raise('devops', { kind: 'approval', data: { devopsRequestId: reqId } });
    expect(item.triage).toBe('pending');
    await q(
      `UPDATE devops_requests SET status='needs_approval',
         approval = jsonb_build_object('deskItemId', $2::text, 'action', 'install docker', 'reason', 'tests',
                                       'commands', '[]'::jsonb, 'resolution', null)
       WHERE id=$1`,
      [reqId, item.id],
    );
    const res = await act(r, shiftId, 'approve-devops', { item: item.id, decision: 'approve', note: 'fine' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.result.status, JSON.stringify(res)).not.toBe('refused');
    expect((await q(`SELECT status FROM devops_requests WHERE id=$1`, [reqId]))[0]!.status).toBe('queued');
    expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [item.id]))[0]!.status).not.toBe('open');
    const rec = await q(
      `SELECT matter, basis, level, what, why FROM involvement_decisions WHERE org_id=$1 AND matter='devops_outside'`,
      [org],
    );
    expect(rec.length).toBeGreaterThan(0);
    expect(rec[0]).toMatchObject({ basis: 'switch', level: 'hands_off' });
    expect(String(rec[0]!.what).length).toBeGreaterThan(0);
  });
});

describe('InvolvementDecisionTaken: what, why, basis and change', () => {
  it('a level decision (approval step) writes the event and the row with what, why and the change', async () => {
    await set(involvementPreset('hands_off'));
    const id = await cardAtApproval('inv-owner');
    await act(r, shiftId, 'approve-step', { card: id, decision: 'approve', note: 'fine' });
    const ev = (await q(
      `SELECT payload FROM events WHERE type='InvolvementDecisionTaken' AND payload->>'cardId'=$1`,
      [id],
    )) as any[];
    expect(ev.length).toBe(1);
    expect(ev[0].payload).toMatchObject({
      section: 'decided',
      basis: 'level',
      level: 'hands_off',
      change: { kind: 'card_diff', cardId: id },
    });
    expect(ev[0].payload.what.length).toBeGreaterThan(0);
    expect(ev[0].payload.why.length).toBeGreaterThan(0);
    const row1 = (await q(`SELECT * FROM involvement_decisions WHERE card_id=$1`, [id]))[0] as any;
    expect(row1).toMatchObject({ section: 'decided', basis: 'level', level: 'hands_off' });
  });

  it('a Hands-on decision leaves no record (nothing was decided for the owner)', async () => {
    await set(involvementPreset('hands_on'));
    const before = (await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1`, [org])).length;
    const id = await cardAtApproval('inv-owner');
    await act(r, shiftId, 'approve-step', { card: id, decision: 'approve', note: 'fine' });
    expect((await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1`, [org])).length).toBe(before);
    await ok<any>(
      w.t.req('POST', `/api/cards/${id}/cancel`, { cookie: w.owner.cookie, body: { reason: 'tidy' } }),
    );
  });
});

describe('the merge gate by level and switch', () => {
  const HIGH = { level: 'high', analysis: 'touches the login', qaFocus: [] };
  const gate = async (kind: { high?: boolean; large?: boolean }) => {
    const { mergeGate } = await import('../src/commands/finalize.ts');
    await q(
      'UPDATE projects SET owner_approval_high_risk=true, merge_large_without_approval=false WHERE id=$1',
      [w.projectId],
    );
    return mergeGate(
      w.t.app.ctx.pool,
      {
        org_id: org,
        project_id: w.projectId,
        workflow_version_id: null,
        risk_tier: kind.large ? 'large' : 'small',
        review_risk: kind.high ? HIGH : null,
      },
      'merge',
    );
  };

  it('a large merge: the owner at Hands-on, waived_involvement at Check-ins and Hands-off', async () => {
    await set(involvementPreset('hands_on'));
    expect(await gate({ large: true })).toBe('approval');
    await set(involvementPreset('check_ins'));
    expect(await gate({ large: true })).toBe('waived_involvement');
    await set(involvementPreset('hands_off'));
    expect(await gate({ large: true })).toBe('waived_involvement');
  });

  it('a high-risk merge follows the sensitive_code switch', async () => {
    for (const level of ['check_ins', 'hands_off'] as const) {
      const inv = involvementPreset(level);
      inv.kinds.sensitive_code = 'owner';
      inv.handSet = ['sensitive_code' as InvolvementKind];
      await set(inv);
      expect(await gate({ high: true }), `${level} owner`).toBe('approval');
      inv.kinds.sensitive_code = 'ada';
      await set(inv);
      expect(await gate({ high: true }), `${level} ada`).toBe('waived_involvement');
    }
  });

  it('a large and high-risk merge at Hands-on keeps the large-merge approval when only sensitive_code is Ada', async () => {
    const inv = involvementPreset('hands_on');
    inv.kinds.sensitive_code = 'ada';
    inv.handSet = ['sensitive_code' as InvolvementKind];
    await set(inv);
    expect(await gate({ large: true, high: true })).toBe('approval');
    // large only and high-risk only behave as before
    expect(await gate({ large: true })).toBe('approval');
    expect(await gate({ high: true })).toBe('waived_involvement');
    // sensitive_code at the owner: still the owner's approval
    inv.kinds.sensitive_code = 'owner';
    await set(inv);
    expect(await gate({ large: true, high: true })).toBe('approval');
    expect(await gate({ high: true })).toBe('approval');
  });

  it('a large and high-risk merge below Hands-on is waived when sensitive_code is Ada, and asks when it is the owner', async () => {
    for (const level of ['check_ins', 'hands_off'] as const) {
      const inv = involvementPreset(level);
      inv.kinds.sensitive_code = 'ada';
      inv.handSet = ['sensitive_code' as InvolvementKind];
      await set(inv);
      expect(await gate({ large: true, high: true }), `${level} ada`).toBe('waived_involvement');
      inv.kinds.sensitive_code = 'owner';
      await set(inv);
      expect(await gate({ large: true, high: true }), `${level} owner`).toBe('approval');
    }
  });

  it('a card without a large or high-risk merge needs no gate at any level', async () => {
    await set(involvementPreset('hands_off'));
    expect(await gate({})).toBe('none');
  });

  it('stays with the owner while the CEO is paused', async () => {
    await set(involvementPreset('hands_off'));
    expect(await gate({ large: true })).toBe('waived_involvement');
    await ok<any>(w.t.req('POST', '/api/ceo/pause', { cookie: w.owner.cookie, body: {} }));
    expect(await gate({ large: true })).toBe('approval');
    expect(await gate({ high: true })).toBe('approval');
    await ok<any>(w.t.req('POST', '/api/ceo/resume', { cookie: w.owner.cookie, body: {} }));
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

describe('a held item that waits for an answer is not closed by triage', () => {
  const status = async (id: string) =>
    (await q(`SELECT status, triage FROM desk_items WHERE id=$1`, [id]))[0] as {
      status: string;
      triage: string;
    };
  const plain = async (subkind: string, kind: string, blocking: boolean) => {
    const id = randomUUID();
    const owner = (await q('SELECT owner_user_id FROM organizations WHERE id=$1', [org]))[0]!
      .owner_user_id as string;
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.desk(id),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId: id,
            kind: kind as 'alert',
            subkind,
            title: `Item ${subkind}`,
            body: '',
            options: [],
            blocking,
            pinned: false,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
            addresseeUserId: owner,
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(org),
      },
    ]);
    return { id, ...(await status(id)) };
  };
  const question = async (subkind: string, blocking: boolean) => {
    const id = randomUUID();
    const owner = (await q('SELECT owner_user_id FROM organizations WHERE id=$1', [org]))[0]!
      .owner_user_id as string;
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.desk(id),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId: id,
            projectId: w.projectId,
            askedBy: { kind: 'system' },
            doing: 'A card is waiting for approval.',
            question: 'Approve the card',
            options: [],
            blocking,
            routedTo: 'manager',
            dedupLedgerIds: [],
            affectedCardIds: [],
            pinned: false,
            subkind,
            addresseeUserId: owner,
            ...(subkind === 'approval_step' ? { data: { stageId: 'approval' } } : {}),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: { orgId: org, projectId: w.projectId, audience: 'project' },
      },
    ]);
    return { id, ...(await status(id)) };
  };

  for (const level of ['check_ins', 'hands_off'] as const) {
    it(`${level}: a held blocking stop-loss question is not dismissed or merged`, async () => {
      await set(involvementPreset(level));
      const item = await question('stop_loss', true);
      const other = await plain('ci_blocked', 'alert', false);
      expect(item.triage).toBe('pending');
      const dismissed = await act(r, shiftId, 'triage', { item: item.id, do: 'dismiss' });
      expect(JSON.stringify(dismissed)).toMatch(/answer it/);
      const merged = await act(r, shiftId, 'triage', { item: item.id, do: 'merge', into: other.id });
      expect(JSON.stringify(merged)).toMatch(/answer it/);
      expect(await status(item.id)).toMatchObject({ status: 'open', triage: 'pending' });
    });

    it(`${level}: a held DevOps approval is not dismissed; approve-devops decides it`, async () => {
      await set(involvementPreset(level));
      const item = await raise('devops', {
        kind: 'approval',
        data: { devopsRequestId: randomUUID(), destructive: false },
      });
      expect(item.triage).toBe('pending');
      const res = await act(r, shiftId, 'triage', { item: item.id, do: 'dismiss' });
      expect(JSON.stringify(res)).toMatch(/approve-devops/);
      expect(await status(item.id)).toMatchObject({ status: 'open', triage: 'pending' });
    });

    it(`${level}: a held approval step is neither dismissed nor answered; approve-step decides it`, async () => {
      await set(involvementPreset(level));
      const item = await question('approval_step', false);
      expect(item.triage).toBe('pending');
      const dismissed = await act(r, shiftId, 'triage', { item: item.id, do: 'dismiss' });
      expect(JSON.stringify(dismissed)).toMatch(/approve-step/);
      const answered = await act(r, shiftId, 'answer', { item: item.id, text: 'approved' });
      expect(JSON.stringify(answered)).toMatch(/approve-step/);
      expect(await status(item.id)).toMatchObject({ status: 'open', triage: 'pending' });
    });
  }

  it('a held alert that blocks a card is acknowledged with resolve-notice, which releases it', async () => {
    await set(involvementPreset('hands_off'));
    const item = await plain('ci_blocked', 'alert', true);
    expect(item.triage).toBe('pending');
    const dismissed = await act(r, shiftId, 'triage', { item: item.id, do: 'dismiss' });
    expect(JSON.stringify(dismissed)).toMatch(/resolve-notice/);
    expect((await status(item.id)).status).toBe('open');
    const res = await act(r, shiftId, 'resolve-notice', { item: item.id, note: 'fixed on main' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await status(item.id)).status).toBe('answered');
  });

  it('a held alert that blocks nothing is still dismissed by triage', async () => {
    await set(involvementPreset('hands_off'));
    const item = await plain('flaky_suite', 'alert', false);
    expect(item.triage).toBe('pending');
    const res = await act(r, shiftId, 'triage', { item: item.id, do: 'dismiss', note: 'known flake' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await status(item.id)).status).toBe('dismissed');
  });
});
