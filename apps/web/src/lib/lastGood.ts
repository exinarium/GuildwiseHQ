import { ApiError } from '../api/client.ts';

/** The session ended (401): the sign-in flow takes over, so no stale data is kept on screen. */
export const isSessionEnded = (e: unknown): boolean => e instanceof ApiError && e.status === 401;

/**
 * The data of a query's last good fetch, also while a later refresh has failed (the query keeps it), so a page where
 * the owner types keeps showing it with the error above. Undefined when there never was a good fetch, or when the
 * refresh failed because the session ended: the page then shows the error as before.
 */
export function lastGood<T>(q: { data: T | undefined; error: unknown }): T | undefined {
  return isSessionEnded(q.error) ? undefined : q.data;
}
