import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementKind, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releaseInvolvementHoldsWithoutCeo } from '../src/ceo/signals.ts';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let org: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  org = w.owner.id;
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

const raise = async (
  subkind: string,
  over: { kind?: string; blocking?: boolean; pinned?: boolean; data?: Record<string, unknown> } = {},
) => {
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
          blocking: over.blocking ?? true,
          pinned: over.pinned ?? true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          ...(over.data ? { data: over.data } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(org),
    },
  ]);
  return (await q(`SELECT status, triage, held_for FROM desk_items WHERE id=$1`, [id]))[0] as {
    status: string;
    triage: string;
    held_for: string | null;
  };
};

describe('involvement routing of Desk items', () => {
  it('Hands-on: nothing is held, the owner sees every item', async () => {
    await keepOnline(w);
    const r = await raise('ci_blocked');
    expect(r).toMatchObject({ status: 'open', triage: 'none', held_for: null });
  });

  it('Hands-off: section 3 items are held for Ada, also when blocking and pinned', async () => {
    await set(involvementPreset('hands_off'));
    const r = await raise('ci_blocked');
    expect(r).toMatchObject({ status: 'open', triage: 'pending', held_for: 'ci_blocked' });
  });

  it('Check-ins: section 3 items are held too', async () => {
    await set(involvementPreset('check_ins'));
    expect((await raise('submodule_pin')).triage).toBe('pending');
  });

  it('report-only notices are closed at once with a handled record', async () => {
    await set(involvementPreset('hands_off'));
    const r = await raise('branch_cleanup', { blocking: false, pinned: false });
    expect(r.status).toBe('dismissed');
    const rows = await q(
      `SELECT section, basis, level FROM involvement_decisions WHERE org_id=$1 AND matter='section3:branch_cleanup'`,
      [org],
    );
    expect(rows[0]).toMatchObject({ section: 'handled', level: 'hands_off' });
  });

  it('the kept and never-Ada sub-kinds still reach the owner at Hands-off', async () => {
    await set(involvementPreset('hands_off'));
    for (const sub of ['not_pushed', 'leftover_containers', 'repo_empty', 'vault_conflict', 'ship_release']) {
      const r = await raise(sub);
      expect(r.triage, sub).toBe('none');
    }
  });

  it('a DevOps approval: held when non-destructive, the owner for a destructive one or a safety switch', async () => {
    await set(involvementPreset('hands_off'));
    expect((await raise('devops', { kind: 'approval', data: { destructive: false } })).triage).toBe(
      'pending',
    );
    expect((await raise('devops', { kind: 'approval', data: { destructive: true } })).triage).toBe('none');
    expect((await raise('devops', { kind: 'approval', data: { devopsSwitch: 'allowDocker' } })).triage).toBe(
      'none',
    );
  });

  it('a kind switched back to the owner sends only that kind to the Desk', async () => {
    const inv = involvementPreset('hands_off');
    inv.kinds.environment_problem = 'owner';
    inv.handSet = ['environment_problem' as InvolvementKind];
    await set(inv);
    expect((await raise('environment_problem')).triage).toBe('none');
    expect((await raise('ci_blocked')).triage).toBe('pending');
    expect((await raise('stop_loss')).triage).toBe('pending');
  });

  it('a hold is released to the owner at once when the CEO is paused', async () => {
    await set(involvementPreset('hands_off'));
    const held = await raise('flaky_suite');
    expect(held.triage).toBe('pending');
    await ok<any>(w.t.req('POST', '/api/ceo/pause', { cookie: w.owner.cookie, body: {} }));
    const n = await releaseInvolvementHoldsWithoutCeo(w.t.app.ctx, w.t.clock.now());
    expect(n).toBeGreaterThan(0);
    const after = await q(
      `SELECT triage FROM desk_items WHERE held_for='flaky_suite' ORDER BY created_at DESC`,
    );
    expect(after[0]?.triage).toBe('released');
  });
});
