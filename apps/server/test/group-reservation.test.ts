import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectUnclaimed } from '../src/ceo/detectors.ts';
import { hasQueuedWork } from '../src/cloud/tick.ts';
import { agentView, candidateCards, isCandidate } from '../src/dispatcher/candidates.ts';
import { claim } from '../src/dispatcher/claim.ts';
import { getBoard, getCardDetail } from '../src/queries/cards.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { hireLeanTeam, resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

// A group's reservation holds its queued build cards for the group's builder only while that builder is free or building
// a card of the same group; a builder busy outside the group holds nothing, and the claim that takes a card from it moves
// the reservation (no ping-pong: the old holder becoming free changes nothing).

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
const GROUP = 'g-res';

interface Setup {
  holder: Record<string, any>;
  other: Record<string, any>;
  g1: string;
  g2: string;
  outside: string;
  projectId: string;
}

/** Builders Ann (the group's builder) and Bob, a group with two queued build cards and one card outside the group. */
async function setup(): Promise<Setup> {
  await freshState();
  await resetLean();
  ctx().services.dispatcher.cooldown.clear();
  await hireLeanTeam(w, { builders: ['Ann', 'Bob'] });
  const [holder, other] = await Promise.all(
    ['Ann', 'Bob'].map(
      async (n) => (await q(`SELECT * FROM agents WHERE name=$1 AND status='active'`, [n]))[0]!,
    ),
  );
  const inBuild = async (title: string, group: string | null) => {
    const card = await w.card({ title });
    await q(`UPDATE cards SET stage='build', status='queued', group_id=$2, queued_at=now() WHERE id=$1`, [
      card.id,
      group,
    ]);
    return card.id;
  };
  const g1 = await inBuild('Group one', GROUP);
  const g2 = await inBuild('Group two', GROUP);
  const outside = await inBuild('Outside', null);
  const projectId = (await q('SELECT project_id FROM cards WHERE id=$1', [g1]))[0]!.project_id as string;
  await q(
    `INSERT INTO card_groups (project_id, group_id, builder_agent_id, last_card_id, until, assigned_at)
     VALUES ($1,$2,$3,$4, now() + interval '20 hours', now())`,
    [projectId, GROUP, holder!.id, g1],
  );
  return { holder: holder!, other: other!, g1, g2, outside, projectId };
}

const fresh = async (id: string) => (await q('SELECT * FROM agents WHERE id=$1', [id]))[0]!;
const caps = async (agent: Record<string, any>) =>
  (
    await q('SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
      agent.workstation_id,
    ])
  )[0]?.capabilities ?? [];
const view = async (agent: Record<string, any>) => agentView(await fresh(agent.id), await caps(agent));
// The server's clock, so hasQueuedWork (which reads it) sees the same instant as the candidate query.
const offered = async (agent: Record<string, any>) =>
  (await candidateCards(ctx().pool, await view(agent), ctx().clock.now())).map((c) => c.id);

/** candidateCards and isCandidate agree on whether `agent` may take `cardId`; returns that answer. */
async function agree(agent: Record<string, any>, cardId: string): Promise<boolean> {
  const listed = (await offered(agent)).includes(cardId);
  expect(await isCandidate(ctx().pool, await view(agent), cardId, ctx().clock.now())).toBe(listed);
  return listed;
}

/** `agent` holds an open claim on `cardId` (it is building it). */
const busyWith = (agent: Record<string, any>, cardId: string) =>
  q(
    `UPDATE cards SET status='claimed', claim_id=gen_random_uuid(), claimed_by_agent_id=$2, claimed_at=now()
      WHERE id=$1`,
    [cardId, agent.id],
  );
const release = (cardId: string) =>
  q(
    `UPDATE cards SET status='queued', claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL,
            claim_shift_id=NULL, claimed_at=NULL WHERE id=$1`,
    [cardId],
  );
const holderOf = async (projectId: string) =>
  (await q('SELECT * FROM card_groups WHERE project_id=$1 AND group_id=$2', [projectId, GROUP]))[0]!;
const claimFor = (agent: Record<string, any>, cardId: string) =>
  claim(ctx(), { cardId, agentId: agent.id, expectedStage: 'build' });
