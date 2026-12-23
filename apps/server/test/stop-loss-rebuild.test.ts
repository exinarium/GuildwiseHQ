import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerBuiltins } from '../src/catalogue/boot.ts';
import { cardUsage, stopLossExtensions } from '../src/commands/stop-loss.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  freshKeepDevops,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  SHA1,
  SHA2,
  verdict,
} from './helpers/lean.ts';
import { cardRow, eventsOfType, testFail, testPass } from './helpers/pipeline.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

// Stop-loss counts stay the same after a full projection rebuild, and a held finalize conflict that DevOps could not
// resolve is a free build pass (GWP-411 rule). Own file: a rebuild replays every agent, so the world must not be reset
// between tests; the tests run in order and build on each other's cards.

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

// each test drives the lean flow through several shifts
vi.setConfig({ testTimeout: 120_000 });

const SHA3 = 'c3'.repeat(20);
const SHA4 = 'd4'.repeat(20);
const SHA5 = 'e5'.repeat(20);
const SHA6 = 'f6'.repeat(20);
const SHA7 = '17'.repeat(20);

let w: World;
let r: FakeRunner;
let l: ReturnType<typeof leanPipeline>;
/** The held-conflict card at its build-pass cap. */
let capped: string;
/** The fixture card with every kind of input of the budget. */
let fixture: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, integrationTests: 'off' });
  r = await w.connectRunner();
  l = leanPipeline(w, r);
  // the lean team flow (code v6) is the release: register it as the server does at boot
  await registerBuiltins(w.t.app.ctx);
  await freshKeepDevops();
  dispatcher().cooldown.clear();
  await hireLeanTeam(w);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const pool = () => w.t.app.ctx.pool;
