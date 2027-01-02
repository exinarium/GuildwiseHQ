import { afterEach, describe, expect, it } from 'vitest';
import { ceoBindEvents, ceoHomeLostEvents } from '../src/ceo/provision.ts';
import { SYSTEM_ACTOR } from '../src/commands/common.ts';
import { migrateCeoHomeRepair } from '../src/data-migrations/ceo-home-repair.ts';
import { uniqueEmail } from './helpers/app.ts';
import { Browser } from './helpers/browser.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import {
  createWorld,
  MOCK_RUNTIME,
  markOnline,
  ok,
  pairWorkstation,
  REPO_SSH,
  until,
  type World,
} from './helpers/world.ts';

/**
 * Owner card 278: after a reinstall the CEO stays on the removed computer. Pairing and unlinking now rehome it, and its
 * waiting messages follow the new home (nothing is sent again).
 */
const FULL_POWER = ['ceo:1', 'ceo-full-power:1'];
const open: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of open.splice(0).reverse()) await c();
});

async function ceoWorld() {
  const w: World = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  open.push(async () => {
    await w.t.close();
    await closeAdminPool();
  });
  await appoint(w);
  const owner = (method: string, url: string, body?: unknown) =>
    w.t.req(method, url, { cookie: w.owner.cookie, body });
  const threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId as string;
  const b = await Browser.open(w.baseUrl, w.owner.cookie);
  open.push(() => b.close());
  await b.hello();
  const ceo = (
    await q(
      `SELECT a.id, a.org_id FROM agents a JOIN organizations o ON o.id = a.org_id
        WHERE o.owner_user_id=$1 AND a.role_key='ceo' AND a.status <> 'retired' ORDER BY a.hired_at LIMIT 1`,
      [w.owner.id],
    )
  )[0]! as { id: string; org_id: string };
  const homeOf = async () =>
    (await q('SELECT workstation_id FROM agents WHERE id=$1', [ceo.id]))[0]!.workstation_id as string | null;
  const turns = () =>
    q(`SELECT id, status, workstation_id, message_id FROM ceo_turns WHERE thread_id=$1 ORDER BY queued_at`, [
      threadId,
    ]);
  const unlink = (id: string) => ok(owner('POST', `/api/workstations/${id}/unlink`));
  const pair = async (name: string) => (await pairWorkstation(w.t, w.owner, name)) as any;
  const connect = async (token: string, workstationId: string) => {
    const r = await FakeRunner.connect(w.baseUrl, token);
    open.push(() => r.close());
    r.hello({
      repos: [{ remoteUrl: REPO_SSH, localPath: '/tmp/toy', headBranch: 'main' }],
      runtimes: MOCK_RUNTIME,
      capabilities: FULL_POWER,
    });
    await r.waitFor('welcome');
    await w.t.app.ctx.notifier.flush();
    await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
      workstationId,
      FULL_POWER,
    ]);
    await r.barrier();
    return r;
  };
  const send = async (body: string, id: string) => {
    const before = b.of('chat.queued').length + b.of('chat.error').length;
    b.send({ type: 'chat.send', threadId, body, clientMsgId: id });
    await b.until(() => b.of('chat.queued').length + b.of('chat.error').length > before);
  };
  const rehomes = () =>
    q(`SELECT seq, payload FROM events WHERE stream_id=$1 AND type='AgentRehomed' ORDER BY seq`, [
      `agent-${ceo.id}`,
    ]);
  const chatState = () => ok<any>(owner('GET', '/api/ceo/chat/state'));
  return { w, b, owner, threadId, ceo, homeOf, turns, unlink, pair, connect, send, rehomes, chatState };
}

const starts = (r: FakeRunner) => r.received.filter((f: any) => f.type === 'chat.start');