const reservationOf = async (s: Setup, cardId: string) => {
  const board = await getBoard(ctx(), w.owner.id, s.projectId);
  return board.columns.flatMap((c) => c.cards).find((c) => c.id === cardId)?.groupReservation;
};

describe('group reservation', () => {
  it('holder busy outside the group: another free builder claims the card, and the group moves to it (AC1, AC5)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.outside);
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await agree(s.other, s.g1)).toBe(true);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(true);
    // no reservation notice: nothing holds the card
    expect(await reservationOf(s, s.g1)).toBeUndefined();
    const before = Date.now();
    expect(await claimFor(s.other, s.g1)).not.toBeNull();
    const g = await holderOf(s.projectId);
    expect(g.builder_agent_id).toBe(s.other.id);
    expect(new Date(g.until).getTime()).toBeGreaterThan(before + 23 * 3_600_000);
    // the old holder finishes its outside card and is free: Bob builds in the group, so G2 stays with Bob
    await release(s.outside);
    expect(await agree(s.holder, s.g2)).toBe(false);
    // Bob, the group's builder now, may take it (his capacity is the dispatcher's own check, not the candidate query's)
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await reservationOf(s, s.g2)).toMatchObject({ name: 'Bob', workingOn: { id: s.g1 } });
    // Bob finished G1 and is free: still not for Ann, offered to Bob
    await q(
      `UPDATE cards SET status='done', stage='done', claim_id=NULL, claimed_by_agent_id=NULL WHERE id=$1`,
      [s.g1],
    );
    expect(await agree(s.holder, s.g2)).toBe(false);
    expect(await agree(s.other, s.g2)).toBe(true);
  });

  it('holder building a card of the same group: the next one stays reserved, and the board says so (AC2, AC6)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.g1);
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(true); // the outside card
    const ref = (await q('SELECT ref FROM cards WHERE id=$1', [s.g1]))[0]!.ref;
    expect(await reservationOf(s, s.g2)).toMatchObject({
      agentId: s.holder.id,
      name: 'Ann',
      workingOn: { id: s.g1, ref },
    });
    // the outside card is not in a group: anyone may take it
    expect(await agree(s.other, s.outside)).toBe(true);
  });

  it('holder free: the holder gets the card, the other free builder does not (AC3, AC6)', async () => {
    const s = await setup();
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await agree(s.holder, s.g2)).toBe(true);
    expect((await offered(s.holder))[0]).toBe(s.g1); // the group's next card sorts first for its builder
    expect(await reservationOf(s, s.g2)).toMatchObject({ name: 'Ann', workingOn: null, online: true });
    expect(await claimFor(s.other, s.g2)).toBeNull();
    expect(await claimFor(s.holder, s.g2)).not.toBeNull();
    expect((await holderOf(s.projectId)).builder_agent_id).toBe(s.holder.id);
  });

  it('holder busy outside and nobody else may take the card: it stays queued (AC4)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.outside);
    await q(`UPDATE cards SET risk_tier='large' WHERE id = ANY($1::uuid[])`, [[s.g1, s.g2]]);
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["small"]}'::jsonb WHERE id=$1`, [
      s.other.id,
    ]);
    expect(await agree(s.other, s.g1)).toBe(false);
    expect(await agree(s.other, s.g2)).toBe(false);
    // the cloud wake test asks every agent on the workstation: Ann (busy, capacity is the dispatcher's concern) may still
    // take the group's cards. Once she may not either, no card counts as queued work for this workstation.
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["small"]}'::jsonb WHERE id=$1`, [
      s.holder.id,
    ]);
    expect(await agree(s.holder, s.g2)).toBe(false);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(false);
    expect(await claimFor(s.other, s.g2)).toBeNull();
    expect((await q('SELECT status FROM cards WHERE id=$1', [s.g2]))[0]!.status).toBe('queued');
    // excluded as the previous builder at a review guard does not apply at build; a role that may not build never may
    const reviewer = (await q(`SELECT * FROM agents WHERE name='Rex' AND status='active'`))[0]!;
    expect(await agree(reviewer, s.g2)).toBe(false);
  });

  it('a paused holder, an expired reservation and a card outside any group release the card as before (AC8)', async () => {
    const s = await setup();
    expect(await agree(s.other, s.g2)).toBe(false);
    await q('UPDATE agents SET paused_at=now() WHERE id=$1', [s.holder.id]);
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await reservationOf(s, s.g2)).toBeUndefined();
    await q('UPDATE agents SET paused_at=NULL WHERE id=$1', [s.holder.id]);
    expect(await agree(s.other, s.g2)).toBe(false);
    await q(`UPDATE card_groups SET until=now() - interval '1 minute' WHERE project_id=$1`, [s.projectId]);
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await reservationOf(s, s.g2)).toBeUndefined();
    expect(await agree(s.other, s.outside)).toBe(true);
    expect(await agree(s.holder, s.outside)).toBe(true);
  });

  it('card affinity in force beats the group: the rework goes to its builder, the group stays put', async () => {
    const s = await setup();
    // Bob holds the group and builds G2; G1 came back from review with affinity to Ann, who is free
    await q('UPDATE card_groups SET builder_agent_id=$2 WHERE project_id=$1', [s.projectId, s.other.id]);
    await busyWith(s.other, s.g2);
    await q(`UPDATE cards SET affinity_agent_id=$2, affinity_until=now() + interval '4 hours' WHERE id=$1`, [
      s.g1,
      s.holder.id,
    ]);
    expect(await agree(s.holder, s.g1)).toBe(true);
    expect(await reservationOf(s, s.g1)).toBeUndefined();
    expect(await claimFor(s.holder, s.g1)).not.toBeNull();
    // the claim came through the card affinity while Bob's reservation held: Bob keeps the group
    expect((await holderOf(s.projectId)).builder_agent_id).toBe(s.other.id);
  });
});

