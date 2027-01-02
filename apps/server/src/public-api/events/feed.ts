import {
  type ApiScope,
  dedupeKeyOf,
  deskLevelOf,
  familyOf,
  type KeyDeskFacts,
  keyMayCloseDeskItem,
  MAPPED_INTERNAL_TYPES,
  type MapLookup,
  matchesTypes,
  ORG_LEVEL_INTERNAL_TYPES,
  operatorName,
  PUBLIC_EVENT_FAMILIES,
  type PublicActor,
  type PublicEvent,
  toPublicEvent,
} from '@aom/shared';
import { type Queryable, type Row, rows } from '../../db/sql.ts';
import { dismissOnlyCloses } from '../../queries/desk.ts';

/** What the feed needs of a key: the landed `OrgKeyAuth` fields, or the same read from `org_api_keys`. */
export interface FeedKey {
  orgId: string;
  projectIds: string[];
  operatorUserId: string;
  effectiveScopes: ApiScope[];
}
export interface FeedFilter {
  types?: readonly string[];
  projectIds?: readonly string[];
}
export interface FeedPage {
  events: PublicEvent[];
  /** Every event up to this seq was looked at (matched or not). */
  scannedTo: number;
  more: boolean;
}

const ids = (v: Iterable<unknown>): string[] => [
  ...new Set([...v].filter((x): x is string => typeof x === 'string')),
];

/**
 * The one visibility rule for replay, stream and webhooks: the events after `afterSeq` that the key's operator may see
 * (member of the project, project inside the key), in the families the key's scopes cover, as thin public events.
 * Org-level events are only Ada's, and only for a key with `ada:read`; org-level Desk items are never sent.
 */
export async function visiblePublicEvents(
  db: Queryable,
  key: FeedKey,
  afterSeq: number,
  limit: number,
  filter: FeedFilter = {},
): Promise<FeedPage> {
  const head = Number((await rows(db, 'SELECT COALESCE(max(seq),0)::bigint AS m FROM events'))[0]?.m ?? 0);
  const scopes = new Set(key.effectiveScopes);
  const visible = ids(
    (
      await rows(
        db,
        `SELECT project_id FROM project_members WHERE user_id=$1 AND status='active' AND project_id = ANY($2::uuid[])`,
        [key.operatorUserId, key.projectIds],
      )
    ).map((r) => r.project_id),
  );
  const wanted = filter.projectIds?.length ? visible.filter((p) => filter.projectIds?.includes(p)) : visible;
  const ada = scopes.has(PUBLIC_EVENT_FAMILIES.ada) && !filter.projectIds?.length;
  const found = await rows(
    db,
    `SELECT seq, type, payload, org_id, project_id, created_at, actor_kind, actor_id FROM events
      WHERE seq > $1 AND type = ANY($2::text[]) AND org_id = $3
        AND ((audience = 'project' AND project_id = ANY($4::uuid[]))
          OR ($5::boolean AND audience = 'org' AND project_id IS NULL AND type = ANY($6::text[])))
      ORDER BY seq LIMIT $7`,
    [afterSeq, MAPPED_INTERNAL_TYPES, key.orgId, wanted, ada, ORG_LEVEL_INTERNAL_TYPES, limit + 1],
  );
  const more = found.length > limit;
  const page = found.slice(0, limit);
  const scannedTo = more ? Number(page[page.length - 1]?.seq ?? afterSeq) : Math.max(head, afterSeq);

  const lookup = await lookupsFor(db, key, page);
  const actors = await actorsFor(db, page);
  const out: PublicEvent[] = [];
  const seen = new Set<string>();
  for (const r of page) {
    const mapped = toPublicEvent({
      seq: Number(r.seq),
      type: r.type,
      payload: r.payload,
      orgId: r.org_id,
      projectId: r.project_id ?? null,
      createdAt: new Date(r.created_at),
      actor: String(r.type).startsWith('Ceo')
        ? { kind: 'ada', name: 'Ada' }
        : (actors.get(r.actor_id ?? r.actor_kind) ?? SYSTEM),
      lookup,
    });
    if (!mapped) continue;
    // An org-level event is only ever Ada's: org-level Desk items (DevOps, vault, this very notice) are never sent.
    if (mapped.projectId === null && familyOf(mapped.type) !== 'ada') continue;
    if (mapped.type === 'ada.report_posted') mapped.actor = { kind: 'ada', name: 'Ada' };
    if (!scopes.has(PUBLIC_EVENT_FAMILIES[familyOf(mapped.type) as keyof typeof PUBLIC_EVENT_FAMILIES]))
      continue;
    if (filter.types?.length && !matchesTypes(filter.types, mapped.type)) continue;
    const d = dedupeKeyOf(mapped);
    if (d) {
      if (seen.has(d)) continue;
      seen.add(d);
    }
    out.push(mapped);
  }
  return { events: out, scannedTo, more };
}

