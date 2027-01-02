import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  affinityAllowsSql,
  affinityInForceSql,
  agentView,
  candidateCards,
  isCandidate,
} from '../src/dispatcher/candidates.ts';
import { claim } from '../src/dispatcher/claim.ts';
import { getBoard } from '../src/queries/cards.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { hireLeanTeam, resetLean } from './helpers/lean.ts';
import { cardRow, eventsOfType } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

// A card whose affinity is in force for one builder (Ann: review findings went back to her) while its group is reserved
// for another free builder (Bob): the affinity wins for that card, so Ann takes it, Bob and Cid do not, and Bob keeps the
// group for its next cards. Without the exemption both hard clauses held the card and nobody could take it.

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const GROUP = 'g-conflict';

interface Setup {
  ann: Record<string, any>;
  bob: Record<string, any>;
  cid: Record<string, any>;
  g1: string;
  g2: string;
  projectId: string;
  group: { builder: string; until: number; lastCardId: string };
}

/**
 * Builders Ann, Bob and Cid, all free. G1 (built by Ann) is back in Build with affinity for Ann after review; G2 (built by
 * Bob) is done; the group is reserved for Bob for 24 hours.
 */
async function setup(): Promise<Setup> {
  await freshState();
  await resetLean();
  ctx().services.dispatcher.cooldown.clear();
  await hireLeanTeam(w, { builders: ['Ann', 'Bob', 'Cid'] });
  const [ann, bob, cid] = await Promise.all(
    ['Ann', 'Bob', 'Cid'].map(
      async (n) => (await q(`SELECT * FROM agents WHERE name=$1 AND status='active'`, [n]))[0]!,
    ),
  );
  const g1 = (await w.card({ title: 'Group one' })).id;
  const g2 = (await w.card({ title: 'Group two' })).id;
  await q(
    `UPDATE cards SET stage='build', status='queued', group_id=$2, queued_at=now(), original_builder_agent_id=$3,
            affinity_agent_id=$3, affinity_reason='review', affinity_until=now() + interval '4 hours'
      WHERE id=$1`,
    [g1, GROUP, ann!.id],
  );
  await q(
    `UPDATE cards SET stage='done', status='done', group_id=$2, original_builder_agent_id=$3 WHERE id=$1`,
    [g2, GROUP, bob!.id],
  );
  const projectId = (await q('SELECT project_id FROM cards WHERE id=$1', [g1]))[0]!.project_id as string;
  await q(
    `INSERT INTO card_groups (project_id, group_id, builder_agent_id, last_card_id, until, assigned_at)
     VALUES ($1,$2,$3,$4, now() + interval '24 hours', now())`,
    [projectId, GROUP, bob!.id, g2],
  );
  const s = { ann: ann!, bob: bob!, cid: cid!, g1, g2, projectId };
  return { ...s, group: await groupOf(projectId) };
}

const groupOf = async (projectId: string) => {
  const g = (
    await q('SELECT * FROM card_groups WHERE project_id=$1 AND group_id=$2', [projectId, GROUP])
  )[0]!;
  return {
    builder: g.builder_agent_id as string,
    until: new Date(g.until).getTime(),
    lastCardId: g.last_card_id as string,
  };
};
const fresh = async (id: string) => (await q('SELECT * FROM agents WHERE id=$1', [id]))[0]!;
const caps = async (agent: Record<string, any>) =>
  (
    await q('SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
      agent.workstation_id,
    ])
  )[0]?.capabilities ?? [];
const view = async (agent: Record<string, any>) => agentView(await fresh(agent.id), await caps(agent));

/** candidateCards and isCandidate agree on whether `agent` may take `cardId`; returns that answer. */
async function agree(agent: Record<string, any>, cardId: string): Promise<boolean> {
  const listed = (await candidateCards(ctx().pool, await view(agent), ctx().clock.now())).some(
    (c) => c.id === cardId,
  );
  expect(await isCandidate(ctx().pool, await view(agent), cardId, ctx().clock.now())).toBe(listed);
  return listed;
}

const claimFor = (agent: Record<string, any>, cardId: string) =>
  claim(ctx(), { cardId, agentId: agent.id, expectedStage: 'build' });
const reservationOf = async (s: Setup, cardId: string) => {
  const board = await getBoard(ctx(), w.owner.id, s.projectId);
  return board.columns.flatMap((c) => c.cards).find((c) => c.id === cardId)?.groupReservation;
};
const workability = async (cardId: string) =>
  (await cardWorkability(ctx(), [await cardRow(cardId)])).get(cardId);

