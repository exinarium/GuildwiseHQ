import { randomUUID } from 'node:crypto';
import type { World } from './world.ts';

/** Mints an organization API key (`gwo_...`) for the world's project, as the owner does in the app. */
export async function mintOrgKey(
  w: World,
  scopes: string[],
  opts: { name?: string; projectIds?: string[]; cardAccess?: 'all' | 'own' } = {},
): Promise<{ key: { id: string; name: string }; secret: string }> {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: {
      name: opts.name ?? `k-${randomUUID().slice(0, 8)}`,
      scopes,
      projectIds: opts.projectIds ?? [w.projectId],
      ...(opts.cardAccess ? { cardAccess: opts.cardAccess } : {}),
    },
  });
  if (r.status !== 201) throw new Error(`key mint failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { key: { id: string; name: string }; secret: string };
}
