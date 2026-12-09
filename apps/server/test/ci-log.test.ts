import { randomUUID } from 'node:crypto';
import { CI_LOG_FETCH_CAPABILITY, CI_RUN_CAPABILITY, type CiJobResult } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type CiLogAnswer, CiLogHub } from '../src/delivery/ci-log.ts';
import { uniqueEmail } from './helpers/app.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';

/** The full log of a CI job, read live from the workstation that ran it: the hub and the route. */

const RUN_A = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';

function fakeCtx(o: { caps?: string[] | null; conn?: unknown; sendOk?: boolean } = {}) {
  const sent: Array<{ ws: string; type: string; payload: any }> = [];
  const conn = o.conn === undefined ? { workstationId: 'w1' } : o.conn;
  const ctx = {
    pool: {
      query: async () => ({
        rows:
          o.caps === null ? [] : [{ capabilities: o.caps ?? [CI_RUN_CAPABILITY, CI_LOG_FETCH_CAPABILITY] }],
      }),
    },
    services: {
      runners: {
        get: () => conn,
        send: (ws: string, type: string, payload: unknown) => {
          sent.push({ ws, type, payload });
          return o.sendOk ?? true;
        },
      },
    },
    clock: { now: () => new Date() },
    log: { debug: () => undefined },
  } as any;
  return { ctx, sent, conn: conn as any };
}

const result = (requestId: string, over: Record<string, unknown> = {}) =>
  ({
    v: 1,
    id: 'x',
    ts: new Date().toISOString(),
    type: 'ci.log.fetch.result',
    requestId,
    ok: true,
    text: 'hello\n',
    totalBytes: 6,
    truncated: false,
    ...over,
  }) as any;

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('CiLogHub', () => {
  it('sends ci.log.fetch to the workstation, shares equal requests and answers from the runner asked', async () => {
    const { ctx, sent, conn } = fakeCtx();
    const hub = new CiLogHub(ctx);
    const a = hub.fetch('w1', RUN_A, 2);
    const b = hub.fetch('w1', RUN_A, 2);
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ ws: 'w1', type: 'ci.log.fetch', payload: { runId: RUN_A, job: 2 } });
    expect(Object.keys(sent[0]!.payload).sort()).toEqual(['deadlineMs', 'job', 'requestId', 'runId']);
    // another connection's answer is ignored
    hub.onResult({ workstationId: 'w2' } as any, result(sent[0]!.payload.requestId, { text: 'nope' }));
    hub.onResult(conn, result(sent[0]!.payload.requestId, { totalBytes: 2_000_000, truncated: true }));
    const expected: CiLogAnswer = { kind: 'log', text: 'hello\n', totalBytes: 2_000_000, truncated: true };
    expect(await a).toEqual(expected);
    expect(await b).toEqual(expected);
  });

  it('passes a runner failure on', async () => {
    const { ctx, sent, conn } = fakeCtx();
    const hub = new CiLogHub(ctx);
    const a = hub.fetch('w1', RUN_A, 0);
    await tick();
    hub.onResult(
      conn,
      result(sent[0]!.payload.requestId, { ok: false, text: undefined, error: 'not_found', message: 'gone' }),
    );
    expect(await a).toEqual({ kind: 'failed', error: 'not_found', message: 'gone' });
  });

  it('times out when no answer comes', async () => {
    const { ctx } = fakeCtx();
    const hub = new CiLogHub(ctx);
    expect(await hub.fetch('w1', RUN_A, 0, 20)).toEqual({ kind: 'timeout' });
  });

  it('is offline when the workstation is not connected, the send fails or it disconnects', async () => {
    expect(await new CiLogHub(fakeCtx({ conn: null }).ctx).fetch('w1', RUN_A, 0)).toEqual({
      kind: 'offline',
    });
    expect(await new CiLogHub(fakeCtx({ sendOk: false }).ctx).fetch('w1', RUN_A, 0)).toEqual({
      kind: 'offline',
    });
    const { ctx, sent } = fakeCtx();
    const hub = new CiLogHub(ctx);
    const a = hub.fetch('w1', RUN_A, 0);
    await tick();
    expect(sent).toHaveLength(1);
    hub.onDisconnect('w1');
    expect(await a).toEqual({ kind: 'offline' });
  });

  it('is outdated without the capability (or without any capabilities row) and sends nothing', async () => {
    for (const caps of [[CI_RUN_CAPABILITY], null]) {
      const { ctx, sent } = fakeCtx({ caps });
      expect(await new CiLogHub(ctx).fetch('w1', RUN_A, 0)).toEqual({ kind: 'outdated' });
      expect(sent).toHaveLength(0);
    }
  });
});

