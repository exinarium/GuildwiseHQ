import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { cardRow, eventsOfType, testPass } from './helpers/pipeline.ts';
import { createWorld, until, type World } from './helpers/world.ts';

// Stop-loss counts stay the same after a full projection rebuild, and a held finalize conflict that DevOps could not
// resolve is a free build pass (GWP-411 rule, GWP-495). Own file: a rebuild replays every agent, so the world must not
// be reset between tests; the tests run in order and share one card.

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let l: ReturnType<typeof leanPipeline>;
let cardId: string;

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

/** Drives the lean flow to Finalize: one build pass, approvals, a passing test. */
async function cardAtFinalize() {
  const card = await w.card({ title: 'Held conflict DevOps could not resolve' });
  await l.run('Pia', planned());
  await l.run('Arc', designed(card.ref));
  await l.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
  await l.runAt('Pre', verdict('approve'), {}, SHA1);
  await l.runAt('Rex', verdict('approve'), {}, SHA1);
  await dispatcher().run();
  await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy skipped');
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

describe('a held finalize conflict that DevOps could not resolve is a free build pass', () => {
  it('the builder pass after DevOps gave up does not use a build pass, and is marked as a real conflict', async () => {
    const card = await cardAtFinalize();
    cardId = card.id;
    const before = await snapshot(cardId);
    expect(before.buildPasses).toBe(1);
    expect(before.pendingBuildPassFree).toBeUndefined();

    await conflictHeld(cardId);
    const row = await cardRow(cardId);
    const req = (await q('SELECT * FROM devops_requests WHERE id=$1', [row.parked_request_id]))[0]!;
    await q(`UPDATE devops_requests SET status='failed', result_summary='gave up' WHERE id=$1`, [req.id]);
    await dispatcher().run();
    await until(async () => (await cardRow(cardId)).stage === 'build', 5000, 'back to Build');

    const ev = (await eventsOfType('RebaseConflict')).filter((e) => e.cardId === cardId);
    expect(ev).toMatchObject([{ stage: 'finalize', realConflict: true }]);
    const held = await snapshot(cardId);
    expect(held).toMatchObject({ buildPasses: 1, pendingBuildPassFree: true });

    await l.runAt('Bea', handoffEv(), leanAttach(SHA2), SHA2);
    const after = await snapshot(cardId);
    expect(after.buildPasses).toBe(before.buildPasses);
    expect(after.pendingBuildPassFree).toBeUndefined();
    expect(after.reviewRounds).toBe(before.reviewRounds);
    expect(after.shifts).toBe(before.shifts + 1);
    expect(after.extensions).toBe(before.extensions);
  });

  it('after a full rebuild the counts are the same as before it, and rebuilding again keeps them', async () => {
    const before = await snapshot(cardId);
    expect(before.buildPasses).toBe(1);

    await rebuild();
    const once = await snapshot(cardId);
    await rebuild();
    const twice = await snapshot(cardId);

    expect(once).toEqual(before);
    expect(twice).toEqual(before);
    expect((await cardRow(cardId)).stage).toBe('build');
  });
});
