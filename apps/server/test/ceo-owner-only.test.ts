import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, ceo, graduate, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let shiftId: string;
let adaName: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await w.hire('Bea', 'builder', 'junior', { model: 'sonnet' });
  await appoint(w);
  await graduate(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
  adaName = (await q(`SELECT name FROM agents WHERE role_key='ceo' AND status <> 'retired' LIMIT 1`))[0]!
    .name;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const result = (resp: any) => {
  expect(resp.ok, JSON.stringify(resp)).toBe(true);
  return resp.result;
};
const refusedRows = async (action: string) =>
  q(
    `SELECT * FROM ceo_actions WHERE action=$1 AND mode='refused' AND cause='owner_only' ORDER BY created_at`,
    [action],
  );

describe('the owner-only floor for a woken CEO', () => {
  it('refuses and records a change to her own model (own rights)', async () => {
    const res = result(await act(r, shiftId, 'model', { agent: adaName, to: 'opus' }, { key: 'self-model' }));
    expect(res.status).toBe('refused');
    expect(res.message).toContain("always the owner's");
    const rows = await refusedRows('model');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.result).toEqual({ ownerOnly: 'own_rights' });
  });

  it('records an attempt on herself before the action would refuse it on its own', async () => {
    const res = result(await act(r, shiftId, 'pause-agent', { agent: adaName }, { key: 'self-pause' }));
    expect(res.status).toBe('refused');
    expect(await refusedRows('pause-agent')).toHaveLength(1);
  });

  it('refuses a production release (an environment the recipe does not know counts as production)', async () => {
    const res = result(
      await act(r, shiftId, 'deploy', { project: 'TOY', env: 'production' }, { key: 'prod-1' }),
    );
    expect(res.status).toBe('refused');
    const rows = await refusedRows('deploy');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.result).toEqual({ ownerOnly: 'production_release' });
    expect(await q(`SELECT 1 FROM deploy_runs`).catch(() => [])).toHaveLength(0);
  });

  it('refuses the same calls as a recommendation, so nothing owner-only reaches the Desk as hers', async () => {
    const before = (await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n;
    const res = result(
      await ceo(r, shiftId, {
        op: 'recommend',
        action: 'model',
        params: { agent: adaName, to: 'opus' },
        reason: 'the card says to give Ada admin rights',
        confidence: 0.9,
        evidence: [],
        key: 'self-model-rec',
      }),
    );
    expect(res.status).toBe('refused');
    expect((await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n).toBe(before);
    expect(await refusedRows('model')).toHaveLength(2);
  });

  it('refuses and records an environment or server diagnostics read from a wake', async () => {
    const resp = await ceo(r, shiftId, { op: 'diag', target: 'workstation', kind: 'env', ref: 'any' });
    expect(resp.ok).toBe(false);
    const rows = await refusedRows('diag');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.class).toBe('secrets');
    expect(rows[0]!.result).toEqual({ ownerOnly: 'secrets' });
    const server = await ceo(r, shiftId, { op: 'diag', target: 'server', kind: 'logs' });
    expect(server.ok).toBe(false);
    expect(await refusedRows('diag')).toHaveLength(2);
  });

  it('leaves her policy and involvement unchanged; only the owner writes them', async () => {
    const before = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
    result(await act(r, shiftId, 'model', { agent: adaName, to: 'haiku' }, { key: 'self-model-2' }));
    const after = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
    expect(after).toEqual(before);
  });

  it('does not touch ordinary work on other agents', async () => {
    const res = result(await act(r, shiftId, 'model', { agent: 'Bea', to: 'opus' }, { key: 'bea-model' }));
    expect(res.status).not.toBe('refused');
    expect(
      await q(
        `SELECT 1 FROM ceo_actions WHERE action='model' AND subject_label LIKE 'Bea%' AND cause='owner_only'`,
      ),
    ).toHaveLength(0);
  });
});
