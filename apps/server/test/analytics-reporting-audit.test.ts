import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminScope, SYSTEM_ACTOR, userActor } from '../src/commands/common.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

/** The AnalyticsReportingChanged platform event and its platform audit row. */
const ACTION = 'AnalyticsReportingChanged';
let t: TestApp;
let sa: { id: string; email: string; cookie: string };

const append = (payload: Record<string, unknown>, system = false) =>
  t.app.ctx.store.append([
    {
      streamId: streamId.analyticsReporting(),
      event: { type: ACTION, payload } as any,
      actor: system ? SYSTEM_ACTOR : userActor(sa.id),
      scope: adminScope,
    },
  ]);
const rows = () =>
  q(
    `SELECT summary, actor_kind, actor_user_id, details FROM platform_audit_log WHERE action = $1 ORDER BY seq`,
    [ACTION],
  );

beforeAll(async () => {
  t = await createTestApp();
  sa = await t.superAdminSession();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`DELETE FROM platform_audit_log WHERE action = $1`, [ACTION]);
});

describe('AnalyticsReportingChanged audit row', () => {
  it('writes one row per event with the right text for each change', async () => {
    const cases: [string[], string | null | undefined, string][] = [
      [['clientSecretReplaced'], undefined, 'Google Analytics reporting: client secret replaced'],
      [['clientId'], undefined, 'Google Analytics reporting: client ID changed'],
      [['propertyId'], '123456', 'Google Analytics reporting: property ID changed to 123456'],
      [['propertyId'], null, 'Google Analytics reporting: property ID changed'],
      [['connected'], undefined, 'Google Analytics reporting: connected'],
      [['disconnected'], undefined, 'Google Analytics reporting: disconnected'],
      [
        ['clientId', 'clientSecretReplaced', 'connected'],
        undefined,
        'Google Analytics reporting: client ID changed, client secret replaced, connected',
      ],
    ];
    for (const [change, propertyId, _] of cases) {
      await append({ change, ...(propertyId !== undefined ? { propertyId } : {}), by: sa.id });
    }
    const r = await rows();
    expect(r.map((x: any) => x.summary)).toEqual(cases.map((c) => c[2]));
    expect(r[0]).toMatchObject({
      actor_kind: 'user',
      actor_user_id: sa.id,
      details: { change: ['clientSecretReplaced'] },
    });
    expect(r[2]?.details).toEqual({ change: ['propertyId'], propertyId: '123456' });
  });

  it('shows a null by as a system change', async () => {
    await append({ change: ['reconnectNeeded'], by: null }, true);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      summary: 'Google Analytics reporting: reconnect needed (system change)',
      actor_kind: 'system',
      actor_user_id: null,
    });
  });

  it('appears in the platform audit list with the actor name', async () => {
    await append({ change: ['connected'], by: sa.id });
    const list = await ok<any>(t.req('GET', `/api/platform/audit?action=${ACTION}`, { cookie: sa.cookie }));
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0].summary).toBe('Google Analytics reporting: connected');
    expect(list.rows[0].actorName).toBeTruthy();
  });

  it('keeps the rows through a projection rebuild', async () => {
    await append({ change: ['disconnected'], by: sa.id });
    const before = await rows();
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store, t.clock.now());
    const after = await rows();
    expect(after.slice(-before.length)).toEqual(before);
  });

  it('rejects an empty change', async () => {
    await expect(append({ change: [], by: sa.id })).rejects.toThrow();
    expect(await rows()).toEqual([]);
  });
});
