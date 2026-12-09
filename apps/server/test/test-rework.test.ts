import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cardUsage } from '../src/commands/stop-loss.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  approve,
  cardRow,
  changes,
  DIFF_SMALL,
  eventsOfType,
  handoff,
  hireTeam,
  pipeline,
  testFail,
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

/** GWP-214: a failed test reworks the card (any workflow version), counts as a review round, and legacy events replay. */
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

describe('a failed test on an older workflow version', () => {
  it('a card pinned to code v7 (spawn_bug_child outcome) is reworked to Build too: no child', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Pinned to v7' });
    await p.toTest('Bea', ['Rex']);
    const v7 = (
      await q(
        `SELECT id FROM workflow_versions WHERE key='code' AND version<8 AND org_id IS NULL ORDER BY version DESC LIMIT 1`,
      )
    )[0]!;
    await q(`UPDATE cards SET workflow_version_id=$2 WHERE id=$1`, [card.id, v7.id]);
    await p.run('Tess', testFail());
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', status: 'queued', rework_round: 1 });
    expect(await q('SELECT 1 FROM cards WHERE parent_card_id=$1', [card.id])).toHaveLength(0);
  });
});

describe('one counter for review rejections and test failures', () => {
  it('a review rejection and a test failure make two review rounds and rework round 2', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Mixed rounds' });
    await p.run('Bea', handoff(), DIFF_SMALL);
    await p.run('Rex', changes());
    await p.toTest('Bea', ['Rex']);
    await p.run('Tess', testFail());
    expect((await cardRow(card.id)).rework_round).toBe(2);
    expect((await cardUsage(w.t.app.ctx.pool, card.id)).reviewRounds).toBe(2);
    // the small-card budget is two review rounds: the failed test used the last one, so it escalates like a rejection
    const items = await q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='stop_loss'`, [card.id]);
    expect(items).toHaveLength(1);
    expect(items[0]!.title ?? items[0]!.body ?? JSON.stringify(items[0])).toContain('review rounds');
  });
});

describe('replay of legacy TestFailed events', () => {
  it('an event with a bug card and no rework fields still puts the card to waiting', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card({ title: 'Legacy event' });
    await p.toTest('Bea', ['Rex']);
    expect((await eventsOfType('TestFailed')).filter((e) => e.cardId === card.id)).toHaveLength(0);
    const tester = (await q(`SELECT id FROM agents WHERE name='Tess'`))[0]!;
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'TestFailed',
          payload: {
            cardId: card.id,
            testerAgentId: tester.id,
            bugCardId: randomUUID(),
            evidence: { commands: [], summary: 'x', outputExcerpt: '' },
            summary: 'x',
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: card.org_id, projectId: card.project_id, audience: 'project' },
      } as never,
    ]);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', status: 'waiting', rework_round: 0 });
  });
});
