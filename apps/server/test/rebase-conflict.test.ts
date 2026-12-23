import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebaseConflictEvents } from '../src/commands/rebase.ts';
import { cardUsage } from '../src/commands/stop-loss.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  approve,
  cardRow,
  changes,
  eventsOfType,
  handoff,
  hireTeam,
  pipeline,
  testFail,
  testPass,
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

describe('rebase conflict', () => {
  it('a conflicting rebase before test sends the card to Rework with the files listed; no agent resolves it', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Conflicting change' });
    await p.toTest('Bea', ['Rex']);

    const start = await p.reject('Tess', 'rebase_conflict', {
      detail: 'rebase conflict in src/a.ts, src/b.ts',
      conflictedFiles: ['src/a.ts', 'src/b.ts'],
    });
    // a reviewed classic card keeps its reviewed commit: no rebase before Test
    expect(start.prepare.rebase).toBe(false);

    expect(await cardRow(card.id)).toMatchObject({
      stage: 'build',
      status: 'queued',
      rework_round: 1,
      claim_id: null,
    });
    const ev = (await eventsOfType('RebaseConflict')).filter((e) => e.cardId === card.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ stage: 'test', conflictedFiles: ['src/a.ts', 'src/b.ts'] });

    const d = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    const msg = d.thread.find((m: any) => m.data?.conflictedFiles);
    expect(msg.body).toContain('- src/a.ts');
    expect(msg.body).toContain('- src/b.ts');
    const cols = (
      await ok<any>(w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie }))
    ).columns;
    expect(cols.find((c: any) => c.name === 'Rework').cards.map((c: any) => c.ref)).toContain(card.ref);

    // only a builder can pick it up (the tester and reviewer cannot): the original builder is routed first
    const made = await w.t.app.ctx.services.dispatcher.runPass();
    const mine = made.filter((m) => m.cardId === card.id);
    expect(mine).toHaveLength(1);
    const agent = await q('SELECT role_key FROM agents WHERE id=$1', [mine[0]?.agentId]);
    expect(agent[0]?.role_key).toBe('builder');
  });
});

