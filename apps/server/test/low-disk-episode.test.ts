import type { DiskStatusPayload } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncLowDiskNotice } from '../src/commands/workstation-notices.ts';
import type { TestApp } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/** One owner Desk item per low-disk episode: raised once, never duplicated, closed on recovery, raised again later. */
const GB = 1024 ** 3;
let w: World;
let t: TestApp;
let ws: { id: string; userId: string };

beforeAll(async () => {
  w = await createWorld();
  t = w.t;
  await w.hire('Disky', 'builder', 'junior');
  const row = (await q('SELECT user_id FROM workstations WHERE id=$1', [w.workstationId]))[0]!;
  ws = { id: w.workstationId, userId: row.user_id };
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

const status = (level: DiskStatusPayload['level'], freeGb: number | null): DiskStatusPayload => ({
  level,
  hold: level === 'stop',
  path: '/data/.aom-runner',
  freeBytes: freeGb === null ? null : Math.round(freeGb * GB),
  totalBytes: 100 * GB,
  measuredAt: new Date().toISOString(),
  warnBytes: 15 * GB,
  stopBytes: 5 * GB,
  warnClearBytes: 17 * GB,
  resumeBytes: 6 * GB,
  limitSource: 'default',
  breakdown: {
    state: 'partial',
    items: [
      { category: 'agent_folders', bytes: 2 * GB },
      { category: 'card_folders', bytes: 9 * GB },
    ],
    note: 'Docker is not installed',
  },
});

const items = () =>
  q(
    `SELECT id, status, title, body FROM desk_items WHERE subkind='workstation_low_disk' AND addressee_user_id=$1 ORDER BY created_at`,
    [ws.userId],
  );

describe('low disk Desk notice episode', () => {
  it('ignores an unknown level (a failed reading) and an ok report outside an episode', async () => {
    await syncLowDiskNotice(t.app.ctx, ws, status('unknown', null));
    await syncLowDiskNotice(t.app.ctx, ws, status('ok', 40));
    expect(await items()).toHaveLength(0);
  });

  it('raises exactly one item, keeps it on repeated low readings, closes it on ok, and raises a new one on the next drop', async () => {
    await syncLowDiskNotice(t.app.ctx, ws, status('warning', 12.4));
    await syncLowDiskNotice(t.app.ctx, ws, status('warning', 11));
    await syncLowDiskNotice(t.app.ctx, ws, status('stop', 4));
    let all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe('open');
    expect(all[0]!.body).toContain('12.4 GB free');
    expect(all[0]!.body).toContain('What uses the most: card folders 9 GB');
    expect(all[0]!.body).toContain('The breakdown is incomplete. Not measured: Docker is not installed.');

    await syncLowDiskNotice(t.app.ctx, ws, status('ok', 18));
    all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]!.status).not.toBe('open');
    expect(
      (await q('SELECT low_disk_since FROM workstations WHERE id=$1', [ws.id]))[0]!.low_disk_since,
    ).toBeNull();

    t.clock.advance(60_000);
    await syncLowDiskNotice(t.app.ctx, ws, status('warning', 13));
    all = await items();
    expect(all).toHaveLength(2);
    expect(all.filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('owner sets disk limits; invalid pairs are refused with a plain message', async () => {
    const put = (body: unknown) =>
      t.req('PUT', `/api/workstations/${w.workstationId}/disk-limits`, { cookie: w.owner.cookie, body });
    const bad = await put({ warnGb: 10, stopGb: 10 });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/stop limit/i);
    expect((await put({ warnGb: -1, stopGb: null })).status).toBe(400);
    expect((await put({ warnGb: 'x', stopGb: null })).status).toBe(400);
    const good = await put({ warnGb: 20, stopGb: 6 });
    expect(good.status).toBe(200);
    const row = (
      await q('SELECT disk_warn_gb, disk_stop_gb FROM workstations WHERE id=$1', [w.workstationId])
    )[0]!;
    expect(Number(row.disk_warn_gb)).toBe(20);
    expect(Number(row.disk_stop_gb)).toBe(6);
  });
});