/** Moves `agent` to a workstation of its own (a copy of its current one: same user, repos, capabilities). */
async function ownWorkstation(agent: Record<string, any>): Promise<string> {
  const id = (await q('SELECT gen_random_uuid() AS id'))[0]!.id as string;
  await q(
    `INSERT INTO workstations SELECT (jsonb_populate_record(w, jsonb_build_object(
       'id', $2::uuid, 'name', w.name || ' (holder)', 'token_hash', md5($2::text)))).*
       FROM workstations w WHERE w.id = $1`,
    [agent.workstation_id, id],
  );
  for (const table of ['workstation_repos', 'workstation_capabilities', 'project_environments'])
    await q(
      `INSERT INTO ${table} SELECT (jsonb_populate_record(x, jsonb_build_object(
         'workstation_id', $2::uuid, 'id', gen_random_uuid()))).* FROM ${table} x WHERE x.workstation_id = $1`,
      [agent.workstation_id, id],
    );
  await q('UPDATE agents SET workstation_id=$2 WHERE id=$1', [agent.id, id]);
  agent.workstation_id = id;
  return id;
}
/** The workstation was last heard from `msAgo` before the server's clock (online only within 45 s). */
const seen = (wsId: string, msAgo: number | null) =>
  q('UPDATE workstations SET last_seen_at=$2, connected=$3 WHERE id=$1', [
    wsId,
    msAgo === null ? null : new Date(ctx().clock.now().getTime() - msAgo),
    msAgo !== null && msAgo <= 45_000,
  ]);
