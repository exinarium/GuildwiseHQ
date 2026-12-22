import { PUBLIC_API_WRITE_METHODS } from '@aom/shared';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { PUBLIC_API_WRITE_MARK, WriteRouteError } from './public-api-write.ts';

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

export const KEY_WRITES_PENDING_PIPELINE: Readonly<Record<string, string>> = Object.freeze({
  'POST /api/v1/cards/:card/comments': 'API-4b',
  'POST /api/v1/projects/:projectId/backlog': 'API-4c',
  'POST /api/v1/desk/:itemId/answer': 'API-4c',
  'POST /api/v1/desk/:itemId/resolve': 'API-4c',
  'POST /api/v1/desk/:itemId/dismiss': 'API-4c',
});

const methodsOf = (r: RouteOptions): string[] =>
  (Array.isArray(r.method) ? r.method : [r.method]).map((m) => String(m).toUpperCase());

/** Throws when a route is an `/api/v1` write that skips the pipeline. */
export function checkApiV1Route(r: Pick<RouteOptions, 'method' | 'url' | 'config'>): void {
  if (!r.url.startsWith('/api/v1/')) return;
  const marked = Boolean((r.config as Record<string, unknown> | undefined)?.[PUBLIC_API_WRITE_MARK]);
  for (const m of methodsOf(r as RouteOptions)) {
    if (!PUBLIC_API_WRITE_METHODS.has(m) || marked) continue;
    const id = `${m} ${r.url}`;
    if (BLOG_V1_WRITE_ROUTES.includes(id) || Object.hasOwn(KEY_WRITES_PENDING_PIPELINE, id)) continue;
    throw new WriteRouteError(`${id} must be registered with registerWrite and declare an action`);
  }
}

/** Installed before any route plugin is registered, so it sees every route. */
export function guardApiV1Writes(app: FastifyInstance): void {
  app.addHook('onRoute', (r) => checkApiV1Route(r));
}
