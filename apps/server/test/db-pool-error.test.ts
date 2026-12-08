import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPool } from '../src/db/pool.ts';

const url = process.env.DATABASE_URL ?? '';
const pools: pg.Pool[] = [];
const make = (spy?: (e: Error) => void) => {
  const p = spy ? createPool(url, 2, spy) : createPool(url, 2);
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

describe('createPool error handling', () => {
  it('logs an emitted error and does not throw', () => {
    const spy = vi.fn();
    const pool = make(spy);
    expect(() =>
      pool.emit('error', new Error('terminating connection due to administrator command')),
    ).not.toThrow();
    expect(spy).toHaveBeenCalledOnce();
  });

  it('default handler logs to console.error', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = make();
    pool.emit('error', new Error('boom'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  it('a terminated idle client is logged and the next query works', async () => {
    const errors: Error[] = [];
    const pool = make((e) => errors.push(e));
    const pid = (await pool.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
    await killer(pid);
    await vi.waitFor(() => expect(errors.length).toBe(1));
    expect((await pool.query('SELECT 1 AS x')).rows[0]!.x).toBe(1);
  });

  it('a query in progress still rejects', async () => {
    const pool = make(() => {});
    const client = await pool.connect();
    const pid = (await client.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
    const q = client.query('SELECT pg_sleep(30)');
    setTimeout(() => void killer(pid), 200);
    await expect(q).rejects.toMatchObject({ code: '57P01' });
    client.release(true);
  });
});