describe('card affinity against the group reservation', () => {
  it('the next pass gives the affinity card to its holder, not to the group builder or anyone else', async () => {
    const s = await setup();
    expect(await agree(s.ann, s.g1)).toBe(true);
    expect(await agree(s.bob, s.g1)).toBe(false);
    expect(await agree(s.cid, s.g1)).toBe(false);
    // the board tells the truth: someone may take it, and no notice names Bob as its only builder
    expect(await workability(s.g1)).toEqual({ ok: true });
    expect(await reservationOf(s, s.g1)).toBeUndefined();

    await ctx().services.dispatcher.runPass();
    const card = await cardRow(s.g1);
    expect(card.claim_id).not.toBeNull();
    expect(card.claimed_by_agent_id).toBe(s.ann.id);
    expect(await groupOf(s.projectId)).toEqual(s.group);
  });

  it('claims: Bob and Cid are refused, Ann is accepted, and Bob keeps the group unchanged', async () => {
    const s = await setup();
    const assignedBefore = (await eventsOfType('GroupBuilderAssigned')).length;
    expect(await claimFor(s.bob, s.g1)).toBeNull();
    expect(await claimFor(s.cid, s.g1)).toBeNull();
    expect(await claimFor(s.ann, s.g1)).not.toBeNull();
    expect((await cardRow(s.g1)).claimed_by_agent_id).toBe(s.ann.id);
    expect(await groupOf(s.projectId)).toEqual(s.group);
    expect(await eventsOfType('GroupBuilderAssigned')).toHaveLength(assignedBefore);

    // the group's next card goes only to its builder, Bob, while Ann builds the affinity card
    const g3 = (await w.card({ title: 'Group three' })).id;
    await q(`UPDATE cards SET stage='build', status='queued', group_id=$2, queued_at=now() WHERE id=$1`, [
      g3,
      GROUP,
    ]);
    expect(await agree(s.bob, g3)).toBe(true);
    expect(await agree(s.ann, g3)).toBe(false);
    expect(await agree(s.cid, g3)).toBe(false);
    expect(await reservationOf(s, g3)).toMatchObject({ agentId: s.bob.id, name: 'Bob' });
    expect(await groupOf(s.projectId)).toEqual(s.group);
  });

  const onlyBob = async (s: Setup) => {
    expect(await agree(s.bob, s.g1)).toBe(true);
    expect(await agree(s.cid, s.g1)).toBe(false);
    expect(await reservationOf(s, s.g1)).toMatchObject({ agentId: s.bob.id, name: 'Bob' });
  };

  it('Ann paused: the group reservation applies as before, only Bob may take the card', async () => {
    const s = await setup();
    await q('UPDATE agents SET paused_at=now() WHERE id=$1', [s.ann.id]);
    expect(await agree(s.ann, s.g1)).toBe(false);
    await onlyBob(s);
  });

  it('Ann fired: only Bob may take the card', async () => {
    const s = await setup();
    await q(`UPDATE agents SET status='retired' WHERE id=$1`, [s.ann.id]);
    await onlyBob(s);
  });

  it("Ann's affinity expired: only Bob may take the card", async () => {
    const s = await setup();
    await q(`UPDATE cards SET affinity_until=now() - interval '1 minute' WHERE id=$1`, [s.g1]);
    expect(await agree(s.ann, s.g1)).toBe(false);
    await onlyBob(s);
  });

  it('Ann may not take the card (outside her risk tiers): only Bob may take it', async () => {
    const s = await setup();
    await q(`UPDATE cards SET risk_tier='large' WHERE id=$1`, [s.g1]);
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["small"]}'::jsonb WHERE id=$1`, [
      s.ann.id,
    ]);
    expect(await agree(s.ann, s.g1)).toBe(false);
    await onlyBob(s);
  });

  it('Ann busy on another card: the board says the card waits for Ann, not Bob, and nobody else may take it', async () => {
    const s = await setup();
    const other = (await w.card({ title: 'Elsewhere' })).id;
    await q(
      `UPDATE cards SET stage='build', status='claimed', claim_id=gen_random_uuid(), claimed_by_agent_id=$2,
              claimed_at=now() WHERE id=$1`,
      [other, s.ann.id],
    );
    const ref = (await cardRow(other)).ref as string;
    const v = await workability(s.g1);
    expect(v).toMatchObject({
      ok: false,
      level: 'waiting',
      heldFor: {
        agentId: s.ann.id,
        name: 'Ann',
        hold: 'affinity',
        state: 'busy',
        workingOn: { id: other, ref },
      },
    });
    expect(v?.reason).toMatch(new RegExp(`^Waits for Ann, who works on ${ref}, until .+ at the latest\\.$`));
    // the dispatcher agrees: the free builders are refused, so nobody can start it now
    expect(await agree(s.bob, s.g1)).toBe(false);
    expect(await agree(s.cid, s.g1)).toBe(false);
  });

  it('the affinity clause and the group exemption share one definition of an affinity in force', () => {
    expect(affinityAllowsSql('$1', 'NOW')).toContain(affinityInForceSql('NOW'));
    expect(affinityAllowsSql('$1', 'NOW')).toContain('c.affinity_agent_id = $1');
  });
});
