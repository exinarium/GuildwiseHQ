import { DESK_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROKEN_CLONE_NOTICE_AFTER_MS } from '../src/commands/workstation-notices.ts';
import { closeAdminPool } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, REPO_SSH, type World } from './helpers/world.ts';

/**
 * A25b: a clone where git fails is reported in `brokenRepos`, stored apart from workstation_repos (never a holder), and
 * raises a Desk item after it stayed broken a while; the item closes when a later report no longer lists it.
 * Needs the test database (127.0.0.1:5433).
 */

const ERROR = 'failed to read .git/commondir: No such file or directory';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const db = () => w.t.app.ctx.pool;
const healthy = { remoteUrl: REPO_SSH, localPath: '/tmp/toy', headBranch: 'main' };
const broken = { remoteUrlNormalized: 'github.com/acme/toy', localPath: '/tmp/toy', error: ERROR };
const report = async (body: Record<string, unknown>) => {
  r.send('repos.report', body);
  await r.barrier();
};
const count = async (sql: string) => Number((await db().query(sql, [w.workstationId])).rows[0].n);
const brokenRows = () => count('SELECT count(*) AS n FROM workstation_broken_repos WHERE workstation_id=$1');
const heldRows = () => count('SELECT count(*) AS n FROM workstation_repos WHERE workstation_id=$1');
const items = async (status: string) =>
  (
    await db().query(
      `SELECT title, body, data FROM desk_items WHERE subkind=$1 AND (status = 'open') = ($2::text = 'open') AND data->>'workstationId'=$3`,
      [DESK_SUBKIND.brokenClone, status, w.workstationId],
    )
  ).rows;

describe('broken clone report', () => {
  it('an old runner payload without the field is accepted and matches repos as before', async () => {
    await report({ repos: [healthy] });
    expect(await heldRows()).toBe(1);
    expect(await brokenRows()).toBe(0);
  });

  it('a broken clone is stored, never a holder, and raises no Desk item at first', async () => {
    await report({ repos: [], brokenRepos: [broken] });
    expect(await heldRows()).toBe(0);
    expect(await brokenRows()).toBe(1);
    expect(await items('open')).toHaveLength(0);
  });

  it('a malformed brokenRepos is dropped, the report still counts', async () => {
    await report({ repos: [healthy], brokenRepos: [{ localPath: 5 }] });
    expect(await heldRows()).toBe(1);
    expect(await brokenRows()).toBe(0);
  });

  it('after the debounce one Desk item names the workstation, path, error and fix; a repeat adds none', async () => {
    await report({ repos: [], brokenRepos: [broken] });
    w.t.clock.advance(BROKEN_CLONE_NOTICE_AFTER_MS + 1000);
    await report({ repos: [], brokenRepos: [broken] });
    const open = await items('open');
    expect(open).toHaveLength(1);
    expect(open[0].title).toContain('is broken');
    expect(open[0].body).toContain('/tmp/toy');
    expect(open[0].body).toContain(ERROR);
    expect(open[0].body).toContain('move the empty ones aside');
    expect(open[0].data.localPath).toBe('/tmp/toy');
    await report({ repos: [], brokenRepos: [broken] });
    expect(await items('open')).toHaveLength(1);
  });

  it('resolves itself once a report no longer lists the clone', async () => {
    await report({ repos: [healthy], brokenRepos: [] });
    expect(await items('open')).toHaveLength(0);
    expect(await items('resolved')).toHaveLength(1);
    expect(await brokenRows()).toBe(0);
    expect(await heldRows()).toBe(1);
  });
});
