import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, graduate, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let shiftId: string;
let adaId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await w.hire('Bea', 'builder', 'junior', { model: 'sonnet' });
  adaId = await appoint(w, 'Ada');
  await graduate(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
  // The default (Hands-on) recommends; the cases below run as at Check-ins and Hands-off, where the involvement row decides.
  await setMode('card.order', 'decide');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const result = (resp: any) => {
  expect(resp.ok, JSON.stringify(resp)).toBe(true);
  return resp.result;
};
const setMode = async (cls: string, mode: string) => {
  const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
  pol.classes[cls].mode = mode;
  await ok(owner('PUT', '/api/ceo/policy', { policy: pol }));
};
const waitsFor = async (cardId: string) =>
  (await q('SELECT depends_on_card_id AS id FROM card_dependencies WHERE card_id=$1', [cardId])).map(
    (d) => d.id as string,
  );
const thread = (cardId: string) =>
  q(
    `SELECT body, author_kind, author_agent_id FROM thread_messages WHERE thread_id=$1 AND body LIKE '%set the order%' ORDER BY created_at`,
    [cardId],
  );
let key = 0;
const order = async (name: string, params: Record<string, unknown>) =>
  result(await act(r, shiftId, name as never, params, { key: `order-${++key}` }));

describe('Ada sets, changes and removes the order between cards', () => {
  it('recommends at the default (Hands-on) and writes nothing', async () => {
    await setMode('card.order', 'recommend');
    try {
      const a = await w.card({ title: 'Default A' });
      const b = await w.card({ title: 'Default B' });
      expect((await order('depend-add', { card: a.ref, on: b.ref })).status).toBe('recommended');
      expect(await waitsFor(a.id)).toEqual([]);
    } finally {
      await setMode('card.order', 'decide');
    }
  });

  it('adds, changes and removes an order; both threads, the panel and the blocked verdict follow, with Ada as author', async () => {
    const a = await w.card({ title: 'Waiting card' });
    const b = await w.card({ title: 'First prerequisite' });
    const c = await w.card({ title: 'Second prerequisite' });

    const add = await order('depend-add', { card: a.ref, on: b.ref });
    expect(add.status, JSON.stringify(add)).toBe('executed');
    expect(await waitsFor(a.id)).toEqual([b.id]);
    const row = (
      await q('SELECT added_by_kind, added_by_id, added_at FROM card_dependencies WHERE card_id=$1', [a.id])
    )[0]!;
    expect(row).toMatchObject({ added_by_kind: 'agent', added_by_id: adaId });
    expect(row.added_at).not.toBeNull();
    // both threads carry the note, with Ada as author
    for (const id of [a.id, b.id]) {
      const notes = await thread(id);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ author_kind: 'agent', author_agent_id: adaId });
    }
    expect((await thread(a.id))[0]!.body).toContain(`${a.ref} waits for ${b.ref}`);
    // the panel (card DTO) says who set it
    const dto = await ok<any>(owner('GET', `/api/cards/${a.id}`));
    expect(dto.card.dependencies[0]).toMatchObject({ ref: b.ref, addedBy: { kind: 'agent', name: 'Ada' } });
    // the board's verdict: blocked by the prerequisite
    expect(dto.workability).toMatchObject({ ok: false, level: 'blocked', waitsFor: [b.ref] });

    const change = await order('depend-change', { card: a.ref, from: b.ref, to: c.ref });
    expect(change.status).toBe('executed');
    expect(await waitsFor(a.id)).toEqual([c.id]);
    expect((await thread(a.id)).at(-1)!.body).toContain(`now waits for ${c.ref}`);
    expect((await thread(c.id))[0]).toMatchObject({ author_agent_id: adaId });
    expect((await thread(b.id)).at(-1)!.body).toContain('no longer waits for this card');

    const remove = await order('depend-remove', { card: a.ref, on: c.ref });
    expect(remove.status).toBe('executed');
    expect(await waitsFor(a.id)).toEqual([]);
    const after = await ok<any>(owner('GET', `/api/cards/${a.id}`));
    expect(after.workability?.waitsFor).toBeUndefined();
  });

  it('refuses a card that waits for itself, a cycle (with the path), and orders that do not exist', async () => {
    const a = await w.card({ title: 'Cycle A' });
    const b = await w.card({ title: 'Cycle B' });
    const c = await w.card({ title: 'Cycle C' });
    expect((await order('depend-add', { card: a.ref, on: a.ref })).status).toBe('refused');
    await order('depend-add', { card: a.ref, on: b.ref });
    await order('depend-add', { card: b.ref, on: c.ref });
    const cyc = await order('depend-add', { card: c.ref, on: a.ref });
    expect(cyc.status).toBe('refused');
    expect(JSON.stringify(cyc)).toContain(`${a.ref} -> ${b.ref} -> ${c.ref}`);
    expect(JSON.stringify(cyc)).toMatch(/cycle/);
    expect(await waitsFor(c.id)).toEqual([]);
    expect((await order('depend-add', { card: a.ref, on: b.ref })).status).toBe('refused'); // already
    expect((await order('depend-remove', { card: c.ref, on: a.ref })).status).toBe('refused'); // not there
    expect((await order('depend-add', { card: a.ref, on: 'NOPE-9' })).status).toBe('refused');
    // the owner's own edit follows the same rules
    const patch = await owner('PATCH', `/api/cards/${c.id}`, { dependencies: [a.id] });
    expect(patch.status).toBe(400);
    expect(JSON.stringify(patch.body)).toMatch(/cycle/);
  });

  it('undoes a change, and refuses an undo that is stale', async () => {
    const a = await w.card({ title: 'Undo A' });
    const b = await w.card({ title: 'Undo B' });
    const c = await w.card({ title: 'Undo C' });
    const add = await order('depend-add', { card: a.ref, on: b.ref });
    await ok(owner('POST', `/api/ceo/actions/${add.actionId}/undo`));
    expect(await waitsFor(a.id)).toEqual([]);
    // a second card: two orders after the first, so the undo of the first is stale
    const d = await w.card({ title: 'Undo D' });
    const add2 = await order('depend-add', { card: d.ref, on: b.ref });
    expect(add2.status).toBe('executed');
    await order('depend-add', { card: d.ref, on: c.ref });
    const stale = await owner('POST', `/api/ceo/actions/${add2.actionId}/undo`);
    expect(stale.status).toBe(409);
    expect((await waitsFor(d.id)).sort()).toEqual([b.id, c.id].sort());
  });

  it('files several cards with an order, by position and by existing ref, together', async () => {
    const existing = await w.card({ title: 'Already there' });
    const before = Number((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n);
    const res = await order('draft-cards', {
      project: 'TOY',
      cards: [
        { title: 'Batch one', text: 'First card of the batch' },
        { title: 'Batch two', text: 'Second card of the batch', dependsOn: [1] },
        { title: 'Batch three', text: 'Third card of the batch', dependsOn: [2, existing.ref] },
      ],
    });
    expect(res.status, JSON.stringify(res)).toBe('executed');
    const refs: string[] = res.result.refs;
    expect(refs).toHaveLength(3);
    expect(Number((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n)).toBe(before + 3);
    const ids = (await q('SELECT id, ref FROM cards WHERE ref = ANY($1) ORDER BY number', [refs])).map(
      (c) => c.id as string,
    );
    expect(await waitsFor(ids[0]!)).toEqual([]);
    expect(await waitsFor(ids[1]!)).toEqual([ids[0]]);
    expect((await waitsFor(ids[2]!)).sort()).toEqual([ids[1]!, existing.id].sort());
    // the existing card's thread says that a new card waits for it, by Ada
    expect((await thread(existing.id))[0]).toMatchObject({ author_agent_id: adaId });
  });

  it('creates nothing when the batch order is wrong: a cycle, itself, a position out of range, an unknown ref', async () => {
    const before = Number((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n);
    const card = (n: string, dependsOn: Array<number | string>) => ({
      title: `Bad batch ${n}`,
      text: `Card ${n} of a bad batch`,
      dependsOn,
    });
    for (const cards of [
      [card('1', [2]), card('2', [1])],
      [card('1', [1])],
      [card('1', []), card('2', [7])],
      [card('1', []), card('2', ['NOPE-99'])],
    ]) {
      const res = await order('draft-cards', { project: 'TOY', cards });
      expect(res.status, JSON.stringify(res)).toBe('refused');
    }
    expect(Number((await q('SELECT count(*)::int AS n FROM cards'))[0]!.n)).toBe(before);
  });

  it('a batch without an order is created as before', async () => {
    const res = await order('draft-cards', {
      project: 'TOY',
      cards: [{ title: 'Plain batch', text: 'Just one card without any order' }],
    });
    expect(res.status).toBe('executed');
    expect(res.result.orders).toBeUndefined();
  });

  it('is gated by the policy class: never refuses the actions and a batch with an order, not a batch without', async () => {
    await setMode('card.order', 'never');
    try {
      const a = await w.card({ title: 'Gated A' });
      const b = await w.card({ title: 'Gated B' });
      expect((await order('depend-add', { card: a.ref, on: b.ref })).status).toBe('refused');
      expect(await waitsFor(a.id)).toEqual([]);
      const withOrder = await order('draft-cards', {
        project: 'TOY',
        cards: [
          { title: 'Gated batch one', text: 'First of a gated batch' },
          { title: 'Gated batch two', text: 'Second of a gated batch', dependsOn: [1] },
        ],
      });
      expect(withOrder.status).toBe('refused');
      const without = await order('draft-cards', {
        project: 'TOY',
        cards: [{ title: 'Gated plain', text: 'A batch without any order' }],
      });
      expect(without.status).toBe('executed');
    } finally {
      await setMode('card.order', 'decide');
    }
  });

  it('a recommend setting turns the call into a recommendation and writes nothing', async () => {
    await setMode('card.order', 'recommend');
    try {
      const a = await w.card({ title: 'Rec A' });
      const b = await w.card({ title: 'Rec B' });
      const rec = await order('depend-add', { card: a.ref, on: b.ref });
      expect(rec.status).toBe('recommended');
      expect(await waitsFor(a.id)).toEqual([]);
    } finally {
      await setMode('card.order', 'decide');
    }
  });
});

describe("the kind of an order in Ada's actions, and its undo", () => {
  const kinds = async (cardId: string) =>
    Object.fromEntries(
      (
        await q('SELECT depends_on_card_id AS id, kind FROM card_dependencies WHERE card_id=$1', [cardId])
      ).map((d) => [d.id as string, d.kind as string]),
    );

  it('depend-add writes the kind it is given, and needs the code without one', async () => {
    const a = await w.card({ title: 'Kind add A' });
    const b = await w.card({ title: 'Kind add B' });
    const c = await w.card({ title: 'Kind add C' });
    const add = await order('depend-add', { card: a.ref, on: b.ref, kind: 'order' });
    expect(add.status, JSON.stringify(add)).toBe('executed');
    expect(add.message).toContain(`lands after ${b.ref}`);
    expect((await order('depend-add', { card: a.ref, on: c.ref })).status).toBe('executed');
    expect(await kinds(a.id)).toEqual({ [b.id]: 'order', [c.id]: 'code' });
    // an order that is already there is refused with the way to change its kind
    const again = await order('depend-add', { card: a.ref, on: c.ref, kind: 'order' });
    expect(again.status).toBe('refused');
    expect(JSON.stringify(again)).toContain(`depend-change --on ${c.ref} --kind order`);
  });

  it('depend-change --from/--to gives the new order its kind; --on --kind changes the kind of an existing order', async () => {
    const a = await w.card({ title: 'Kind change A' });
    const b = await w.card({ title: 'Kind change B' });
    const c = await w.card({ title: 'Kind change C' });
    await order('depend-add', { card: a.ref, on: b.ref });
    expect(
      (await order('depend-change', { card: a.ref, from: b.ref, to: c.ref, kind: 'order' })).status,
    ).toBe('executed');
    expect(await kinds(a.id)).toEqual({ [c.id]: 'order' });
    const flip = await order('depend-change', { card: a.ref, on: c.ref, kind: 'code' });
    expect(flip.status, JSON.stringify(flip)).toBe('executed');
    expect(await kinds(a.id)).toEqual({ [c.id]: 'code' });
    expect((await thread(a.id)).at(-1)!.body).toContain("is now 'needs the code'");
    // refused: the same kind, and an order the card does not have
    expect((await order('depend-change', { card: a.ref, on: c.ref, kind: 'code' })).status).toBe('refused');
    expect((await order('depend-change', { card: a.ref, on: b.ref, kind: 'order' })).status).toBe('refused');
    expect(await kinds(a.id)).toEqual({ [c.id]: 'code' });
  });

  it("the undo of a removed 'only the order' order brings it back with its kind", async () => {
    const a = await w.card({ title: 'Undo kind A' });
    const b = await w.card({ title: 'Undo kind B' });
    await order('depend-add', { card: a.ref, on: b.ref, kind: 'order' });
    const remove = await order('depend-remove', { card: a.ref, on: b.ref });
    expect(await kinds(a.id)).toEqual({});
    await ok(owner('POST', `/api/ceo/actions/${remove.actionId}/undo`));
    expect(await kinds(a.id)).toEqual({ [b.id]: 'order' });
  });

  it('the undo of a kind change puts the old kind back, and is refused when the kind changed since', async () => {
    const a = await w.card({ title: 'Undo flip A' });
    const b = await w.card({ title: 'Undo flip B' });
    await order('depend-add', { card: a.ref, on: b.ref });
    const flip = await order('depend-change', { card: a.ref, on: b.ref, kind: 'order' });
    await ok(owner('POST', `/api/ceo/actions/${flip.actionId}/undo`));
    expect(await kinds(a.id)).toEqual({ [b.id]: 'code' });

    const flip2 = await order('depend-change', { card: a.ref, on: b.ref, kind: 'order' });
    // the owner changes the kind back by hand: the set is the same, the kind is not
    await q(`UPDATE card_dependencies SET kind='code' WHERE card_id=$1`, [a.id]);
    const stale = await owner('POST', `/api/ceo/actions/${flip2.actionId}/undo`);
    expect(stale.status).toBe(409);
  });

  it('an undo recorded without kinds still restores the set', async () => {
    const a = await w.card({ title: 'Old undo A' });
    const b = await w.card({ title: 'Old undo B' });
    const add = await order('depend-add', { card: a.ref, on: b.ref, kind: 'order' });
    // an undo record written before the kinds existed
    await q(
      `UPDATE ceo_actions SET inverse = jsonb_set(jsonb_set(inverse, '{params}', (inverse->'params') - 'kinds'),
         '{preconditions}', (inverse->'preconditions') - 'kinds') WHERE id=$1`,
      [add.actionId],
    );
    await ok(owner('POST', `/api/ceo/actions/${add.actionId}/undo`));
    expect(await kinds(a.id)).toEqual({});
  });

  it('draft-cards takes { on, kind } items; a bare position or ref needs the code', async () => {
    const existing = await w.card({ title: 'Kind batch existing' });
    // the earlier batches of this file count against Ada's per-subject daily limit: age them out
    await q(
      `UPDATE ceo_actions SET created_at = created_at - interval '2 days' WHERE action = 'draft-cards'`,
    );
    const res = await order('draft-cards', {
      project: 'TOY',
      cards: [
        { title: 'Kind batch one', text: 'First card of the batch' },
        {
          title: 'Kind batch two',
          text: 'Second card of the batch',
          dependsOn: [{ on: 1, kind: 'order' }, existing.ref],
        },
      ],
    });
    expect(res.status, JSON.stringify(res)).toBe('executed');
    const ids = (await q('SELECT id FROM cards WHERE ref = ANY($1) ORDER BY number', [res.result.refs])).map(
      (c) => c.id as string,
    );
    expect(await kinds(ids[1]!)).toEqual({ [ids[0]!]: 'order', [existing.id]: 'code' });
    expect(JSON.stringify(res.result.orders)).toContain('lands after');
  });
});
