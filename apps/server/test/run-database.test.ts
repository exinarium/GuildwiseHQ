import { createServer } from 'node:net';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  adminUrl,
  createRunDatabase,
  dropRunDatabase,
  e2eDatabaseName,
  freeLoopbackPortSync,
  quoteIdent,
  RUN_MARK,
  staleRunDatabases,
  sweepStaleRunDatabases,
  withAdmin,
} from './helpers/run-database.ts';

const url = process.env.DATABASE_URL ?? '';
const uniq = Math.random().toString(36).slice(2, 8);
const names = [`aom_e2e_t${uniq}a`, `aom_e2e_t${uniq}b`, `aom_e2e_t${uniq}c`, `aom_e2e_t${uniq}d`];
const NOW = Date.parse('2026-01-02T00:00:00Z');
const mark = (iso: string) => `${RUN_MARK}${iso}`;

afterAll(async () => {
  for (const n of names) await dropRunDatabase(url, n);
});

describe('e2eDatabaseName', () => {
  it('uses a valid run id', () => {
    expect(e2eDatabaseName({ runId: 'c1234abcd', root: '/x' })).toEqual({
      name: 'aom_e2e_c1234abcd',
      source: 'run id',
    });
  });
  it('falls back to the worktree for a missing or invalid id', () => {
    const a = e2eDatabaseName({ root: '/work/a' });
    expect(a.source).toBe('worktree');
    expect(a.name).toMatch(/^aom_e2e_w[0-9a-f]{12}$/);
    expect(e2eDatabaseName({ runId: 'Bad;Id', root: '/work/a' })).toEqual(a);
    expect(e2eDatabaseName({ root: '/work/a' })).toEqual(a);
    expect(e2eDatabaseName({ root: '/work/b' }).name).not.toBe(a.name);
  });
  it('stays a short plain identifier', () => {
    const n = e2eDatabaseName({ runId: 'a'.repeat(40), root: '/x' }).name;
    expect(n.length).toBeLessThanOrEqual(63);
    expect(n).toMatch(/^aom_e2e_[a-z0-9]+$/);
  });
});

describe('staleRunDatabases', () => {
  const o = { pattern: /^aom_e2e_[a-z0-9]+$/, keep: 'aom_e2e_own', now: NOW };
  it('selects only marked, old, matching, not-own databases', () => {
    const rows = [
      { datname: 'aom_e2e_old', description: mark('2025-12-01T00:00:00Z') },
      { datname: 'aom_e2e_fresh', description: mark('2026-01-01T23:00:00Z') },
      { datname: 'aom_e2e_own', description: mark('2025-12-01T00:00:00Z') },
      { datname: 'aom_e2e', description: mark('2025-12-01T00:00:00Z') },
      { datname: 'aom_test_x', description: mark('2025-12-01T00:00:00Z') },
      { datname: 'aom_e2e_bad', description: mark('not a time') },
      { datname: 'aom_e2e_manual', description: 'made by hand' },
    ];
    expect(staleRunDatabases(rows, o)).toEqual(['aom_e2e_old']);
  });
});

describe('quoteIdent / adminUrl', () => {
  it('quotes', () => expect(quoteIdent('a"b')).toBe('"a""b"'));
  it('points at postgres', () => expect(adminUrl('postgres://u:p@h:1/x')).toContain('/postgres'));
});

describe('against the test Postgres', () => {
  const comment = (c: pg.Client, n: string) =>
    c.query<{ d: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS d FROM pg_database WHERE datname = $1`,
      [n],
    );
  const exists = async (c: pg.Client, n: string) =>
    (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [n])).rowCount === 1;

  it('creates and marks, replaces a marked leftover, refuses an unmarked one', async () => {
    await withAdmin(url, async (c) => {
      const [a, b] = names as [string, string];
      expect(await createRunDatabase(c, a, { replaceMarked: true })).toBe(true);
      expect((await comment(c, a)).rows[0]?.d?.startsWith(RUN_MARK)).toBe(true);
      expect(await createRunDatabase(c, a, { replaceMarked: true })).toBe(true);
      expect(await createRunDatabase(c, a, { replaceMarked: false })).toBe(false);
      await c.query(`CREATE DATABASE ${quoteIdent(b)}`);
      await expect(createRunDatabase(c, b, { replaceMarked: true })).rejects.toThrow(
        /not created by the test harness/,
      );
      expect(await exists(c, b)).toBe(true);
      await expect(createRunDatabase(c, 'Bad Name', { replaceMarked: true })).rejects.toThrow(
        /plain identifier/,
      );
    });
  });

  it('sweeps marked old databases only', async () => {
    await withAdmin(url, async (c) => {
      const [, b, cc, d] = names as [string, string, string, string];
      await c.query(`CREATE DATABASE ${quoteIdent(cc)}`);
      await c.query(`CREATE DATABASE ${quoteIdent(d)}`);
      await c.query(`COMMENT ON DATABASE ${quoteIdent(cc)} IS '${mark('2000-01-01T00:00:00Z')}'`);
      await c.query(`COMMENT ON DATABASE ${quoteIdent(d)} IS '${mark(new Date().toISOString())}'`);
      const dropped = await sweepStaleRunDatabases(c, {
        pattern: new RegExp(`^aom_e2e_t${uniq}[a-z]$`),
        keep: 'none',
      });
      expect(dropped).toEqual([cc]);
      expect(await exists(c, cc)).toBe(false);
      expect(await exists(c, d)).toBe(true);
      expect(await exists(c, b)).toBe(true);
    });
  });
});

describe('freeLoopbackPortSync', () => {
  it('returns a port that can be bound', async () => {
    const port = freeLoopbackPortSync();
    expect(port).toBeGreaterThan(0);
    await new Promise<void>((res, rej) => {
      const s = createServer();
      s.once('error', rej);
      s.listen(port, '127.0.0.1', () => s.close(() => res()));
    });
  });
});
