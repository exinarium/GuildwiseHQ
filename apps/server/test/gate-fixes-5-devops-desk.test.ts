import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * gate-fixes-5 (F1b, S1, S2, req 4): the paths switch is on only for the folder it covers. One remembered folder no longer
 * turns every later paths ask into a plain approval, nor re-queues a request waiting for another folder. The Desk text says
 * what "Allow once" opens (the folder the runner binds) and why "Always" is withheld (the runner's reason).
 */
let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ hello: false });
  r.hello({ local: { cli: '/home/guildwise-runner/.local/bin/guildwise-runner' } });
  await r.waitFor('welcome');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const post = <T = any>(url: string, body: unknown = {}, status = 200) =>
  ok<T>(w.t.req('POST', url, { cookie: w.owner.cookie, body }), status);
const statusOf = async (id: string) =>
  (await q('SELECT status FROM devops_requests WHERE id=$1', [id]))[0]?.status as string;
const resetAccess = () =>
  ok(
    w.t.req('PATCH', `/api/workstations/${w.workstationId}/devops-access`, {
      cookie: w.owner.cookie,
      body: { allowInstall: false, allowDocker: false, allowedPaths: [] },
    }),
  );
const deskItem = async (id: string) => {
  const ap = (await q('SELECT approval FROM devops_requests WHERE id=$1', [id]))[0]!.approval;
  return (await q('SELECT title, body, data FROM desk_items WHERE id=$1', [ap.deskItemId]))[0]!;
};

async function blockedRequest(summary: string, data: Record<string, unknown>) {
  const created = await post('/api/devops/requests', { workstationId: w.workstationId, summary }, 201);
  const from = r.received.length;
  await dispatcher().run();
  const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
  );
  const { reportId } = r.report(start.shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_approval',
    note: 'blocked',
    data,
  });
  expect((await r.waitFor('shift.report.result', (f) => f.reportId === reportId)).accepted).toBe(true);
  r.ended(start.shiftId, 'reported');
  await until(async () => (await statusOf(created.request.id)) === 'needs_approval');
  return created.request.id as string;
}

/** Runs the resumed shift of an approved request to its end. */
async function finishResumed(id: string) {
  const mark = r.received.length;
  await dispatcher().run();
  const s = await r.waitFor(
    'shift.start',
    (f) => f.kind === 'devops' && f.devops?.requestId === id,
    5000,
    mark,
  );
  r.accepted(s.shiftId);
  r.started(s.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [s.shiftId, 'running']))[0],
  );
  const { reportId } = r.report(s.shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_done',
    note: 'done',
    data: { summary: 'done', commands: [] },
  });
  await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
  r.ended(s.shiftId, 'reported');
  await until(async () => (await statusOf(id)) === 'done');
}

const pathsAsk = (dir: string) => ({
  action: `write ${dir}`,
  reason: 'needed',
  commands: [`mkdir -p ${dir} && printf qa > ${dir}/note.txt`],
  blockedBy: 'allowedPaths',
  alwaysPath: dir,
  grantFolder: dir,
});

describe('gate-fixes-5: the paths switch covers only its own folders', () => {
  beforeEach(() => dispatcher().cooldown.clear());

  it('S1: after "Always" for folder A, an ask for folder B still offers Allow once and Always, and B is not re-queued', async () => {
    await resetAccess();
    const b = await blockedRequest('write folder b', pathsAsk('/srv/gf5/b'));
    const a = await blockedRequest('write folder a', pathsAsk('/srv/gf5/a'));
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'always' });
    const access = (await q('SELECT devops_access FROM workstations WHERE id=$1', [w.workstationId]))[0]!
      .devops_access;
    expect(access.allowedPaths).toEqual(['/srv/gf5/a']);
    await finishResumed(a);
    // the owner saves the switches on the Workstations page (requests waiting for a switch are checked again)
    await ok(
      w.t.req('PATCH', `/api/workstations/${w.workstationId}/devops-access`, {
        cookie: w.owner.cookie,
        body: { allowInstall: false, allowDocker: false, allowedPaths: ['/srv/gf5/a'] },
      }),
    );
    // B waits for its own folder: not re-queued by A's folder
    expect(await statusOf(b)).toBe('needs_approval');
    expect((await deskItem(b)).data).toMatchObject({ allowOnce: true, allowAlways: true });
    // a NEW ask for another folder is still a switch item with both choices, not a plain approval
    const c = await blockedRequest('write folder c', pathsAsk('/srv/gf5/c'));
    expect((await deskItem(c)).data).toMatchObject({
      allowOnce: true,
      allowAlways: true,
      alwaysPath: '/srv/gf5/c',
      grantFolder: '/srv/gf5/c',
    });
    // a folder inside the allowed one is covered (ordinary approval: no switch item)
    const inside = await blockedRequest('write inside a', pathsAsk('/srv/gf5/a/sub'));
    const ap = (await q('SELECT approval FROM devops_requests WHERE id=$1', [inside]))[0]!.approval;
    expect(ap.blockedBy ?? null).toBeNull();
    for (const id of [b, c, inside])
      await post(`/api/devops/requests/${id}/resolve`, { resolution: 'rejected' });
    await resetAccess();
  });

  it('S2: with grantFolder the body says Allow once opens that folder for the whole request; req 4: the runner reason replaces the generic one', async () => {
    await resetAccess();
    const id = await blockedRequest('write qa-extra', pathsAsk('/home/u/work/qa-extra'));
    const item = await deskItem(id);
    expect(item.body).toContain(
      'Allow once opens /home/u/work/qa-extra for writing for this request (created if missing): anything DevOps runs in that request can write there.',
    );
    expect(item.body).toContain('Always opens it for every DevOps request on this workstation.');
    expect(item.body).not.toContain('runs exactly this command');
    await post(`/api/devops/requests/${id}/resolve`, { resolution: 'rejected' });

    const refused = await blockedRequest('write the home folder', {
      action: 'write a file in the home folder',
      reason: 'needed',
      commands: ['printf x > /home/u/x.txt'],
      blockedBy: 'allowedPaths',
      alwaysRefusal: '/home/u: the home folder or / as a whole',
    });
    const ri = await deskItem(refused);
    expect(ri.data).toMatchObject({ allowOnce: true, allowAlways: false });
    expect(ri.body).toContain('It cannot be allowed always: /home/u: the home folder or / as a whole.');
    expect(ri.body).not.toContain('something sensitive');
    await post(`/api/devops/requests/${refused}/resolve`, { resolution: 'rejected' });
  });
});
