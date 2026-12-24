import { type DeskActor, streamId } from '@aom/shared';
import { orgScope, projectScope } from '../commands/common.ts';
import { actorOf, systemBy } from '../commands/phase-events.ts';
import { type Queryable, type Row, rows } from '../db/sql.ts';
import type { AppendInput } from '../eventstore/types.ts';

const itemScope = (item: Row) =>
  item.project_id ? projectScope(item.org_id, item.project_id) : orgScope(item.org_id);

/** `DeskItemTriaged released` for every listed item that is still held: the owner sees it unchanged. */
export async function releaseHeldEvents(
  db: Queryable,
  ids: string[],
  note: string,
  by: DeskActor = systemBy,
): Promise<AppendInput[]> {
  if (ids.length === 0) return [];
  const held = await rows(
    db,
    `SELECT * FROM desk_items WHERE id = ANY($1::uuid[]) AND triage='pending' AND status='open'`,
    [ids],
  );
  return held.map((item) => ({
    streamId: streamId.desk(item.id),
    event: { type: 'DeskItemTriaged', payload: { deskItemId: item.id, outcome: 'released', note, by } },
    actor: actorOf(by),
    scope: itemScope(item),
  }));
}
