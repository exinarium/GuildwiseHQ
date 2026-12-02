/**
 * Shared memory for a Postgres test service. Postgres keeps parallel-query dynamic shared memory in /dev/shm; Docker's
 * default of 64 MB is too small for parallel E2E workers ("could not resize shared memory segment"). See docs/RUNNER.md
 * "Local test services".
 */

/** The size the runner gives a Postgres container it creates (1 GiB). */
export const POSTGRES_SHM_BYTES = 1024 * 1024 * 1024;
/** Below this the doctor warns (512 MiB). */
export const MIN_POSTGRES_SHM_BYTES = 512 * 1024 * 1024;
/** On a runner-created test-service container: the loopback port the port bridge publishes it on. */
export const HOST_PORT_LABEL = 'guildwise.test-service.host-port';

const POSTGRES_NAMES = /^(postgres|postgresql|postgis|pgvector|timescaledb|timescaledb-ha)$/i;

/** True for a Postgres image reference (`postgres:18`, `postgis/postgis@sha256:...`, `bitnami/postgresql`, ...). */
export function isPostgresImage(image: string): boolean {
  let ref = image.trim();
  const at = ref.indexOf('@');
  if (at >= 0) ref = ref.slice(0, at);
  const last = ref.split('/').pop() ?? '';
  const colon = last.indexOf(':');
  const name = colon >= 0 ? last.slice(0, colon) : last;
  return POSTGRES_NAMES.test(name);
}
