import pg from 'pg';

// bigint (int8) -> string; callers convert where they need numbers. numeric -> number is not needed.
pg.types.setTypeParser(20, (v) => v);

export type Pool = pg.Pool;

export type IdleErrorLog = (err: Error) => void;

const defaultIdleLog: IdleErrorLog = (err) =>
  console.error(`postgres: an idle pooled connection failed: ${err.message}`);

export function createPool(
  connectionString: string,
  max = 20,
  onIdleError: IdleErrorLog = defaultIdleLog,
): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // pg emits 'error' only for an idle client (and removes it itself): without a listener it would crash the process.
  // A query in progress still rejects to its caller.
  pool.on('error', (err) => onIdleError(err));
  return pool;
}
