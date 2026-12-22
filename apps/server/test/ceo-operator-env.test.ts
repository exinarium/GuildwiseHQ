import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appoint, blockingQuestion } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The operator loop (GWP-420) on an environment problem an agent reported: at Check-ins Ada answers "Let DevOps fix it"
 * (one DevOps request, filed as hers), and with the owner's setting at "Ask me" she leaves it on the owner's Desk.
 */
let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' },
    project: {},
  });
  r = await w.connectRunner({ capabilities: ['question-continue:1', 'ceo:1'] });
  await appoint(w, 'Ada Prime');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const setPolicy = async (envProblem: 'ada' | 'owner') => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  const inv = involvementPreset('check_ins');
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: { ...inv, kinds: { ...inv.kinds, environment_problem: envProblem } } },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const pass = async () => {
  w.t.clock.advance(6 * 60_000);
  await w.t.app.ctx.services.signals.run();
};
const logRows = () =>
  q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='environment'`, [w.owner.id]) as Promise<any[]>;
const requests = () => q('SELECT * FROM devops_requests ORDER BY created_at') as Promise<any[]>;
const items = () =>
  q(`SELECT * FROM desk_items WHERE subkind='environment_problem' ORDER BY created_at`) as Promise<any[]>;

async function reported() {
  const { id } = await blockingQuestion(w, {
    title: 'The database cannot start',
    subkind: 'environment_problem',
  });
  await q(
    `UPDATE desk_items SET options=$2::jsonb, subject_key='environment_problem:test-db', data=$3::jsonb WHERE id=$1`,
    [
      id,
      JSON.stringify([
        { id: 'env-fixed', label: 'It is fixed' },
        { id: 'env-devops', label: 'Let DevOps fix it' },
      ]),
      JSON.stringify({ workstationId: w.workstationId }),
    ],
  );
  return id;
}

describe('the operator loop on an environment problem', () => {
  it('with the setting at "Ask me" the item stays the owner’s and Ada does nothing', async () => {
    await reported();
    expect(await items()).toHaveLength(1);
    await setPolicy('owner');
    await pass();
    const [row] = await logRows();
    expect(row?.outcome).toBe('left_for_owner');
    expect((await items())[0]?.status).toBe('open');
    expect(await requests()).toHaveLength(0);
  });

  it('with the setting at Ada, one DevOps request is filed as hers and a second pass adds none', async () => {
    await setPolicy('ada');
    await pass();
    await pass();
    expect((await items())[0]?.status).toBe('answered');
    const reqs = await requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.origin).toBe('ceo');
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'acted' });
    // the report links the request it filed, not the question it answered
    expect(rows[0]).toMatchObject({ subject_kind: 'devops', subject_id: reqs[0]?.id });
    expect(rows[0]?.did).toContain(`request ${String(reqs[0]?.id).slice(0, 8)}`);
  });
});