const snapshot = async (id: string) => ({
  ...(await cardUsage(pool(), id)),
  extensions: await stopLossExtensions(pool(), id),
});
const rebuild = async () => {
  await w.t.app.ctx.notifier.flush();
  await rebuildProjections(pool(), w.t.app.ctx.store);
};
const setBudget = (buildPasses: number, reviewRounds = 20, shifts = 80) => {
  const b = { buildPasses, reviewRounds, shifts };
  return q('UPDATE projects SET stop_loss=$1::jsonb WHERE id=$2', [
    JSON.stringify({ small: b, medium: b, large: b }),
    w.projectId,
  ]);
};
const stopItems = (id: string) =>
  q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='stop_loss' ORDER BY created_at`, [id]);
/** The owner lets the card go on: the item is answered, which grants one extension. */
const goOn = async (itemId: string) =>
  ok(
    w.t.req('POST', `/api/desk/${itemId}/answer`, {
      cookie: w.owner.cookie,
      body: { answer: 'go on', optionId: 'o1' },
    }),
  );
const toTest = async (id: string) => {
  await dispatcher().run();
  await until(async () => (await cardRow(id)).stage === 'test', 5000, 'test deploy skipped');
};
/** The pre-review and the review approve the commit, the card is deployed and waits in Test. */
const approvedToTest = async (id: string, sha: string) => {
  await l.runAt('Pre', verdict('approve'), {}, sha);
  await l.runAt('Rex', verdict('approve'), {}, sha);
  await toTest(id);
};

/** Drives the lean flow to Finalize: one build pass, approvals, a passing test. */
async function cardAtFinalize(title: string) {
  const card = await w.card({ title });
  await l.run('Pia', planned());
  await l.run('Arc', designed(card.ref));
  await l.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
  await approvedToTest(card.id, SHA1);
  await l.runAt('Tess', testPass(), {}, SHA1);
  expect((await cardRow(card.id)).stage).toBe('finalize');
  return card;
}

/** Finalize reports a real conflict: the card is held for DevOps' attempt in Finalize. */
async function conflictHeld(id: string) {
  const from = r.received.length;
  await w.t.req('POST', `/api/cards/${id}/finalize`, { cookie: w.owner.cookie, body: {} });
  const cmd = (await r.waitFor(
    'command',
    (f) => f.command === 'finalize.execute' && f.payload.cardId === id,
    5000,
    from,
  )) as any;
  r.send('command.result', {
    commandId: cmd.commandId,
    ok: true,
    result: { ok: false, action: 'merge', conflict: true, conflictedFiles: ['src/a.ts'], error: 'conflict' },
  });
  await until(async () => (await cardRow(id)).park_problem === 'conflict', 5000, 'the card to be held');
}

/** DevOps reports it could not resolve the held conflict: the unpark pass sends the card back to Build. */
async function devopsGaveUp(id: string) {
  const row = await cardRow(id);
  await q(`UPDATE devops_requests SET status='failed', result_summary='gave up' WHERE id=$1`, [
    row.parked_request_id,
  ]);
  await dispatcher().run();
  await until(async () => (await cardRow(id)).stage === 'build', 5000, 'back to Build');
}

describe('a held finalize conflict that DevOps could not resolve is a free build pass', () => {
  it('at the build-pass cap the builder is still claimed, live and after a rebuild while the pass is pending', async () => {
    await setBudget(1);
    const card = await cardAtFinalize('Held conflict at the cap');
    capped = card.id;
    const before = await snapshot(capped);
    expect(before).toMatchObject({ buildPasses: 1, reviewRounds: 0, extensions: 0 });
    expect(before.pendingBuildPassFree).toBeUndefined();

    await conflictHeld(capped);
    await devopsGaveUp(capped);
    const ev = (await eventsOfType('RebaseConflict')).filter((e) => e.cardId === capped);
    expect(ev).toMatchObject([{ stage: 'finalize', realConflict: true }]);
    expect(await snapshot(capped)).toMatchObject({ buildPasses: 1, pendingBuildPassFree: true });
    // the cap does not hold the combining pass back: the builder is claimed, nothing is parked
    await dispatcher().run();
    await until(async () => (await cardRow(capped)).claim_id !== null, 5000, 'the builder to be claimed');
    expect(await stopItems(capped)).toHaveLength(0);

    // a rebuild while the free pass is still pending keeps it pending and keeps the claim
    const pending = await snapshot(capped);
    await rebuild();
    await setBudget(1);
    expect(await snapshot(capped)).toEqual(pending);
    expect((await cardRow(capped)).stage).toBe('build');
    expect((await cardRow(capped)).claim_id).not.toBeNull();

    await l.runAt('Bea', handoffEv(), leanAttach(SHA2), SHA2);
    const after = await snapshot(capped);
    expect(after.buildPasses).toBe(before.buildPasses);
    expect(after.pendingBuildPassFree).toBeUndefined();
    expect(after.reviewRounds).toBe(before.reviewRounds);
    expect(after.shifts).toBe(before.shifts + 1);
    expect(after.extensions).toBe(0);
    expect(await stopItems(capped)).toHaveLength(0);
    expect((await cardRow(capped)).status).not.toBe('blocked');

    // the same after a rebuild
    await rebuild();
    expect(await snapshot(capped)).toEqual(after);

    // let the card reach Finalize again, so no shift of it waits for an agent the next test needs
    await setBudget(1);
    await approvedToTest(capped, SHA2);
    await l.runAt('Tess', testPass(), {}, SHA2);
    expect((await cardRow(capped)).stage).toBe('finalize');
    expect(await stopItems(capped)).toHaveLength(0);
  });
});

describe('every kind of input of the budget, counted live (GWP-236 and controls)', () => {
  it('a review rejection counts one round and its rework one pass', async () => {
    await setBudget(2);
    const card = await w.card({ title: 'Stop-loss fixture' });
    fixture = card.id;
    await l.run('Pia', planned());
    await l.run('Arc', designed(card.ref));
    await l.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
    await l.runAt('Pre', verdict('approve'), {}, SHA1);
    await l.runAt('Rex', verdict('changes'), {}, SHA1);
    expect((await cardRow(fixture)).stage).toBe('build');
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 1, reviewRounds: 1 });
    await l.runAt('Bea', handoffEv(), leanAttach(SHA2), SHA2);
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 2, reviewRounds: 1 });
  });

  it('GWP-236: a pre-review rejection at the cap shows the review rounds cardUsage counts, without +1', async () => {
    await l.runAt('Pre', verdict('changes'), {}, SHA2);
    const usage = await snapshot(fixture);
    expect(usage).toMatchObject({ buildPasses: 2, reviewRounds: 1 });
    const items = await stopItems(fixture);
    expect(items).toHaveLength(1);
    const text = JSON.stringify(items[0]);
    expect(text).toContain('2/2 build passes');
    expect(text).toContain(`${usage.reviewRounds}/20 review rounds`);

    await goOn(items[0]!.id);
    expect(await stopLossExtensions(pool(), fixture)).toBe(1);
    await dispatcher().run();
    await l.runAt('Bea', handoffEv(), leanAttach(SHA3), SHA3);
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 3, reviewRounds: 1, extensions: 1 });
  });

  it('GWP-236: a review rejection at the cap shows +1, and cardUsage counts the same', async () => {
    await l.runAt('Pre', verdict('approve'), {}, SHA3);
    await l.runAt('Rex', verdict('changes'), {}, SHA3);
    const usage = await snapshot(fixture);
    expect(usage).toMatchObject({ buildPasses: 3, reviewRounds: 2 });
    const items = await stopItems(fixture);
    expect(items).toHaveLength(2);
    const text = JSON.stringify(items[1]);
    expect(text).toContain('3/3 build passes');
    // the budget was extended once: 20 + 1 review rounds
    expect(text).toContain(`${usage.reviewRounds}/21 review rounds`);

    await goOn(items[1]!.id);
    expect(await stopLossExtensions(pool(), fixture)).toBe(2);
    // no further cap in this fixture
    await setBudget(20);
    await dispatcher().run();
    await l.runAt('Bea', handoffEv(), leanAttach(SHA4), SHA4);
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 4, reviewRounds: 2, extensions: 2 });
  });

  it('a failed test counts one round and its rework one pass', async () => {
    await approvedToTest(fixture, SHA4);
    await l.runAt('Tess', testFail(), {}, SHA4);
    expect((await cardRow(fixture)).stage).toBe('build');
    const failed = await snapshot(fixture);
    expect(failed).toMatchObject({ buildPasses: 4, reviewRounds: 3 });
    expect(failed.pendingBuildPassFree).toBeUndefined();
    await l.runAt('Bea', handoffEv(), leanAttach(SHA5), SHA5);
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 5, reviewRounds: 3 });
  });

  it('a rebase-conflict rework (GWP-411) is still free', async () => {
    await approvedToTest(fixture, SHA5);
    await l.reject('Tess', 'rebase_conflict', {
      detail: 'rebase conflict in src/a.ts',
      conflictedFiles: ['src/a.ts'],
    });
    expect((await cardRow(fixture)).stage).toBe('build');
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 5, pendingBuildPassFree: true });
    // the card waits for DevOps' conflict attempt first; it gives up and the card goes on to the builder
    const row = await cardRow(fixture);
    expect(row.park_problem).toBe('conflict');
    await q(`UPDATE devops_requests SET status='failed', result_summary='gave up' WHERE id=$1`, [
      row.parked_request_id,
    ]);
    await dispatcher().run();
    await until(async () => (await cardRow(fixture)).parked_request_id === null, 5000, 'unparked');
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 5, pendingBuildPassFree: true });
    await dispatcher().run();
    await l.runAt('Bea', handoffEv(), leanAttach(SHA6), SHA6);
    const after = await snapshot(fixture);
    expect(after).toMatchObject({ buildPasses: 5, reviewRounds: 3 });
    expect(after.pendingBuildPassFree).toBeUndefined();
  });

  it('a held finalize conflict DevOps could not resolve is free; review rounds and shifts count as before', async () => {
    // the tester rejected its last shift: the 30-second cooldown of a rejecting agent would hold its next one back
    dispatcher().cooldown.clear();
    await approvedToTest(fixture, SHA6);
    await l.runAt('Tess', testPass(), {}, SHA6);
    expect((await cardRow(fixture)).stage).toBe('finalize');
    const before = await snapshot(fixture);

    await conflictHeld(fixture);
    await devopsGaveUp(fixture);
    expect(await snapshot(fixture)).toMatchObject({ buildPasses: 5, pendingBuildPassFree: true });
    await l.runAt('Bea', handoffEv(), leanAttach(SHA7), SHA7);
    const after = await snapshot(fixture);
    expect(after.buildPasses).toBe(before.buildPasses);
    expect(after.reviewRounds).toBe(before.reviewRounds);
    expect(after.shifts).toBe(before.shifts + 1);
    expect(after.extensions).toBe(before.extensions);
  });

  it("a person's send-back in the window of a held conflict DevOps could not resolve counts the pass", async () => {
    // the capped card waits in Finalize with one DevOps attempt used; its second conflict is held again
    expect((await cardRow(capped)).stage).toBe('finalize');
    await conflictHeld(capped);
    await devopsGaveUp(capped);
    expect(await snapshot(capped)).toMatchObject({ buildPasses: 1, pendingBuildPassFree: true });
    // the owner sends the card back to Build in the same pass (what a manager's move records on the card)
    await q(
      `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, actor_id, audience)
       VALUES ($1, $2, 'CardMovedByManager', $3::jsonb, 'user', $4, 'org')`,
      [
        `card-${capped}`,
        900_001,
        JSON.stringify({
          cardId: capped,
          fromStage: 'build',
          toStage: 'build',
          status: 'queued',
          reason: 'one more thing',
        }),
        w.owner.id,
      ],
    );
    expect((await snapshot(capped)).pendingBuildPassFree).toBeUndefined();
    await dispatcher().run();
    await l.runAt('Bea', handoffEv(), leanAttach(SHA3), SHA3);
    expect(await snapshot(capped)).toMatchObject({ buildPasses: 2, reviewRounds: 0, extensions: 0 });
  });
});

describe('a full projection rebuild', () => {
  it('gives the same counts as before it, and rebuilding again keeps them', async () => {
    const before = { capped: await snapshot(capped), fixture: await snapshot(fixture) };
    // every input is in the fixture, so equality cannot pass on zeros
    expect(before.fixture).toMatchObject({ buildPasses: 5, reviewRounds: 3, extensions: 2 });
    expect(before.fixture.shifts).toBeGreaterThan(0);
    expect(before.capped).toMatchObject({ buildPasses: 2 });

    await rebuild();
    const once = { capped: await snapshot(capped), fixture: await snapshot(fixture) };
    await rebuild();
    const twice = { capped: await snapshot(capped), fixture: await snapshot(fixture) };

    expect(once).toEqual(before);
    expect(twice).toEqual(before);
    expect(await stopItems(fixture)).toHaveLength(2);
    expect((await stopItems(fixture)).map((i) => i.status)).toEqual(['answered', 'answered']);
  });
});
