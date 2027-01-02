import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRequestedRepair } from '../src/commands/devops.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, until, type World } from './helpers/world.ts';

// GWP-597: a card agent names the repair it wants on its DevOps request (`aom devops --repair <action>`). The server
// checks it against the fixed catalogue, stores it and relays it in the DevOps shift (`devops.repair`); the runner's
// `devops.audit` entries of kind `repair` are stored with their record.

let w: World;
let r: FakeRunner;
let shiftId: string;

const devopsRpc = async (params: Record<string, unknown>) => {
  const rpcId = `rpc-${randomUUID()}`;
  r.send('rpc.request', { rpcId, shiftId, method: 'devops.request', params });
  return r.waitFor('rpc.response', (f) => f.rpcId === rpcId);
};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  await w.hire('Bea', 'builder', 'junior');
  const card = await w.card({ title: 'Detached worktree' });
  const from = r.received.length;
  await w.t.app.ctx.services.dispatcher.run();
  const start = await r.waitFor('shift.start', (f) => f.brief?.card?.id === card.id, 5000, from);
  shiftId = start.shiftId;
  r.accepted(shiftId);
  r.started(shiftId, {
    path: '/work/x',
    branchName: start.worktree?.branchName ?? 'x',
    baseBranch: 'main',
    created: true,
    headSha: 'abc',
  });
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'running']))[0],
    3000,
    'card shift running',
  );
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

describe('parseRequestedRepair', () => {
  it('accepts a catalogue action and refuses an unknown one, bad params and list', () => {
    expect(parseRequestedRepair(undefined)).toBeUndefined();
    expect(parseRequestedRepair({ action: 'worktree-reattach' })).toEqual({
      request: { action: 'worktree-reattach', params: {} },
    });
    expect(parseRequestedRepair({ action: 'branch-restore', params: { to: 'abc1234' } })).toEqual({
      request: { action: 'branch-restore', params: { to: 'abc1234' } },
    });
    expect(parseRequestedRepair({ action: 'shell', params: { command: 'rm -rf /' } })).toHaveProperty(
      'error',
    );
    expect(parseRequestedRepair({ action: 'branch-restore', params: { to: '../x' } })).toHaveProperty(
      'error',
    );
    expect(parseRequestedRepair({ action: 'list', params: {} })).toHaveProperty('error');
  });
});

describe('a DevOps request that names a repair', () => {
  it('refuses an invalid repair and files nothing', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM devops_requests'))[0]?.n;
    const res = await devopsRpc({ text: 'fix my worktree', repair: { action: 'frobnicate', params: {} } });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/invalid repair/);
    expect((await q('SELECT count(*)::int AS n FROM devops_requests'))[0]?.n).toBe(before);
  });

  it('stores the repair and relays it into the DevOps shift', async () => {
    const res = await devopsRpc({
      text: 'my worktree is on a detached HEAD',
      repair: { action: 'worktree-reattach', params: {} },
    });
    expect(res.ok, String(res.error)).toBe(true);
    const id = (res.result as { requestId: string }).requestId;
    const row = (await q('SELECT repair FROM devops_requests WHERE id=$1', [id]))[0];
    expect(row?.repair).toEqual({ action: 'worktree-reattach', params: {} });
    const from = r.received.length;
    await w.t.app.ctx.services.dispatcher.run();
    const start = await r.waitFor(
      'shift.start',
      (f) => f.kind === 'devops' && f.devops?.requestId === id,
      5000,
      from,
    );
    expect(start.devops?.repair).toEqual({ action: 'worktree-reattach', params: {} });
  });
});

describe('devops.audit entries of kind repair', () => {
  const entry = (orgId: string) => ({
    at: new Date().toISOString(),
    sessionRef: shiftId,
    kind: 'repair',
    shiftKind: 'devops',
    orgId,
    decision: 'allowed',
    rule: 'repair.worktree-reattach',
    command: 'GWP-1: put back on its branch',
    repair: {
      id: 'rp-20261224-0123abcd',
      action: 'worktree-reattach',
      params: {},
      decision: 'done',
      card: { ref: 'GWP-1', projectKey: 'GWP' },
      backupId: 'rp-20261224-0123abcd',
    },
  });

  it('stores the row with its record and its organization when this workstation serves it', async () => {
    r.send('devops.audit', { entries: [entry(w.owner.id)] });
    await r.barrier();
    const row = (
      await q(
        `SELECT * FROM devops_audit WHERE kind='repair' AND workstation_id=$1 ORDER BY id DESC LIMIT 1`,
        [w.workstationId],
      )
    )[0];
    expect(row?.org_id).toBe(w.owner.id);
    expect(row?.repair).toMatchObject({ action: 'worktree-reattach', decision: 'done' });
  });

  it('never names an organization this workstation does not serve', async () => {
    const foreign = randomUUID();
    r.send('devops.audit', { entries: [{ ...entry(foreign), command: 'foreign org entry' }] });
    await r.barrier();
    const row = (await q(`SELECT * FROM devops_audit WHERE command='foreign org entry'`))[0];
    expect(row?.org_id ?? null).toBeNull();
  });
});