describe('GET /api/projects/:id/ci-runs/:runId/jobs/:job/log', () => {
  let d: DeliveryWorld;
  let runId: string;
  let otherRunId: string;

  const job = (name: string, logPath: string | null): CiJobResult => ({
    name,
    status: logPath ? 'failed' : 'skipped',
    durationMs: 10,
    summary: logPath ? 'failed' : 'not run',
    failingStep: null,
    steps: [],
    logTail: [],
    logPath,
    services: [],
    secrets: [],
  });

  const insertRun = async (projectId: string, orgId: string, jobs: CiJobResult[]) => {
    const id = randomUUID();
    await q(
      `INSERT INTO ci_runs (id, org_id, project_id, repo_name, path, commit, definition_sha256, trigger, status, jobs,
              workstation_id, requested_at, deadline_at, finished_at)
       VALUES ($1,$2,$3,'acme/web','ci/acme__web.yml',$4,$5,'manual','failed',$6::jsonb,$7,now(),now(),now())`,
      [id, orgId, projectId, 'a'.repeat(40), 'f'.repeat(64), JSON.stringify(jobs), d.w.workstationId],
    );
    return id;
  };

  const url = (id: string, job: number | string, project = d.w.projectId) =>
    `/api/projects/${project}/ci-runs/${id}/jobs/${job}/log`;
  const get = (u: string, cookie: string | null = d.w.owner.cookie) =>
    d.w.t.req('GET', u, cookie === null ? {} : { cookie });
  const answer = (a: CiLogAnswer) => vi.spyOn(d.w.t.app.ctx.services.ciLog, 'fetch').mockResolvedValue(a);

  beforeAll(async () => {
    d = await deliveryWorld();
    await keepOnline(d.w);
    const orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [d.w.projectId]))[0]!.org_id as string;
    runId = await insertRun(d.w.projectId, orgId, [
      job('Build', '/data/logs/ci/x/0-build.log'),
      job('Deploy', null),
    ]);
    otherRunId = await insertRun(randomUUID(), orgId, [job('Build', '/data/logs/ci/y/0-build.log')]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await d.w.t.close();
    await closeAdminPool();
  });

  it('returns the masked log read on the workstation, and never sends the stored path', async () => {
    const spy = answer({ kind: 'log', text: 'ok\nexit 1\n', totalBytes: 3_000_000, truncated: true });
    const r = await get(url(runId, 0));
    expect(r.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(d.w.workstationId, runId, 0);
    expect(r.body).toMatchObject({
      runId,
      job: 0,
      jobName: 'Build',
      text: 'ok\nexit 1\n',
      totalBytes: 3_000_000,
      shownBytes: 10,
      truncated: true,
    });
    expect(JSON.stringify(r.body)).not.toContain('/data/logs');
  });

  it.each([
    [{ kind: 'outdated' }, 'runner_outdated'],
    [{ kind: 'offline' }, 'workstation_offline'],
    [{ kind: 'timeout' }, 'timeout'],
    [{ kind: 'failed', error: 'not_found', message: 'gone' }, 'ci_log_missing'],
    [{ kind: 'failed', error: 'unreadable', message: 'EIO' }, 'ci_log_unreadable'],
  ] as Array<[CiLogAnswer, string]>)('maps %o to 409 %s', async (a, code) => {
    answer(a);
    const r = await get(url(runId, 0));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe(code);
  });

  it('a job that did not run has no log, and nothing is asked', async () => {
    const spy = answer({ kind: 'offline' });
    const r = await get(url(runId, 1));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('ci_log_none');
    expect(spy).not.toHaveBeenCalled();
  });

  it('a job index past the run, or out of range, is not found / refused', async () => {
    expect((await get(url(runId, 5))).status).toBe(404);
    expect((await get(url(runId, 20))).status).toBe(400);
    expect((await get(url(runId, '..%2F..'))).status).toBe(400);
  });

  it('a run of another project is not found', async () => {
    const spy = answer({ kind: 'offline' });
    const r = await get(url(otherRunId, 0));
    expect(r.status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses without a session, and hides the project from a non-member', async () => {
    const spy = answer({ kind: 'log', text: 'x', totalBytes: 1, truncated: false });
    expect((await get(url(runId, 0), null)).status).toBe(401);
    const outsider = await d.w.t.userSession(uniqueEmail('outsider'));
    expect((await get(url(runId, 0), outsider.cookie)).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });
});
