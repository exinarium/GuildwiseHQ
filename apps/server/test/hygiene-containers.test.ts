import { randomUUID } from 'node:crypto';
import { DESK_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runEnvStates } from '../src/commands/hygiene.ts';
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

describe('GWP-277: containers of ended test environments', () => {
  it('a removed container is told on its card, with its freed ports and no secrets', async () => {
    const card = await w.card();
    const ref = card.ref as string;
    await runHygiene({
      removed: [
        {
          id: 'c-pg',
          name: 'gwp9-pg',
          image: 'postgres:16',
          reason: 'hygiene: test environment stopped',
          envId: randomUUID(),
          cardRef: ref,
          ports: ['127.0.0.1:55432->5432/tcp'],
        },
        {
          id: 'c-mail',
          name: 'gwp9-mail',
          image: 'axllent/mailpit',
          reason: 'hygiene: test environment gone',
          cardRef: ref,
        },
        { id: 'c-other', name: 'other', image: 'x', reason: 'hygiene: request done, container left behind' },
      ],
      findings: [],
    });
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [card.id]);
    const line = msgs.map((m) => m.body as string).find((b) => b.includes('Hygiene removed'));
    expect(line).toBe(
      'Hygiene removed the leftover containers of its stopped test environment: gwp9-pg (127.0.0.1:55432->5432/tcp), gwp9-mail.',
    );
    expect(line).not.toMatch(/postgres:\/\/|password/i);
  });

  it('hygiene.run_envs answers only for this workstation, null for unknown ids, a live env first', async () => {
    const card = await w.card();
    const [proj] = await q('SELECT project_id FROM cards WHERE id=$1', [card.id]);
    const stopped = randomUUID();
    const live = randomUUID();
    const reqId = randomUUID();
    const unknown = randomUUID();
    for (const [id, state] of [
      [stopped, 'stopped'],
      [live, 'healthy'],
    ] as const) {
      await q(
        `INSERT INTO run_environments (id, org_id, workstation_id, project_id, card_id, purpose, state, devops_request_id,
                                       branch_key, created_at, updated_at)
         SELECT $1, org_id, $2, $3, $4, 'test', $5, $6, $1::text, now(), now() FROM projects WHERE id=$3`,
        [id, w.workstationId, proj?.project_id, card.id, state, reqId],
      );
    }
    const got = await runEnvStates(w.t.app.ctx.pool, w.workstationId, {
      envIds: [stopped, unknown, 'not-a-uuid'],
      requestIds: [reqId],
    });
    expect(Object.keys(got.envs).sort()).toEqual([stopped, unknown].sort());
    expect(got.envs[unknown]).toBeNull();
    expect(got.envs[stopped]).toEqual({ state: 'stopped', cardRef: card.ref });
    expect(got.requests[reqId]).toEqual({ envId: live, state: 'healthy', cardRef: card.ref });
    const other = await runEnvStates(w.t.app.ctx.pool, randomUUID(), { envIds: [stopped] });
    expect(other.envs[stopped]).toBeNull();
  });
});
