import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, until, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_TEST_CLOCK: 'true' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const reaper = () => w.t.app.ctx.services.reaper;
const conn = () => w.t.app.ctx.services.runners.get(w.workstationId);
const connected = async () => (await q('SELECT connected FROM workstations'))[0]!.connected as boolean;
const lastSeenMs = async () =>
  new Date((await q('SELECT last_seen_at FROM workstations'))[0]!.last_seen_at).getTime();

/**
 * Fires one reaper timer run from a timer, as the real interval does: the run measures how late it fired, and a frame
 * sent just before still waits unread in the socket (the poll phase of the next loop turn comes after timers).
 */
const fireTimer = () =>
  new Promise<void>((resolve, reject) => setTimeout(() => reaper().tick().then(resolve, reject), 0));

/** Closes the fake runner and waits until the server has recorded the disconnect, then resets the clock. */
async function hangUp(r: FakeRunner) {
  r.close();
  await until(async () => !(await connected()));
  w.t.clock.setOffset(0);
}

describe('reaper: a stalled server loop does not close a live runner', () => {
  it('keeps a runner whose heartbeat waits in the queue while the event loop was blocked past the limit', async () => {
    const r = await w.connectRunner();
    // The reaper's first run only starts its clock (the test clock is moved by hand, not by the interval).
    await reaper().tick();
    // The server loop is blocked for 46 s: the clock moves on, and the heartbeat is still unread on the socket.
    w.t.clock.advance(46_000);
    r.heartbeat([]);
    await fireTimer();
    // The runner is alive: not closed, still connected, and no disconnect recorded. `barrier` flushes the close frame,
    // if the reaper had sent one, before the assertions.
    await r.barrier();
    expect(r.closed).toBeNull();
    expect(await connected()).toBe(true);
    expect(conn()).toBeDefined();
    await hangUp(r);
  });

  it('keeps a runner that only answers pongs within the limit (no heartbeat frame)', async () => {
    const r = await w.connectRunner();
    const c = conn()!;
    const writtenBefore = c.seenWrittenAt;
    w.t.clock.advance(19_000);
    const sent = w.t.clock.now().getTime();
    r.ws.pong();
    await until(async () => (c.aliveAt ?? 0) >= sent);
    // Within 20 s of the last write, a pong only refreshes memory: the column is not written again yet.
    expect(c.seenWrittenAt).toBe(writtenBefore);
    // 46 s after connect the column is stale, but the pong was 27 s ago.
    w.t.clock.advance(27_000);
    await reaper().run();
    expect(conn()).toBe(c);
    expect(c.socket.readyState).toBe(1);
    expect(await connected()).toBe(true);
    await hangUp(r);
  });

  it('refreshes last_seen_at on a pong at most once per 20 s while no heartbeat does', async () => {
    const r = await w.connectRunner();
    const c = conn()!;
    const writtenBefore = c.seenWrittenAt;
    w.t.clock.advance(30_000);
    r.ws.pong();
    await until(async () => c.seenWrittenAt !== writtenBefore);
    const written = c.seenWrittenAt!;
    await until(async () => (await lastSeenMs()) >= written);
    expect(await lastSeenMs()).toBe(written);
    // A second pong 5 s later is in memory only: no second write.
    w.t.clock.advance(5_000);
    const sent = w.t.clock.now().getTime();
    r.ws.pong();
    await until(async () => (c.aliveAt ?? 0) >= sent);
    expect(c.seenWrittenAt).toBe(written);
    expect(await lastSeenMs()).toBe(written);
    await hangUp(r);
  });

  it('closes a really silent runner with 4408 on the late check (no heartbeat, no pong)', async () => {
    const r = await w.connectRunner();
    await reaper().tick();
    w.t.clock.advance(46_000);
    await fireTimer();
    expect((await r.waitClosed()).code).toBe(4408);
    expect(await connected()).toBe(false);
    w.t.clock.setOffset(0);
  });

  it('closes a really silent runner with 4408 on an on-time check', async () => {
    const r = await w.connectRunner();
    w.t.clock.advance(46_000);
    await reaper().run();
    expect((await r.waitClosed()).code).toBe(4408);
    expect(await connected()).toBe(false);
    w.t.clock.setOffset(0);
  });
});