describe('a build pass caused only by a real rebase conflict is not counted', () => {
  const pool = () => w.t.app.ctx.pool;
  const usage = (cardId: string) => cardUsage(pool(), cardId);
  const conflict = () =>
    p.reject('Tess', 'rebase_conflict', {
      detail: 'rebase conflict in src/a.ts',
      conflictedFiles: ['src/a.ts'],
    });
  let seq = 0;

  async function setup(title: string) {
    await freshState();
    // a shift.start an earlier test dispatched and never ran must not be taken for this test's shift
    r.received.splice(0);
    await q('DELETE FROM desk_items');
    await q('DELETE FROM card_stop_loss_baseline');
    await q('UPDATE projects SET stop_loss = NULL');
    await hireTeam(w);
    return w.card({ title });
  }

  it('the conflict-only pass keeps the count, and the thread still shows the conflict', async () => {
    const card = await setup('Only a conflict');
    await p.toTest('Bea', ['Rex']);
    expect((await usage(card.id)).buildPasses).toBe(1);

    await conflict();
    const ev = (await eventsOfType('RebaseConflict')).filter((e) => e.cardId === card.id);
    expect(ev[0]).toMatchObject({ realConflict: true });
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', rework_round: 1 });
    expect(await usage(card.id)).toMatchObject({ buildPasses: 1, pendingBuildPassFree: true });

    await p.run('Bea', handoff());
    const after = await usage(card.id);
    expect(after.buildPasses).toBe(1);
    expect(after.pendingBuildPassFree).toBeUndefined();

    const d = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(d.thread.some((m: any) => /Rebase onto .* conflicted before the test stage/.test(m.body))).toBe(
      true,
    );
  });

  it('a card at its build-pass cap is sent back to Build for the conflict and is not parked', async () => {
    const card = await setup('At the cap');
    const budget = { buildPasses: 1, reviewRounds: 5, shifts: 50 };
    await q('UPDATE projects SET stop_loss=$1::jsonb', [
      JSON.stringify({ small: budget, medium: budget, large: budget }),
    ]);
    await p.toTest('Bea', ['Rex']);
    expect((await usage(card.id)).buildPasses).toBe(1);

    await conflict();
    expect((await cardRow(card.id)).stage).toBe('build');
    // the builder is dispatched (p.run waits for its shift.start): the cap does not hold the pass back
    await p.run('Bea', handoff());
    expect(
      await q(`SELECT 1 FROM desk_items WHERE card_id=$1 AND subkind='stop_loss'`, [card.id]),
    ).toHaveLength(0);
    expect((await cardRow(card.id)).status).not.toBe('blocked');
    expect((await usage(card.id)).buildPasses).toBe(1);
  });

  it('a review send-back and a failed test still count one build pass each', async () => {
    const card = await setup('Normal reworks');
    const budget = { buildPasses: 9, reviewRounds: 9, shifts: 50 };
    await q('UPDATE projects SET stop_loss=$1::jsonb', [
      JSON.stringify({ small: budget, medium: budget, large: budget }),
    ]);
    await p.run('Bea', handoff());
    await p.run('Rex', changes());
    expect((await cardRow(card.id)).stage).toBe('build');
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(2);

    await p.run('Rex', approve());
    await p.run('Tess', testFail());
    expect((await cardRow(card.id)).stage).toBe('build');
    expect((await usage(card.id)).pendingBuildPassFree).toBeUndefined();
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(3);
  });

  it('a conflict on top of a review send-back counts one build pass', async () => {
    const card = await setup('Review and conflict');
    await p.run('Bea', handoff());
    await p.run('Rex', changes());
    // the builder's own pre-shift rebase conflicts while the card is in Build for the review finding (the events the
    // shift rejection appends)
    await w.t.app.ctx.store.append(
      rebaseConflictEvents(await cardRow(card.id), w.workstationId, 'build', 'main', ['src/a.ts']),
    );
    const ev = (await eventsOfType('RebaseConflict')).filter((e) => e.cardId === card.id);
    expect(ev).toMatchObject([{ stage: 'build', realConflict: true }]);
    expect((await cardRow(card.id)).stage).toBe('build');
    expect((await usage(card.id)).pendingBuildPassFree).toBeUndefined();
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(2);
  });

  it("a conflict and a person's send-back in the same pass count one build pass", async () => {
    const card = await setup('Conflict and owner');
    await p.toTest('Bea', ['Rex']);
    await conflict();
    expect((await usage(card.id)).pendingBuildPassFree).toBe(true);
    await q(
      `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, actor_id, audience)
       VALUES ($1, $2, 'CardMovedByManager', $3::jsonb, 'user', $4, 'org')`,
      [`card-${card.id}`, 900_000 + ++seq, JSON.stringify({ cardId: card.id, toStage: 'build' }), w.owner.id],
    );
    expect((await usage(card.id)).pendingBuildPassFree).toBeUndefined();
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(2);
  });

  it('a conflict without files is not a rebase-conflict rework', async () => {
    const card = await setup('No files');
    await p.toTest('Bea', ['Rex']);
    await p.reject('Tess', 'rebase_conflict', { detail: 'rebase conflict in ', conflictedFiles: [] });
    expect((await eventsOfType('RebaseConflict')).filter((e) => e.cardId === card.id)).toHaveLength(0);
    expect((await cardRow(card.id)).rework_round).toBe(0);
    expect((await usage(card.id)).buildPasses).toBe(1);
  });

  it('an older unmarked RebaseConflict (no realConflict marker, no files) still counts', async () => {
    const card = await setup('Unmarked');
    await p.toTest('Bea', ['Rex']);
    const row = await cardRow(card.id);
    await w.t.app.ctx.store.append([
      {
        streamId: `card-${card.id}`,
        event: {
          type: 'RebaseConflict',
          payload: { cardId: card.id, stage: 'test', baseBranch: 'main', conflictedFiles: [] },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: row.org_id, projectId: row.project_id, audience: 'project' },
      },
    ] as never);
    expect((await cardRow(card.id)).stage).toBe('build');
    expect((await usage(card.id)).pendingBuildPassFree).toBeUndefined();
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(2);
  });

  it('a real conflict at finalize does not count the pass that resolves it', async () => {
    const card = await setup('Finalize conflict');
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', testPass());
    expect((await cardRow(card.id)).stage).toBe('finalize');
    const from = r.received.length;
    await ok<any>(w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }));
    const cmd = await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, from);
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: false, action: 'merge', conflict: true, conflictedFiles: ['a.txt'] },
    });
    await until(async () => (await cardRow(card.id)).stage === 'build', 3000, 'rework');
    expect(await usage(card.id)).toMatchObject({ buildPasses: 1, pendingBuildPassFree: true });
    await p.run('Bea', handoff());
    expect((await usage(card.id)).buildPasses).toBe(1);
  });
});