const SYSTEM: PublicActor = { kind: 'system', name: 'system' };

async function lookupsFor(db: Queryable, key: FeedKey, page: Array<Record<string, any>>): Promise<MapLookup> {
  const cardIds = ids(page.map((r) => r.payload?.cardId));
  const runIds = ids(page.filter((r) => String(r.type).startsWith('CiRun')).map((r) => r.payload?.runId));
  const deskIds = ids(page.map((r) => r.payload?.deskItemId));
  const cards = new Map(
    (cardIds.length
      ? await rows(db, 'SELECT id, ref, title, stage, status FROM cards WHERE id = ANY($1::uuid[])', [
          cardIds,
        ])
      : []
    ).map((c) => [c.id as string, { ref: c.ref, title: c.title, stage: c.stage, status: c.status }]),
  );
  const runs = new Map(
    (runIds.length
      ? await rows(db, 'SELECT id, repo_id, commit FROM ci_runs WHERE id = ANY($1::uuid[])', [runIds])
      : []
    ).map((c) => [c.id as string, { repoId: c.repo_id ?? null, commit: c.commit ?? null }]),
  );
  const desk = new Map(
    (deskIds.length
      ? await rows(db, 'SELECT id, kind, subkind, data FROM desk_items WHERE id = ANY($1::uuid[])', [deskIds])
      : []
    ).map((d) => {
      let level: string | null = null;
      try {
        level = deskLevelOf({
          kind: d.kind,
          subkind: d.subkind,
          data: d.data,
          dismissOnlyCloses: dismissOnlyCloses(d),
        }).level;
      } catch {
        level = null;
      }
      return [d.id as string, { level, keyMayAct: keyMayAct(d, key) }];
    }),
  );
  return { card: (id) => cards.get(id), run: (id) => runs.get(id), desk: (id) => desk.get(id) };
}

/** One batched lookup of who did it: an operator user is a key, an agent is named, the rest are people. */
async function actorsFor(db: Queryable, page: Array<Record<string, any>>): Promise<Map<string, PublicActor>> {
  const out = new Map<string, PublicActor>();
  const userIds = ids(page.filter((r) => r.actor_kind === 'user').map((r) => r.actor_id));
  const agentIds = ids(page.filter((r) => r.actor_kind === 'agent').map((r) => r.actor_id));
  if (userIds.length)
    // A key's operator is named `api-key:<key name>` in the Public API (never the web display name).
    for (const u of await rows(
      db,
      `SELECT u.id, u.kind, u.display_name, k.name AS key_name FROM users u
       LEFT JOIN org_api_keys k ON u.kind = 'operator' AND k.operator_user_id = u.id
       WHERE u.id = ANY($1::uuid[])`,
      [userIds],
    ))
      out.set(u.id, {
        kind: u.kind === 'operator' ? 'key' : 'person',
        name: String(u.kind === 'operator' && u.key_name ? operatorName(u.key_name) : u.display_name).slice(
          0,
          100,
        ),
      });
  if (agentIds.length)
    for (const a of await rows(db, 'SELECT id, name FROM agents WHERE id = ANY($1::uuid[])', [agentIds]))
      out.set(a.id, { kind: 'agent', name: String(a.name).slice(0, 100) });
  return out;
}

/** Whether the key may close the item: the facts are built as `deskRefusalForKey` builds them; a throw is `false`. */
function keyMayAct(row: Row, key: FeedKey): boolean {
  const facts: KeyDeskFacts = {
    kind: row.kind,
    subkind: row.subkind ?? null,
    data: row.data ?? null,
    dismissOnlyCloses: dismissOnlyCloses(row),
    ownerKeeps: () => true,
  };
  try {
    return keyMayCloseDeskItem(facts, new Set(key.effectiveScopes)) === null;
  } catch {
    return false;
  }
}
