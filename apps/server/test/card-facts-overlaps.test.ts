import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cardFactsRpc } from '../src/commands/card-facts.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ listen: false });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

type Overlap = { ref: string; title: string; paths: string[] };
const overlapsOf = async (cardId: string, ref?: string): Promise<Overlap[]> => {
  const [okay, body] = await cardFactsRpc(
    w.t.app.ctx,
    { card_id: cardId, workstation_id: null },
    ref ? { ref } : {},
  );
  expect(okay).toBe(true);
  return (body as { overlaps: Overlap[] }).overlaps;
};
const withPaths = async (paths: string[] | null) => {
  const card = await w.card();
  await q(
    `INSERT INTO card_diffs (card_id, sha, body, bytes, paths, created_at) VALUES ($1, 'abc', '', 0, $2::jsonb, now())`,
    [card.id, paths === null ? null : JSON.stringify(paths)],
  );
  return card;
};
// Cards of this suite share one project, so each test uses its own file names.

describe('aom card facts: overlaps', () => {
  it('two open cards that change the same file list each other with the shared path', async () => {
    const a = await withPaths(['t1/a.ts', 't1/b.ts']);
    const b = await withPaths(['t1/b.ts', 't1/c.ts']);
    expect(await overlapsOf(a.id)).toEqual([{ ref: b.ref, title: b.title, paths: ['t1/b.ts'] }]);
    expect(await overlapsOf(b.id)).toEqual([{ ref: a.ref, title: a.title, paths: ['t1/b.ts'] }]);
    // the facts of another card named by ref show that card's overlaps
    expect(await overlapsOf(a.id, b.ref)).toEqual([{ ref: a.ref, title: a.title, paths: ['t1/b.ts'] }]);
  });

  it('never lists closed, cancelled, landed, draft, worktree-sharing or other-project cards, nor itself', async () => {
    const me = await withPaths(['t2/x.ts']);
    const done = await withPaths(['t2/x.ts']);
    const cancelled = await withPaths(['t2/x.ts']);
    const landed = await withPaths(['t2/x.ts']);
    const draft = await withPaths(['t2/x.ts']);
    const sharing = await withPaths(['t2/x.ts']);
    const other = await withPaths(['t2/x.ts']);
    const open = await withPaths(['t2/x.ts']);
    await q(`UPDATE cards SET status='done' WHERE id=$1`, [done.id]);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [cancelled.id]);
    await q(`UPDATE cards SET merged_into_working_at=now() WHERE id=$1`, [landed.id]);
    await q(`UPDATE cards SET status='draft' WHERE id=$1`, [draft.id]);
    await q(`UPDATE cards SET worktree_card_id=$2 WHERE id=$1`, [sharing.id, me.id]);
    const project2 = (
      await q(
        `INSERT INTO projects (id, org_id, key, name, workflow_key, created_at)
         SELECT gen_random_uuid(), org_id, 'OTH', 'Other', workflow_key, now() FROM projects WHERE id=$1
         RETURNING id`,
        [w.projectId],
      )
    )[0] as { id: string };
    await q(`UPDATE cards SET project_id=$2 WHERE id=$1`, [other.id, project2.id]);
    expect((await overlapsOf(me.id)).map((o) => o.ref)).toEqual([open.ref]);
  });

  it('lists at most 5 cards and 10 paths, most shared files first, then card number, the same on every call', async () => {
    const many = Array.from({ length: 15 }, (_, i) => `t3/f${String(i).padStart(2, '0')}.ts`);
    const me = await withPaths(many);
    const counts = [3, 1, 15, 3, 2, 1, 2];
    const others = [];
    for (const n of counts) others.push(await withPaths(many.slice(0, n)));
    const first = await overlapsOf(me.id);
    expect(first.map((o) => o.ref)).toEqual(
      [others[2], others[0], others[3], others[4], others[6]].map((c) => (c as { ref: string }).ref),
    );
    expect(first[0]?.paths).toEqual(many.slice(0, 10));
    expect(first[1]?.paths).toEqual(many.slice(0, 3));
    expect(await overlapsOf(me.id)).toEqual(first);
  });

  it('is [] without an overlap, without a build or with no recorded paths', async () => {
    const alone = await withPaths(['t4/only.ts']);
    expect(await overlapsOf(alone.id)).toEqual([]);
    const noBuild = await w.card();
    expect(await overlapsOf(noBuild.id)).toEqual([]);
    const nullPaths = await withPaths(null);
    expect(await overlapsOf(nullPaths.id)).toEqual([]);
  });
});