describe('the CEO leaves a removed computer', () => {
  it('owner case: unlink A, write, pair B: the home is B in the pairing append and the waiting message runs on B', async () => {
    const x = await ceoWorld();
    expect(await x.homeOf()).toBe(x.w.workstationId);
    await x.unlink(x.w.workstationId);
    // a single computer: no other one serves the org, so no home, said as removed
    expect(await x.homeOf()).toBeNull();
    const lost = (await x.rehomes()).at(-1)!.payload;
    expect(lost).toMatchObject({ workstationId: null, reason: 'computer_removed' });
    const st = await x.chatState();
    expect(st.home).toMatchObject({ state: 'removed', choices: 0 });
    expect(st.workstation).toBeNull();
    expect(st.fullPower.state).toBe('unbound');

    await x.send('hello Ada', 'm-1');
    expect(x.b.of('chat.queued').at(-1)).toMatchObject({ removed: true });
    expect((await x.turns()).map((t) => t.status)).toEqual(['queued']);

    const B = await x.pair('reinstalled');
    expect(await x.homeOf()).toBe(B.workstationId);
    // same append as the pairing: the bind sits in the pairing transaction
    const paired = await q(`SELECT seq FROM events WHERE stream_id=$1 AND type='WorkstationPaired'`, [
      `workstation-${B.workstationId}`,
    ]);
    const bind = (await x.rehomes()).at(-1)!;
    expect(bind.payload).toMatchObject({ workstationId: B.workstationId });
    expect(Number(bind.seq)).toBeGreaterThan(Number(paired[0]!.seq));
    // the waiting message follows the home
    expect((await x.turns())[0]!.workstation_id).toBe(B.workstationId);

    const r = await x.connect(B.runnerToken, B.workstationId);
    await until(async () => starts(r).length === 1, 5000, 'the waiting message starts on B');
    expect((await x.turns())[0]!.status).toBe('running');
    // not sent again: one owner message in the thread
    const msgs = await q(`SELECT 1 FROM thread_messages WHERE thread_id=$1 AND author_kind='user'`, [
      x.threadId,
    ]);
    expect(msgs).toHaveLength(1);
  });

  it('a linked but offline home does not move when the Owner pairs another computer', async () => {
    const x = await ceoWorld();
    await q(`UPDATE workstations SET connected=false WHERE id=$1`, [x.w.workstationId]);
    const B = await x.pair('second');
    expect(await x.homeOf()).toBe(x.w.workstationId);
    expect(B.workstationId).toBeTruthy();
    const st = await x.chatState();
    expect(st.home.state).toBe('offline');
    expect(st.fullPower.state).toBe('unknown');
  });

  it('unlinking the home with exactly one other serving computer moves the CEO there in the same append', async () => {
    const x = await ceoWorld();
    const B = await x.pair('second');
    expect(await x.homeOf()).toBe(x.w.workstationId);
    await x.unlink(x.w.workstationId);
    expect(await x.homeOf()).toBe(B.workstationId);
    const ev = await q(
      `SELECT type FROM events WHERE seq >= (SELECT max(seq) FROM events WHERE type='WorkstationUnlinked')
        AND stream_id=$1`,
      [`agent-${x.ceo.id}`],
    );
    expect(ev.map((e) => e.type)).toContain('AgentRehomed');
  });

  it('a computer that would first ask to run without a sandbox is never chosen automatically', async () => {
    const x = await ceoWorld();
    const B = await x.pair('unsandboxed');
    await q(`UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1`, [
      B.workstationId,
      JSON.stringify((MOCK_RUNTIME as any[]).map((rt) => ({ ...rt, sandbox: 'unsandboxed' }))),
    ]);
    await x.unlink(x.w.workstationId);
    expect(await x.homeOf()).toBeNull();
    expect((await x.chatState()).home).toMatchObject({ state: 'removed', choices: 1 });
  });

  it('with two other serving computers the CEO has no home and the page offers to choose one', async () => {
    const x = await ceoWorld();
    await x.pair('second');
    await x.pair('third');
    await x.unlink(x.w.workstationId);
    expect(await x.homeOf()).toBeNull();
    expect((await x.chatState()).home).toMatchObject({ state: 'removed', choices: 2 });
    const status = await ok<any>(x.owner('GET', '/api/ceo/status'));
    expect(status.home).toMatchObject({ state: 'removed', choices: 2 });
    expect(status.offlineReason).toContain('was removed');
    expect(status.offlineReason).not.toMatch(/offline/i);
  });

  it('after the owner moves the CEO, two waiting messages start on the new home in order, and a newer one is not stuck', async () => {
    const x = await ceoWorld();
    const r0 = await x.w.connectRunner({ capabilities: FULL_POWER });
    await keepOnline(x.w);
    r0.close();
    await until(async () => !x.w.t.app.ctx.services.runners.isOnline(x.w.workstationId), 3000, 'offline');
    await x.send('first', 'm-1');
    await x.send('second', 'm-2');
    expect((await x.turns()).map((t) => t.status)).toEqual(['queued', 'queued']);
    const B = await x.pair('second');
    const r = await x.connect(B.runnerToken, B.workstationId);
    await markOnline(x.w.t, B.workstationId);
    await ok(x.owner('POST', '/api/ceo/workstation', { workstationId: B.workstationId }));
    expect(await x.homeOf()).toBe(B.workstationId);
    await until(async () => starts(r).length === 1, 5000, 'the first waiting message starts');
    const [first, second] = await x.turns();
    expect(first!.status).toBe('running');
    expect(second!.status).toBe('queued');
    expect(second!.workstation_id).toBe(B.workstationId);
  });

  it('the 3-day limit still holds after a move: an old waiting message is not started', async () => {
    const x = await ceoWorld();
    const r0 = await x.w.connectRunner({ capabilities: FULL_POWER });
    await keepOnline(x.w);
    r0.close();
    await until(async () => !x.w.t.app.ctx.services.runners.isOnline(x.w.workstationId), 3000, 'offline');
    await x.send('old one', 'm-1');
    await q(`UPDATE ceo_turns SET queued_at = now() - interval '4 days' WHERE thread_id=$1`, [x.threadId]);
    const B = await x.pair('second');
    const r = await x.connect(B.runnerToken, B.workstationId);
    await ok(x.owner('POST', '/api/ceo/workstation', { workstationId: B.workstationId }));
    await r.barrier();
    await new Promise((res) => setTimeout(res, 300));
    expect(starts(r)).toHaveLength(0);
    expect((await x.chatState()).queued[0].stale).toBe(true);
  });

  it('messages left waiting for a removed computer after a manual move go out in order when the home reconnects', async () => {
    const x = await ceoWorld();
    const B = await x.pair('second');
    // the old data: turns still carry the removed computer, the CEO already sits on B
    await x.unlink(x.w.workstationId);
    expect(await x.homeOf()).toBe(B.workstationId);
    const ids = [
      ['first', 'm-1'],
      ['second', 'm-2'],
    ];
    for (const [body, id] of ids) await x.send(body!, id!);
    await q(`UPDATE ceo_turns SET workstation_id=$2 WHERE thread_id=$1`, [x.threadId, x.w.workstationId]);
    const r = await x.connect(B.runnerToken, B.workstationId);
    await until(async () => starts(r).length === 1, 5000, 'onReconnect starts the oldest');
    expect((await x.turns()).map((t) => t.status)).toEqual(['running', 'queued']);
  });

  it('the start-up repair rehomes a CEO stranded on an unlinked computer, and a second run appends nothing', async () => {
    const x = await ceoWorld();
    const B = await x.pair('second');
    // the old fault: unlinked without moving the CEO
    await q(`UPDATE agents SET workstation_id=$2 WHERE id=$1`, [x.ceo.id, x.w.workstationId]);
    await q(`UPDATE workstations SET status='unlinked', unlinked_at=now() WHERE id=$1`, [x.w.workstationId]);
    const env = {
      pool: x.w.t.app.ctx.pool,
      store: x.w.t.app.ctx.store,
      clock: x.w.t.app.ctx.clock,
      log: () => {},
    } as any;
    expect((await migrateCeoHomeRepair(env)).repaired).toBe(1);
    expect(await x.homeOf()).toBe(B.workstationId);
    const count = async () => Number((await q('SELECT count(*)::int AS n FROM events'))[0]!.n);
    const before = await count();
    expect((await migrateCeoHomeRepair(env)).repaired).toBe(0);
    expect(await count()).toBe(before);
  });

  it('a removed computer that still holds agents is listed to move them right after the new pairing', async () => {
    const x = await ceoWorld();
    const a = await x.w.hire('Walker', 'builder', 'junior');
    expect(a.id).toBeTruthy();
    await x.unlink(x.w.workstationId);
    const B = await x.pair('reinstalled');
    const homes = await ok<any>(x.owner('GET', '/api/agents/workstations'));
    const list = (homes.workstations ?? homes) as any[];
    const gone = list.find((h) => h.id === x.w.workstationId);
    expect(gone).toBeTruthy();
    expect(gone.agentCount).toBeGreaterThan(0);
    expect(await x.homeOf()).toBe(B.workstationId);
  });

  it('retiring the home (needs a new home) with one other serving computer moves the CEO there and its waiting message starts', async () => {
    const x = await ceoWorld();
    const r0 = await x.w.connectRunner({ capabilities: FULL_POWER });
    await keepOnline(x.w);
    r0.close();
    await until(async () => !x.w.t.app.ctx.services.runners.isOnline(x.w.workstationId), 3000, 'offline');
    await x.send('while the old computer was away', 'm-1');
    expect((await x.turns()).map((t) => [t.status, t.workstation_id])).toEqual([
      ['queued', x.w.workstationId],
    ]);
    const B = await x.pair('second');
    // a linked, offline home does not move on pairing
    expect(await x.homeOf()).toBe(x.w.workstationId);
    const r = await x.connect(B.runnerToken, B.workstationId);
    await markOnline(x.w.t, B.workstationId);

    await ok(x.owner('POST', `/api/workstations/${x.w.workstationId}/retire`, { handover: 'needs_rehome' }));
    expect(await x.homeOf()).toBe(B.workstationId);
    const moved = (await x.rehomes()).at(-1)!.payload;
    expect(moved).toMatchObject({ workstationId: B.workstationId, fromWorkstationId: x.w.workstationId });
    expect(moved.reason).toBeUndefined();
    expect((await x.turns())[0]!.workstation_id).toBe(B.workstationId);
    await until(async () => starts(r).length === 1, 5000, 'the waiting message starts on B');
    expect((await x.turns())[0]!.status).toBe('running');
    const msgs = await q(`SELECT 1 FROM thread_messages WHERE thread_id=$1 AND author_kind='user'`, [
      x.threadId,
    ]);
    expect(msgs).toHaveLength(1);
  });

  it('retiring the home with two other serving computers leaves the CEO with no home, said as removed', async () => {
    const x = await ceoWorld();
    await x.pair('second');
    await x.pair('third');
    await ok(x.owner('POST', `/api/workstations/${x.w.workstationId}/retire`, { handover: 'needs_rehome' }));
    expect(await x.homeOf()).toBeNull();
    expect((await x.rehomes()).at(-1)!.payload).toMatchObject({
      workstationId: null,
      fromWorkstationId: x.w.workstationId,
      reason: 'computer_removed',
    });
    const st = await x.chatState();
    expect(st.home).toMatchObject({ state: 'removed', choices: 2 });
    expect(st.workstation).toBeNull();
  });

  it('another user’s pairing never takes the CEO', async () => {
    const x = await ceoWorld();
    await x.unlink(x.w.workstationId);
    const other = await x.w.t.userSession(uniqueEmail('other'));
    await pairWorkstation(x.w.t, other as any, 'not-the-owner');
    expect(await x.homeOf()).toBeNull();
  });
});

