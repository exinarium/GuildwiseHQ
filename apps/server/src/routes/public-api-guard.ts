import { PUBLIC_API_WRITE_METHODS } from '@aom/shared';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { operationRoutes, PUBLIC_API_WRITE_MARK, WriteRouteError } from './public-api-write.ts';

/**
 * Every write under `/api/v1/` goes through `registerWrite` (idempotency key, never-list). Two frozen lists are the
 * only exceptions: the Blog agent API (its own `gwk_` keys, unchanged) and the key writes that predate the pipeline,
 * each tagged with the change that moves it onto `registerWrite`. These lists may only shrink.
 */

export const BLOG_V1_WRITE_ROUTES: readonly string[] = Object.freeze([
  'POST /api/v1/blog/posts',
  'PATCH /api/v1/blog/posts/:slug',
  'POST /api/v1/blog/posts/:slug/publish',
  'POST /api/v1/blog/posts/:slug/share',
]);

export const KEY_WRITES_PENDING_PIPELINE: Readonly<Record<string, string>> = Object.freeze({});

const methodsOf = (r: RouteOptions): string[] =>
  (Array.isArray(r.method) ? r.method : [r.method]).map((m) => String(m).toUpperCase());

/** The `/api/v1` areas served by their own keys, outside `PUBLIC_API_OPERATIONS`. */
const OWN_KEY_AREAS = ['/api/v1/blog/', '/api/v1/social/'];

/**
 * Throws when a route is an `/api/v1` write that skips the pipeline, or an org-key route with no row in
 * `PUBLIC_API_OPERATIONS` (the table is the only list of key routes, scopes and OpenAPI operations).
 */
export function checkApiV1Route(r: Pick<RouteOptions, 'method' | 'url' | 'config'>): void {
  if (!r.url.startsWith('/api/v1/')) return;
  const marked = Boolean((r.config as Record<string, unknown> | undefined)?.[PUBLIC_API_WRITE_MARK]);
  for (const m of methodsOf(r as RouteOptions)) {
    if (!PUBLIC_API_WRITE_METHODS.has(m) || marked) continue;
    const id = `${m} ${r.url}`;
    if (BLOG_V1_WRITE_ROUTES.includes(id) || Object.hasOwn(KEY_WRITES_PENDING_PIPELINE, id)) continue;
    throw new WriteRouteError(`${id} must be registered with registerWrite and declare an action`);
  }
  if (!marked && !OWN_KEY_AREAS.some((a) => r.url.startsWith(a))) {
    const rows = operationRoutes();
    for (const m of methodsOf(r as RouteOptions)) {
      if (m === 'HEAD' || rows.has(`${m} ${r.url}`)) continue;
      throw new WriteRouteError(`${m} ${r.url} has no row in PUBLIC_API_OPERATIONS`);
    }
  }
}

/** Installed before any route plugin is registered, so it sees every route. */
export function guardApiV1Writes(app: FastifyInstance): void {
  app.addHook('onRoute', (r) => checkApiV1Route(r));
}
