import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { cardRow, pipeline } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

// A20 compatibility: a generic 'internal' rejection of a card shift (also one that carries the DevOps grant text) keeps
// the existing loop-breaker path and never parks DevOps work.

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

const GRANT =
  'DevOps is not granted to this agent on this workstation. The grant is a one-time step: run `guildwise-runner devops grant x` in a terminal';
const stormItems = () => q(`SELECT id FROM desk_items WHERE subkind='worktree_rejections'`);

describe('old-style internal rejections', () => {
  it('a card shift refused as internal still backs off and raises the storm item, and parks nothing', async () => {
    await freshState();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Compat' });
    for (let n = 1; n <= 3; n++) {
      w.t.app.ctx.services.dispatcher.cooldown.clear();
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
      await p.reject('Bea', 'internal', { detail: n === 2 ? GRANT : 'disk hiccup' });
      const c = await cardRow(card.id);
      expect(c.retry_failures).toBe(n);
      expect(new Date(c.retry_after).getTime()).toBeGreaterThan(w.t.clock.now().getTime());
    }
    expect(await q('SELECT 1 FROM devops_parks')).toHaveLength(0);
    // the back-off logic is the same as before: same text three times raises the storm item
    for (let n = 0; n < 3; n++) {
      w.t.app.ctx.services.dispatcher.cooldown.clear();
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
      await p.reject('Bea', 'internal', { detail: 'same text' });
    }
    expect(await stormItems()).toHaveLength(1);
    expect(await q('SELECT 1 FROM devops_parks')).toHaveLength(0);
  });
});
