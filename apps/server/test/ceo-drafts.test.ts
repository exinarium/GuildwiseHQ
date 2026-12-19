import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSnapshot } from '../src/ceo/snapshot.ts';
import { appoint, ceo, graduate, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let shift: string;
let orgId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
  await graduate(w);
  await wakeNow(w);
  shift = (await startCeoShift(w, r)).shiftId;
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const draft = async (title: string, projectId = w.projectId) => {
  const res = await w.t.req('POST', '/api/cards', {
    cookie: w.owner.cookie,
    body: { projectId, title, cardType: 'feature' },
  });
  expect(res.status).toBe(201);
  expect(res.body.card.status).toBe('draft');
  return res.body.card as { id: string; ref: string };
};
const snapshot = (section?: string) => buildSnapshot(w.t.app.ctx, orgId, section);
const section = (text: string, heading: string) => {
  const at = text.indexOf(heading);
  if (at < 0) return '';
  const end = text.indexOf('\n\n', at);
  return end < 0 ? text.slice(at) : text.slice(at, end);
};
const figures = (text: string) =>
  [...text.matchAll(/^(\S+) id=\S+ (queued=\d+ blocked=\d+ active=\d+ spend=\S+)/gm)].map(
    (m) => `${m[1]} ${m[2]}`,
  );
const search = async (query: string) =>
  String((await ceo(r, shift, { op: 'search', in: 'cards', q: query })).result.text);

describe('draft cards in the CEO snapshot', () => {
  let first: { id: string; ref: string };

  it('adds no draft block while there are no drafts', async () => {
    const text = await snapshot();
    expect(text).not.toContain('## Draft cards');
    expect(text).not.toContain('Draft card titles');
  });

  it('lists a draft, marked as a draft, apart from the cards needing attention', async () => {
    const before = await snapshot();
    first = await draft('Webhook deploy failure');
    const text = await snapshot();
    const block = section(text, '## Draft cards');
    expect(block).toContain(`${first.ref} DRAFT feature age=`);
    expect(text).toContain('Draft card titles');
    expect(text).toContain(`${first.ref}: Webhook deploy failure`);
    expect(section(text, '## Cards needing attention')).not.toContain(first.ref);
    expect(section(text, '## Cards needing attention')).toBe(section(before, '## Cards needing attention'));
  });

  it('drafts do not change the in-progress, cost or attention figures', async () => {
    const before = await snapshot();
    for (const t of ['Draft one', 'Draft two', 'Draft three']) await draft(t);
    const after = await snapshot();
    expect(figures(before).length).toBeGreaterThan(0);
    expect(figures(after)).toEqual(figures(before));
    expect(section(after, '## Cards needing attention')).toBe(section(before, '## Cards needing attention'));
    expect(section(after, '## HR recommendations')).toBe(section(before, '## HR recommendations'));
  });

  it('caps the list at the 10 newest drafts and counts the rest', async () => {
    const before = (await snapshot('cards')).length;
    const made: string[] = [];
    for (let i = 0; i < 14; i++) made.push((await draft(`Many drafts number ${i}`)).ref);
    const total = Number(
      (await q(`SELECT count(*) AS n FROM cards WHERE org_id=$1 AND status='draft'`, [orgId]))[0]!.n,
    );
    expect(total).toBeGreaterThanOrEqual(14);
    const text = await snapshot('cards');
    const block = section(text, '## Draft cards');
    const lines = block.split('\n').filter((l) => / DRAFT /.test(l));
    expect(lines).toHaveLength(10);
    for (const ref of made.slice(-10)) expect(block).toContain(`${ref} DRAFT`);
    expect(block).toContain(`...and ${total - 10} more drafts`);
    expect(text.length - before).toBeLessThan(2_000);
  });

  it('does not list drafts of a paused project', async () => {
    const p = await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'PAU', name: 'Paused' } }),
      201,
    );
    const paused = await draft('Paused project draft', p.project.id);
    await q('UPDATE projects SET paused_at=now() WHERE id=$1', [p.project.id]);
    // make it the newest draft so the cap cannot hide it
    await q(`UPDATE cards SET created_at=now() + interval '1 hour' WHERE id=$1`, [paused.id]);
    const text = await snapshot('cards');
    expect(text).not.toContain(paused.ref);
  });
});

describe('the CEO card search finds drafts', () => {
  let card: { id: string; ref: string };
  beforeAll(async () => {
    card = await draft('Gateway timeout from the billing hook');
  });

  it('finds a draft by its reference, in any case and inside a sentence', async () => {
    for (const query of [card.ref, card.ref.toLowerCase(), `tell me about card ${card.ref}`]) {
      const text = await search(query);
      expect(text).toContain(`${card.ref} (draft)`);
      // the reference hit comes first
      expect(text.indexOf(card.ref)).toBeLessThan(text.indexOf('(draft)'));
    }
  });

  it('finds a draft by words of its title, in any order and case', async () => {
    expect(await search('BILLING gateway')).toContain(`${card.ref} (draft)`);
    expect(await search('billing nothing-like-this')).toBe('no cards match');
  });

  it('a query of only wildcard characters matches no card', async () => {
    expect(await search('%%')).toBe('no cards match');
    expect(await search('_ \\')).toBe('no cards match');
  });
});