// A free holder whose workstation has not been heard from for more than GROUP_HOLD_OFFLINE_GRACE_MS (10 minutes) no
// longer holds the group's cards; within the grace, and while it builds in the group, it does.
describe('group reservation, holder offline', () => {
  const MIN = 60_000;

  /** Ann (the holder) on her own workstation; Bob stays on the world's connected one. */
  async function offlineSetup() {
    const s = await setup();
    const ws = await ownWorkstation(s.holder);
    return { ...s, ws };
  }

  it('free and offline for 11 minutes: Bob gets the card on the next pass and becomes the holder (AC1, AC6)', async () => {
    const s = await offlineSetup();
    await seen(s.ws, 11 * MIN);
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await agree(s.other, s.g1)).toBe(true);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(true);
    expect(await reservationOf(s, s.g2)).toBeUndefined();
    // only the group's cards are queued: the pass gives Bob one of them, and the reservation moves to him
    await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [s.outside]);
    const before = Date.now();
    await ctx().services.dispatcher.runPass();
    const taken = await q(`SELECT id FROM cards WHERE claimed_by_agent_id=$1 AND claim_id IS NOT NULL`, [
      s.other.id,
    ]);
    expect(taken.map((c) => c.id)).toEqual([expect.toBeOneOf([s.g1, s.g2])]);
    const g = await holderOf(s.projectId);
    expect(g.builder_agent_id).toBe(s.other.id);
    expect(new Date(g.until).getTime()).toBeGreaterThan(before + 23 * 3_600_000);
  });

  it('free and offline for 5 minutes: still held, Bob cannot claim it, the board says until when (AC2, AC6, AC8)', async () => {
    const s = await offlineSetup();
    await seen(s.ws, 5 * MIN);
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await agree(s.holder, s.g2)).toBe(true);
    const lastSeen = new Date(
      (await q('SELECT last_seen_at FROM workstations WHERE id=$1', [s.ws]))[0]!.last_seen_at,
    );
    expect(await reservationOf(s, s.g2)).toMatchObject({
      name: 'Ann',
      workingOn: null,
      online: false,
      waitsUntil: new Date(lastSeen.getTime() + 10 * MIN).toISOString(),
    });
    expect(await claimFor(s.other, s.g2)).toBeNull();
    expect((await q('SELECT status FROM cards WHERE id=$1', [s.g2]))[0]!.status).toBe('queued');
    expect((await holderOf(s.projectId)).builder_agent_id).toBe(s.holder.id);
    // the reservation ends before the grace: the board names that time instead
    const until = new Date(ctx().clock.now().getTime() + 2 * MIN);
    await q('UPDATE card_groups SET until=$2 WHERE project_id=$1', [s.projectId, until]);
    expect((await reservationOf(s, s.g2))?.waitsUntil).toBe(until.toISOString());
  });

  it('boundary: exactly 10 minutes still holds, 10 minutes and 1 second releases', async () => {
    const s = await offlineSetup();
    // one fixed instant for both queries (the server clock runs on between statements)
    const at = ctx().clock.now();
    const agreeAt = async (msAgo: number) => {
      await q('UPDATE workstations SET last_seen_at=$2, connected=false WHERE id=$1', [
        s.ws,
        new Date(at.getTime() - msAgo),
      ]);
      const listed = (await candidateCards(ctx().pool, await view(s.other), at)).some((c) => c.id === s.g2);
      expect(await isCandidate(ctx().pool, await view(s.other), s.g2, at)).toBe(listed);
      return listed;
    };
    expect(await agreeAt(10 * MIN)).toBe(false);
    expect(await agreeAt(10 * MIN + 1_000)).toBe(true);
    // a workstation never heard from holds nothing
    await seen(s.ws, null);
    expect(await agree(s.other, s.g2)).toBe(true);
  });

  it('online holder: held as before, free or building in the group (AC3, AC6)', async () => {
    const s = await offlineSetup();
    await seen(s.ws, 0);
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await reservationOf(s, s.g2)).toMatchObject({ online: true, waitsUntil: null });
    await busyWith(s.holder, s.g1);
    expect(await agree(s.other, s.g2)).toBe(false);
  });

  it('building in the group while offline for 11 minutes: still held, the board gives no wait time (AC4, AC6)', async () => {
    const s = await offlineSetup();
    await busyWith(s.holder, s.g1);
    await seen(s.ws, 11 * MIN);
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await reservationOf(s, s.g2)).toMatchObject({
      online: false,
      workingOn: { id: s.g1 },
      waitsUntil: null,
    });
    expect(await claimFor(s.other, s.g2)).toBeNull();
  });

  it('stopped Codespace holder: queued work for it during the grace, released to Bob after (AC5, AC6)', async () => {
    const s = await offlineSetup();
    // nothing on Bob's workstation but the group's cards
    await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [s.outside]);
    await seen(s.ws, 5 * MIN);
    // the cloud tick wakes a stopped Codespace when it has queued work: the held card counts for the holder only
    expect(await hasQueuedWork(ctx(), s.ws)).toBe(true);
    expect(await agree(s.other, s.g2)).toBe(false);
    expect(await agree(s.other, s.g1)).toBe(false);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(false);
    await seen(s.ws, 11 * MIN);
    expect(await agree(s.other, s.g2)).toBe(true);
    expect(await hasQueuedWork(ctx(), s.other.workstation_id)).toBe(true);
  });
});

