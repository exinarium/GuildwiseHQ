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

export type HeldErrorLog = (site: string, err: Error & { code?: string }) => void;

const defaultHeldLog: HeldErrorLog = (site, err) =>
  console.error(
    `postgres: held connection for ${site} failed: ${err.code ? `${err.code} ` : ''}${err.message}`,
  );

/**
 * pool.connect() for a client held across several queries or for a lock. Use this instead of pool.connect() for any
 * such checkout. pg-pool takes its idle 'error' listener off a checked-out client, so a backend that ends between two
 * queries would emit an unhandled 'error' and crash the process. This keeps a listener on the client until release:
 * it logs the first error once (the socket end emits a second one), never rethrows, and release() then hands the error
 * to the pool so the broken client is discarded. The next query on the client rejects, so the caller fails through its
 * normal path.
 */
export async function connectHeld(
  pool: pg.Pool,
  site: string,
  log: HeldErrorLog = defaultHeldLog,
): Promise<pg.PoolClient> {
  const client = await pool.connect();
  // a stand-in pool (tests) may hand out a plain object that cannot emit; there is nothing to listen to then
  if (typeof client.on !== 'function') return client;
  let failure: Error | undefined;
  const onError = (err: Error) => {
    if (failure) return;
    failure = err;
    try {
      log(site, err);
    } catch {
      // a failing logger must not turn back into an unhandled error
    }
  };
  client.on('error', onError);
  // pg-pool assigns a fresh release() on every checkout, so this override never outlives the checkout.
  const poolRelease = client.release;
  client.release = (err?: Error | boolean) => {
    client.removeListener('error', onError);
    poolRelease(err ?? failure);
  };
  return client;
}
