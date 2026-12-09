import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withLock } from '../src/commands/video-posts.ts';
import type { Ctx } from '../src/context.ts';
import { connectHeld, createPool } from '../src/db/pool.ts';

const url = process.env.DATABASE_URL ?? '';
const pools: pg.Pool[] = [];
const make = (max = 1) => {
  const p = createPool(url, max, () => {});
  pools.push(p);
  return p;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((p) => p.end().catch(() => undefined)));
});

const killer = async (pid: number) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('SELECT pg_terminate_backend($1)', [pid]);
  await c.end();
};
const pidOf = async (c: pg.PoolClient) =>
  (await c.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('connectHeld', () => {
  it('logs a terminated backend once, the next query rejects and the client is discarded', async () => {
    const pool = make();
    const log = vi.fn();
    const c = await connectHeld(pool, 'test site', log);
    await killer(await pidOf(c));
    await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
    expect(log.mock.calls[0]![0]).toBe('test site');
    expect(log.mock.calls[0]![1]).toMatchObject({ code: '57P01' });
    await expect(c.query('SELECT 1')).rejects.toThrow();
    // the socket end emits a second 'error': it is absorbed, not logged again
    await sleep(100);
    expect(log).toHaveBeenCalledOnce();
    c.release();
    const d = await pool.connect();
    expect(d).not.toBe(c);
    expect((await d.query('SELECT 1 AS x')).rows[0]!.x).toBe(1);
    d.release();
  });

  it('passes the error to the pool release so the client is released as broken', async () => {
    const pool = make();
    const log = vi.fn();
    const c = await connectHeld(pool, 's', log);
    await killer(await pidOf(c));
    await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
    const errors: unknown[] = [];
    pool.on('release', (err) => errors.push(err));
    c.release();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: '57P01' });
  });

  it('logs to console.error by default with the site and the code', async () => {
    const out = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = make();
    const c = await connectHeld(pool, 'default site');
    await killer(await pidOf(c));
    await vi.waitFor(() => expect(out).toHaveBeenCalledWith(expect.stringContaining('default site')));
    expect(out).toHaveBeenCalledWith(expect.stringContaining('57P01'));
    c.release();
  });

  it('a throwing logger does not turn into an unhandled error', async () => {
    const pool = make();
    const c = await connectHeld(pool, 's', () => {
      throw new Error('logger broke');
    });
    await killer(await pidOf(c));
    await vi.waitFor(async () => expect(c.query('SELECT 1')).rejects.toThrow());
    await sleep(100);
    c.release();
  });

  it('on the normal path leaves no listener behind and the client is reused', async () => {
    const pool = make();
    const plain = await pool.connect();
    const before = plain.listenerCount('error');
    plain.release();
    const c = await connectHeld(pool, 's');
    expect(c).toBe(plain);
    expect(c.listenerCount('error')).toBe(before + 1);
    expect((await c.query('SELECT 1 AS x')).rows[0]!.x).toBe(1);
    c.release();
    const again = await pool.connect();
    expect(again).toBe(c);
    expect(again.listenerCount('error')).toBe(before);
    again.release();
  });

  it('an explicit release error from the caller wins', async () => {
    const pool = make();
    const c = await connectHeld(pool, 's');
    const errors: unknown[] = [];
    pool.on('release', (err) => errors.push(err));
    const mine = new Error('mine');
    c.release(mine);
    expect(errors).toEqual([mine]);
    const d = await pool.connect();
    expect(d).not.toBe(c);
    d.release();
  });
});

describe('video-posts withLock', () => {
  it('rejects through its normal path when the lock backend is terminated, and the pool keeps serving', async () => {
    const out = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = make(2);
    const ctx = { pool } as unknown as Ctx;
    const connect = vi.spyOn(pool, 'connect');
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    let entered!: () => void;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const run = withLock(ctx, `held-client-test-${process.pid}`, async () => {
      entered();
      await gate;
      return 'done';
    });
    await inside;
    const lock = (await connect.mock.results[0]!.value) as pg.PoolClient;
    await killer((lock as unknown as { processID: number }).processID);
    await vi.waitFor(() => expect(out).toHaveBeenCalledWith(expect.stringContaining('video-posts withLock')));
    resume();
    await expect(run).rejects.toThrow();
    expect(out.mock.calls.filter((c) => String(c[0]).includes('video-posts withLock'))).toHaveLength(1);
    expect((await pool.query('SELECT 1 AS x')).rows[0]!.x).toBe(1);
  });
});