// The board's workability of a card a reservation keeps for one builder: only that builder counts as a taker (the
// dispatcher's own clauses, holdHolderSql). Busy, offline or unable to start it: the card waits for them, and the answer
// says for whom and until when. No hold (expired, paused holder, holder that may not take it): judged as before.
describe('workability of a held card', () => {
  const MIN = 60_000;
  const workability = async (cardId: string) =>
    (await cardWorkability(ctx(), [await cardRow(cardId)])).get(cardId);
  const refOf = async (cardId: string) => (await cardRow(cardId)).ref as string;
  const isBusy = async (agent: Record<string, any>) =>
    (
      await q(
        `SELECT (SELECT count(*) FROM cards x WHERE x.claimed_by_agent_id = a.id AND x.claim_id IS NOT NULL) >= a.capacity AS busy
           FROM agents a WHERE a.id=$1`,
        [agent.id],
      )
    )[0]!.busy as boolean;
  const isOnline = async (agent: Record<string, any>) =>
    (
      await q(
        `SELECT w.connected AND w.last_seen_at > now() - interval '45 seconds' AS online
           FROM agents a JOIN workstations w ON w.id = a.workstation_id WHERE a.id=$1`,
        [agent.id],
      )
    )[0]!.online as boolean;
  /** The dispatcher's pass runs only active, unpaused agents (dispatcher.ts); the candidate query leaves that to it. */
  const isRunnable = async (agent: Record<string, any>) => {
    const a = await fresh(agent.id);
    return a.status === 'active' && a.paused_at === null;
  };
  /** Workability and the dispatcher agree: the card reads startable exactly when a free, online, runnable builder may claim it. */
  async function agreement(s: Setup, cardId: string) {
    let startable = false;
    for (const a of [s.holder, s.other]) {
      const may = await agree(a, cardId);
      if (may && !(await isBusy(a)) && (await isOnline(a)) && (await isRunnable(a))) startable = true;
    }
    expect((await workability(cardId))?.ok ?? true).toBe(startable);
  }
  const affinity = (cardId: string, agent: Record<string, any>, interval: string) =>
    q(
      `UPDATE cards SET affinity_agent_id=$2, affinity_reason='review', affinity_until=now() + $3::interval WHERE id=$1`,
      [cardId, agent.id, interval],
    );
  const affinityUntil = async (cardId: string) =>
    new Date((await cardRow(cardId)).affinity_until).toISOString();
  const groupUntil = async (s: Setup) => new Date((await holderOf(s.projectId)).until).toISOString();
  const CLOCK = '(\\d+ \\w+ )?\\d\\d:\\d\\d UTC';

  it('affinity, holder busy, nobody else may take it: waits for Ann, names her card and the end of the affinity (T1)', async () => {
    const s = await setup();
    await affinity(s.outside, s.holder, '4 hours');
    await busyWith(s.holder, s.g1);
    const ref = await refOf(s.g1);
    const v = await workability(s.outside);
    expect(v).toMatchObject({
      ok: false,
      level: 'waiting',
      heldFor: {
        agentId: s.holder.id,
        name: 'Ann',
        hold: 'affinity',
        state: 'busy',
        workingOn: { id: s.g1, ref },
        until: await affinityUntil(s.outside),
      },
    });
    expect(v?.reason).toMatch(
      new RegExp(`^Waits for Ann, who works on ${ref}, until ${CLOCK} at the latest\\.$`),
    );
    expect(await agree(s.other, s.outside)).toBe(false);
    await agreement(s, s.outside);
  });

  it('group reservation, holder busy in the group: waits for Ann until the reservation ends (T2)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.g1);
    const ref = await refOf(s.g1);
    const v = await workability(s.g2);
    expect(v?.heldFor).toEqual({
      agentId: s.holder.id,
      name: 'Ann',
      hold: 'group',
      state: 'busy',
      workingOn: { id: s.g1, ref },
      until: await groupUntil(s),
    });
    expect(v?.reason).toMatch(
      new RegExp(`^Waits for Ann, who works on ${ref}, until ${CLOCK} at the latest\\.$`),
    );
    expect(await agree(s.other, s.g2)).toBe(false);
    await agreement(s, s.g2);
  });

  it('group reservation, holder free and offline 5 minutes: waits until the offline grace ends (T3a)', async () => {
    const s = await setup();
    const ws = await ownWorkstation(s.holder);
    await seen(ws, 5 * MIN);
    const lastSeen = new Date(
      (await q('SELECT last_seen_at FROM workstations WHERE id=$1', [ws]))[0]!.last_seen_at,
    );
    const v = await workability(s.g2);
    expect(v).toMatchObject({
      ok: false,
      level: 'waiting',
      heldFor: { name: 'Ann', hold: 'group', state: 'offline', workingOn: null },
    });
    expect(v?.heldFor?.until).toBe(new Date(lastSeen.getTime() + 10 * MIN).toISOString());
    expect(v?.reason).toMatch(new RegExp(`^Waits for Ann, who is offline, until ${CLOCK} at the latest\\.$`));
    expect(await agree(s.other, s.g2)).toBe(false);
    await agreement(s, s.g2);
  });

  it('affinity, holder offline: waits for Ann until the affinity ends (T3b)', async () => {
    const s = await setup();
    const ws = await ownWorkstation(s.holder);
    await seen(ws, 30 * MIN);
    await affinity(s.outside, s.holder, '2 hours');
    expect((await workability(s.outside))?.heldFor).toMatchObject({
      hold: 'affinity',
      state: 'offline',
      until: await affinityUntil(s.outside),
    });
    expect(await agree(s.other, s.outside)).toBe(false);
    await agreement(s, s.outside);
  });

  it('paused holder: the hold is released, Bob may take the card and it reads ok (T3c)', async () => {
    const s = await setup();
    await affinity(s.outside, s.holder, '4 hours');
    await q('UPDATE agents SET paused_at=now() WHERE id=$1', [s.holder.id]);
    for (const card of [s.g2, s.outside]) {
      expect(await workability(card)).toEqual({ ok: true });
      expect(await agree(s.other, card)).toBe(true);
      await agreement(s, card);
    }
  });

  it('paused holder and nobody else: names Ann as paused, no hold, nobody may take it (T3d)', async () => {
    const s = await setup();
    await q(`UPDATE agents SET status='retired' WHERE id=$1`, [s.other.id]);
    await q('UPDATE agents SET paused_at=now() WHERE id=$1', [s.holder.id]);
    const v = await workability(s.g2);
    expect(v).toMatchObject({ ok: false, level: 'waiting' });
    expect(v?.heldFor).toBeUndefined();
    expect(v?.reason).toContain('Ann is paused. The card starts when Ann is resumed.');
    expect(v?.hire).toBeUndefined();
    // the candidate query leaves pause to the dispatcher's pass (dispatcher.ts): nobody unpaused may take it
    await agreement(s, s.g2);
  });

  it('only builder paused on an unheld card: paused, and ok once another builder may take it (T12)', async () => {
    const s = await setup();
    await q(`UPDATE agents SET status='retired' WHERE id=$1`, [s.other.id]);
    await q('UPDATE agents SET paused_at=now() WHERE id=$1', [s.holder.id]);
    const v = await workability(s.outside);
    expect(v).toMatchObject({ ok: false, level: 'waiting' });
    expect(v?.reason).toMatch(/Ann is paused.*resumed/);
    expect(v?.heldFor).toBeUndefined();
    await agreement(s, s.outside);
    await q(`UPDATE agents SET status='active' WHERE id=$1`, [s.other.id]);
    expect(await workability(s.outside)).toEqual({ ok: true });
    expect(await agree(s.other, s.outside)).toBe(true);
    await agreement(s, s.outside);
  });

  it('holder free and allowed: the same answer as without the hold (T4)', async () => {
    const s = await setup();
    await affinity(s.outside, s.holder, '4 hours');
    const heldGroup = await workability(s.g2);
    const heldAffinity = await workability(s.outside);
    expect(heldGroup).toEqual({ ok: true });
    expect(heldAffinity).toEqual({ ok: true });
    await agreement(s, s.g2);
    await agreement(s, s.outside);
    await q('DELETE FROM card_groups WHERE project_id=$1', [s.projectId]);
    await q('UPDATE cards SET affinity_agent_id=NULL, affinity_until=NULL WHERE id=$1', [s.outside]);
    expect(await workability(s.g2)).toEqual(heldGroup);
    expect(await workability(s.outside)).toEqual(heldAffinity);
    // the same through the board: no warning, the group notice still says who it is reserved for
    const board = await getBoard(ctx(), w.owner.id, s.projectId);
    expect(board.columns.flatMap((c) => c.cards).find((c) => c.id === s.g2)?.workability).toBeUndefined();
  });

  it('expired affinity and reservation, holder busy: judged as unheld, Bob may take them (T5)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.g1);
    await affinity(s.outside, s.holder, '-1 minute');
    await q(`UPDATE card_groups SET until=now() - interval '1 minute' WHERE project_id=$1`, [s.projectId]);
    for (const card of [s.g2, s.outside]) {
      expect(await workability(card)).toEqual({ ok: true });
      expect(await agree(s.other, card)).toBe(true);
      await agreement(s, card);
    }
  });

  it('holder may not take the card (outside its risk tiers): the hold does not count (T6)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.g1);
    await affinity(s.outside, s.holder, '4 hours');
    await q(`UPDATE cards SET risk_tier='large' WHERE id = ANY($1::uuid[])`, [[s.g2, s.outside]]);
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["small"]}'::jsonb WHERE id=$1`, [
      s.holder.id,
    ]);
    for (const card of [s.g2, s.outside]) {
      expect(await workability(card)).toEqual({ ok: true });
      expect(await agree(s.other, card)).toBe(true);
      await agreement(s, card);
    }
  });

  it('board tile and card detail carry the hold (T8)', async () => {
    const s = await setup();
    await busyWith(s.holder, s.g1);
    const board = await getBoard(ctx(), w.owner.id, s.projectId);
    const tile = board.columns.flatMap((c) => c.cards).find((c) => c.id === s.g2);
    expect(tile?.workability?.heldFor).toMatchObject({ name: 'Ann', state: 'busy', hold: 'group' });
    const detail = await getCardDetail(ctx(), w.owner.id, s.g2);
    expect(detail.workability?.heldFor).toMatchObject({ name: 'Ann', state: 'busy', hold: 'group' });
    expect(detail.workability?.reason).toBe(tile?.workability?.reason);
  });

  it('holder online and free but its computer lacks the repository: waits for Ann and says why (T9)', async () => {
    const s = await setup();
    const ws = await ownWorkstation(s.holder);
    await seen(ws, 0);
    await q('DELETE FROM workstation_repos WHERE workstation_id=$1', [ws]);
    const v = await workability(s.g2);
    expect(v?.heldFor).toMatchObject({ name: 'Ann', state: 'unavailable', hold: 'group', workingOn: null });
    expect(v?.heldFor?.detail).toBeTruthy();
    expect(v?.reason).toContain('Ann cannot start it now: ');
    expect(await agree(s.other, s.g2)).toBe(false);
    await agreement(s, s.g2);
  });

  it("the runner's last rejection does not hide a held verdict, and shows for a free holder (T10)", async () => {
    const s = await setup();
    const rejection = JSON.stringify({ reason: 'branch', detail: 'boom', kind: 'other' });
    await q('UPDATE cards SET last_rejection=$2::jsonb WHERE id=$1', [s.g2, rejection]);
    expect((await workability(s.g2))?.reason).toBe('Last attempt failed: boom');
    await busyWith(s.holder, s.g1);
    expect((await workability(s.g2))?.heldFor?.state).toBe('busy');
  });

  it('the unclaimed signal stays silent for a busy holder and raises for an offline one (T11)', async () => {
    const s = await setup();
    await q(`UPDATE cards SET queued_at=now() - interval '2 hours' WHERE id=$1`, [s.g2]);
    await busyWith(s.holder, s.g1);
    const unclaimed = async () =>
      (await detectUnclaimed(ctx(), ctx().clock.now())).some((d) => d.subject.cardId === s.g2);
    expect(await unclaimed()).toBe(false);
    await release(s.g1);
    const ws = await ownWorkstation(s.holder);
    await seen(ws, 5 * MIN);
    expect((await workability(s.g2))?.heldFor?.state).toBe('offline');
    expect(await unclaimed()).toBe(true);
  });
});
