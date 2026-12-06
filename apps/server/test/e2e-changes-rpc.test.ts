import { randomUUID } from 'node:crypto';
import { E2E_CHANGES_PER_CARD_MAX, type E2eChangeEntry, openE2eChanges } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { e2eChangesOf } from '../src/commands/e2e-changes.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  resetLean,
  rpcOf,
  SHA1,
  verdict,
} from './helpers/lean.ts';
import { cardRow, eventsOfType, testFail } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
let rpc: ReturnType<typeof rpcOf>;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
  rpc = rpcOf(r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;

async function team() {
  await freshState();
  await resetLean();
  dispatcher().cooldown.clear();
  await hireLeanTeam(w);
}

const stored = (i: number, status: E2eChangeEntry['status']): E2eChangeEntry => ({
  id: randomUUID(),
  paths: [`e2e/seed-${i}.spec.ts`],
  change: `seeded change ${i}`,
  source: 'reviewer',
  at: '2026-12-05T00:00:00.000Z',
  status,
  ...(status === 'not_made' ? { why: 'the key was still in use' } : {}),
});
const seed = (cardId: string, list: E2eChangeEntry[]) =>
  q('UPDATE cards SET e2e_changes=$2::jsonb WHERE id=$1', [cardId, JSON.stringify(list)]);
const requiredCount = async (cardId: string) =>
  (await eventsOfType('E2eChangeRequired')).filter((e) => e.cardId === cardId).length;
const threadBodies = async (cardId: string) =>
  (await q('SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at', [cardId])).map(
    (m) => m.body as string,
  );

describe('card.e2e_change (aom e2e-change)', () => {
  it('records valid entries, refuses a path that is not an E2E spec and a card at the cap', async () => {
    await team();
    const card = await w.card({ title: 'Dead key' });
    const start = await p.next('Pia');
    await p.startShift(r, start);
    const sid = start.shiftId;

    // a valid entry is recorded open, numbered among the open entries
    const one = await rpc(sid, 'card.e2e_change', {
      paths: ['e2e/login.spec.ts'],
      change: 'Delete the dead `allowDocker` key',
    });
    expect(one.ok).toBe(true);
    expect((one.result as { message: string }).message).toMatch(/Recorded as E2E change required \(1\)/);
    const two = await rpc(sid, 'card.e2e_change', {
      paths: ['e2e/signup.spec.ts'],
      change: 'Drop the retired flag',
    });
    expect((two.result as { message: string }).message).toMatch(/\(2\)/);
    const open = openE2eChanges(e2eChangesOf(await cardRow(card.id)));
    expect(open.map((e) => [e.paths, e.source, e.status])).toEqual([
      [['e2e/login.spec.ts'], 'planner', 'open'],
      [['e2e/signup.spec.ts'], 'planner', 'open'],
    ]);

    // a path outside the project's E2E paths: refused, nothing stored
    const bad = await rpc(sid, 'card.e2e_change', { paths: ['src/app.ts'], change: 'x' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/not an E2E spec/);
    expect(e2eChangesOf(await cardRow(card.id))).toHaveLength(2);

    // the cap counts stored entries whatever their status: a full card with one open entry refuses the next one
    const full = Array.from({ length: E2E_CHANGES_PER_CARD_MAX }, (_, i) =>
      stored(i, i === 0 ? 'open' : i % 2 ? 'made' : 'not_made'),
    );
    await seed(card.id, full);
    const before = await requiredCount(card.id);
    const capped = await rpc(sid, 'card.e2e_change', { paths: ['e2e/new.spec.ts'], change: 'y' });
    expect(capped.ok).toBe(false);
    expect(capped.error).toMatch(/the most a card holds/);
    expect(capped.error).toContain(String(E2E_CHANGES_PER_CARD_MAX));
    expect((await cardRow(card.id)).e2e_changes).toEqual(full);
    expect(await requiredCount(card.id)).toBe(before);

    // a card stored over the cap (before it existed) keeps its entries and takes no new one
    const over = [...full, stored(99, 'made')];
    await seed(card.id, over);
    expect((await rpc(sid, 'card.e2e_change', { paths: ['e2e/new.spec.ts'], change: 'y' })).ok).toBe(false);
    expect((await cardRow(card.id)).e2e_changes).toEqual(over);

    await p.report(r, sid, planned());
    r.ended(sid, 'reported');
  });

  it('a builder may not record one', async () => {
    await team();
    await w.card({ title: 'Builder' });
    await p.run('Pia', planned());
    const start = await p.next('Arc');
    await p.startShift(r, start);
    await p.report(r, start.shiftId, designed(start.brief.card.ref));
    r.ended(start.shiftId, 'reported');
    const b = await p.next('Bea');
    await p.startShift(r, b);
    const res = await rpc(b.shiftId, 'card.e2e_change', { paths: ['e2e/x.spec.ts'], change: 'x' });
    expect(res.ok).toBe(false);
  });
});

describe('a retest reopens the entries an earlier tester did not make', () => {
  it("the tester's claim in Test reopens not-made entries; made ones stay closed; a builder's claim reopens nothing", async () => {
    await team();
    const card = await w.card({ title: 'Retest' });
    await p.run('Pia', planned());
    await p.run('Arc', designed(card.ref));
    const made = stored(1, 'made');
    const notMade = stored(2, 'not_made');
    await seed(card.id, [made, notMade]);

    // the builder's claim (not a tester, not Test) changes nothing
    const build = await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
    expect(build.start.brief.e2eChanges?.map((e) => e.status)).toEqual(['made', 'not_made']);
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy to finish');
    expect(await eventsOfType('E2eChangesReopened')).toEqual([]);

    // the tester claims the card in Test: the not-made entry is open again in the store and in the brief
    const test = await p.next('Tess');
    const entries = test.brief.e2eChanges ?? [];
    expect(entries.map((e) => [e.id, e.status])).toEqual([
      [made.id, 'made'],
      [notMade.id, 'open'],
    ]);
    expect(entries[1]?.why).toBe('the key was still in use');
    const row = e2eChangesOf(await cardRow(card.id));
    expect(openE2eChanges(row).map((e) => e.id)).toEqual([notMade.id]);
    expect(row.find((e) => e.id === made.id)?.status).toBe('made');
    expect(await eventsOfType('E2eChangesReopened')).toEqual([
      { cardId: card.id, entryIds: [notMade.id], shiftId: test.shiftId },
    ]);
    expect(await threadBodies(card.id)).toContainEqual(
      'Retest: E2E change 1 was not made in an earlier test round and is open again for this tester.',
    );
    await p.startShift(r, test, SHA1);
    await p.report(r, test.shiftId, testFail());
    r.ended(test.shiftId, 'reported');
  });
});
