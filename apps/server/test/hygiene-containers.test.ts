import { DESK_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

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

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

async function runHygiene(containers: unknown) {
  const from = r.received.length;
  await ok<any>(owner('POST', `/api/workstations/${w.workstationId}/hygiene/run`), 201);
  await w.t.app.ctx.services.dispatcher.run();
  const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
    3000,
    'devops shift running',
  );
  const { reportId } = r.report(start.shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_done',
    note: 'Repository hygiene done',
    data: {
      summary: 'Repository hygiene done',
      commands: [],
      hygiene: {
        repos: [
          {
            repoId: w.repoId,
            actions: [],
            problem: null,
            branches: ['develop'],
            uncommitted: [],
            pushed: false,
            removedBranches: [],
            cleaned: [],
          },
        ],
        containers,
      },
    },
  });
  await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
  r.ended(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
    5000,
    'shift ended',
  );
}

const finding = (id: string, why: 'unlabelled' | 'request_ended' | 'keep_expired', name = id) => ({
  id,
  name,
  image: `img-${name}`,
  createdAt: new Date(Date.now() - 14 * 86_400_000).toISOString(),
  state: 'running',
  ports: ['127.0.0.1:4710->3000/tcp'],
  labels: {},
  why,
  detail: 'because',
});
const report = (...f: ReturnType<typeof finding>[]) => ({ removed: [], findings: f });
const items = async () =>
  q(`SELECT id, status, title, body FROM desk_items WHERE subkind=$1 ORDER BY created_at`, [
    DESK_SUBKIND.leftoverContainers,
  ]);

describe('GWP-183: hygiene lists leftover containers on one Desk item', () => {
  it('an old unlabelled container makes one item, and the same container does not make another', async () => {
    await runHygiene(report(finding('c1', 'unlabelled', 'old-site')));
    let all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]?.body).toContain('old-site');
    expect(all[0]?.body).toContain('img-old-site');
    expect(all[0]?.body).toContain('14 days');
    expect(all[0]?.body).toContain('4710');
    await runHygiene(report(finding('c1', 'unlabelled', 'old-site')));
    all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe('open');
  });

  it('leftovers of a finished request and an expired keep join the same open item', async () => {
    await runHygiene(
      report(
        finding('c1', 'unlabelled', 'old-site'),
        finding('c2', 'request_ended', 'left-over'),
        finding('c3', 'keep_expired', 'expired-site'),
      ),
    );
    const all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]?.body).toContain('left-over');
    expect(all[0]?.body).toContain('its DevOps request is over');
    expect(all[0]?.body).toContain('expired-site');
    expect(all[0]?.body).toContain('its keep has expired');
    expect(all[0]?.title).toContain('3 leftover containers');
  });

  it('a run that finds nothing resolves the open item; a container the owner saw is not raised again, a new one is', async () => {
    await runHygiene(report());
    let all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]?.status).not.toBe('open');
    await runHygiene(
      report(
        finding('c1', 'unlabelled', 'old-site'),
        finding('c2', 'request_ended', 'left-over'),
        finding('c3', 'keep_expired', 'expired-site'),
      ),
    );
    expect(await items()).toHaveLength(1);
    await runHygiene(report(finding('c9', 'unlabelled', 'new-one')));
    all = await items();
    expect(all).toHaveLength(2);
    expect(all.filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('a runner that skipped the scan changes nothing', async () => {
    const before = await items();
    await runHygiene({ skipped: 'Docker is not available on this computer', removed: [], findings: [] });
    expect(await items()).toHaveLength(before.length);
    expect((await items()).filter((i) => i.status === 'open')).toHaveLength(1);
  });
});