describe('simulation organizations keep their CEO home rule', () => {
  /** The CEO's organization becomes a simulation organization and its home the simulated computer. */
  async function simWorld() {
    const x = await ceoWorld();
    await q(`UPDATE organizations SET simulation=true WHERE id=$1`, [x.ceo.org_id]);
    await q(`UPDATE workstations SET simulation_org_id=$2 WHERE id=$1`, [x.w.workstationId, x.ceo.org_id]);
    const env = {
      pool: x.w.t.app.ctx.pool,
      store: x.w.t.app.ctx.store,
      clock: x.w.t.app.ctx.clock,
      log: () => {},
    } as any;
    return { ...x, env };
  }

  it('unlinking the simulated computer appends no removed-computer rehome; the CEO keeps pointing at it', async () => {
    const x = await simWorld();
    const before = (await x.rehomes()).length;
    await x.unlink(x.w.workstationId);
    expect(await x.homeOf()).toBe(x.w.workstationId);
    const after = await x.rehomes();
    expect(after).toHaveLength(before);
    expect(after.some((e) => e.payload.reason === 'computer_removed')).toBe(false);
  });

  it('pairing binds only a simulation CEO with no home, never one on an unlinked computer', async () => {
    const x = await simWorld();
    await x.unlink(x.w.workstationId);
    // a plain pairing by the Owner never takes a simulation organization's CEO
    const B = await x.pair('owner-mac');
    expect(await x.homeOf()).toBe(x.w.workstationId);
    // the simulated pairing keeps the rule `workstation_id IS NULL`
    const pool = x.w.t.app.ctx.pool;
    expect(await ceoBindEvents(pool, x.w.owner.id, B.workstationId, x.ceo.org_id)).toEqual([]);
    await q(`UPDATE agents SET workstation_id=NULL WHERE id=$1`, [x.ceo.id]);
    const bound = await ceoBindEvents(pool, x.w.owner.id, B.workstationId, x.ceo.org_id);
    expect(bound).toHaveLength(1);
    expect((bound[0]!.event as any).payload).toMatchObject({
      agentId: x.ceo.id,
      workstationId: B.workstationId,
    });
    expect((bound[0]!.event as any).payload.reason).toBeUndefined();
  });

  it('the start-up repair leaves a simulation CEO on an unlinked computer alone and appends nothing', async () => {
    const x = await simWorld();
    await x.pair('owner-mac');
    await q(`UPDATE workstations SET status='unlinked', unlinked_at=now() WHERE id=$1`, [x.w.workstationId]);
    const count = async () => Number((await q('SELECT count(*)::int AS n FROM events'))[0]!.n);
    const before = await count();
    expect((await migrateCeoHomeRepair(x.env)).repaired).toBe(0);
    expect(await count()).toBe(before);
    expect(await x.homeOf()).toBe(x.w.workstationId);
  });

  it('ceoHomeLostEvents gives nothing for a simulation CEO, so retire keeps the plain no-home event', async () => {
    const x = await simWorld();
    const pool = x.w.t.app.ctx.pool;
    const clock = x.w.t.app.ctx.clock;
    expect(await ceoHomeLostEvents(pool, { clock }, x.w.workstationId, SYSTEM_ACTOR)).toEqual([]);
    expect(
      await ceoHomeLostEvents(pool, { clock }, x.w.workstationId, SYSTEM_ACTOR, { agentIds: [x.ceo.id] }),
    ).toEqual([]);
  });
});
