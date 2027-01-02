import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cardDependRpc } from '../src/commands/card-facts.ts';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { orderGateRefusal, queueExecute } from '../src/commands/finalize.ts';
import { agentView, isCandidate } from '../src/dispatcher/candidates.ts';
import { claim } from '../src/dispatcher/claim.ts';
import {
  dependencyHoldsStage,
  dependencyStates,
  orderBuildsAhead,
  orderBuildsAheadSql,
  orderGate,
} from '../src/dispatcher/dependencies.ts';
import { orderGatePass } from '../src/dispatcher/order-gate.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, ok, type World } from './helpers/world.ts';

// Dependency kinds: 'code' (needs the code, the rule before kinds) and 'order' (only the order: built ahead, held before
// Finalize, re-checked when the other card landed after it was verified).

let w: World;
beforeAll(async () => {
  // `lean`: new cards start on `code` v6 (the lean team flow, whose reviews rebase: cards are built ahead there); the
  // classic tests move their card to v5 or v2.
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, lean: true });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const viewOf = async (agentId: string) =>
  agentView((await q('SELECT * FROM agents WHERE id=$1', [agentId]))[0]!, []);
const kindOf = async (cardId: string, depId: string) =>
  (
    await q('SELECT kind FROM card_dependencies WHERE card_id=$1 AND depends_on_card_id=$2', [cardId, depId])
  )[0]?.kind as string | undefined;

async function reset() {
  await q(
    'TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages, agents CASCADE',
  );
  await q('UPDATE projects SET next_card_number = 1');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

/** One agent per role the stages need. */
async function team() {
  return {
    builder: await w.hire('Bea', 'builder', 'senior', { capacity: 4 }),
    reviewer: await w.hire('Rex', 'reviewer', 'senior', { capacity: 4 }),
    tester: await w.hire('Tia', 'tester', 'senior', { capacity: 4 }),
    ba: await w.hire('Bo', 'ba', 'senior', { capacity: 4 }),
  };
}

/** A, still open (in Test, worked by nobody we dispatch), and B waiting for it with `kind` (absent: no kind sent). */
async function pair(kind?: 'code' | 'order') {
  const a = await w.card({ title: 'Base work' });
  await q(`UPDATE cards SET stage='test', status='blocked' WHERE id=$1`, [a.id]);
  const b = await w.card({
    title: 'Builds on it',
    dependencies: [a.id],
    ...(kind ? { dependencyKinds: { [a.id]: kind } } : {}),
  });
  return { a, b };
}
/** The card moves to `stage` (a stage change ends the builder affinity, as the projection does). */
const at = (id: string, stage: string) =>
  q(
    `UPDATE cards SET stage=$2, status='queued', claim_id=NULL, affinity_agent_id=NULL, affinity_until=NULL WHERE id=$1`,
    [id, stage],
  );
/** The card lands (merged with its code) at `when` (the projection's stamp is tested on its own). */
const land = (id: string, when = "now() - interval '1 minute'") =>
  q(
    `UPDATE cards SET stage='done', status='done', merged_into_working_at=${when}, landed_at=${when} WHERE id=$1`,
    [id],
  );
/**
 * A handoff of `stage` with `outcome` on the card, `ago` before now; with `startedAgo`, made in a shift that started that
 * long before now.
 */
async function handoffAt(cardId: string, stage: string, outcome: string, ago: string, startedAgo?: string) {
  let shiftId: string | null = null;
  if (startedAgo) {
    shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
       SELECT $1, c.org_id, (SELECT id FROM agents ORDER BY name LIMIT 1), $3, c.id, 'card', $4, 'ended', 'claude', 'm',
              now() - $5::interval
         FROM cards c WHERE c.id = $2`,
      [shiftId, cardId, w.workstationId, stage, startedAgo],
    );
  }
  await q(
    `INSERT INTO card_handoffs (id, card_id, shift_id, stage, outcome, note, event_seq, created_at)
     VALUES ($1,$2,$3,$4,$5,'n',0, now() - $6::interval)`,
    [randomUUID(), cardId, shiftId, stage, outcome, ago],
  );
}
const roleFor: Record<string, 'builder' | 'reviewer' | 'tester' | 'ba'> = {
  build: 'builder',
  review: 'reviewer',
  test: 'tester',
  finalize: 'ba',
};

describe('dependency kinds', () => {
  it('stores the kind given on create, returns it on the card and keeps it when the set is sent again (AC1)', async () => {
    await reset();
    const { a, b } = await pair('order');
    expect(await kindOf(b.id, a.id)).toBe('order');
    const read = await ok<any>(w.t.req('GET', `/api/cards/${b.id}`, { cookie: w.owner.cookie }));
    expect(read.card.dependencies[0]).toMatchObject({ cardId: a.id, kind: 'order' });
    // a re-sent set without kinds keeps the kind and who set it
    const before = (await q('SELECT * FROM card_dependencies WHERE card_id=$1', [b.id]))[0]!;
    await ok(
      w.t.req('PATCH', `/api/cards/${b.id}`, { cookie: w.owner.cookie, body: { dependencies: [a.id] } }),
    );
    const after = (await q('SELECT * FROM card_dependencies WHERE card_id=$1', [b.id]))[0]!;
    expect(after.kind).toBe('order');
    expect(after.added_at).toEqual(before.added_at);
    // a kind-only change
    await ok(
      w.t.req('PATCH', `/api/cards/${b.id}`, {
        cookie: w.owner.cookie,
        body: { dependencyKinds: { [a.id]: 'code' } },
      }),
    );
    expect(await kindOf(b.id, a.id)).toBe('code');
  });

  it('refuses a kind for a card that is not a dependency', async () => {
    await reset();
    const { a } = await pair('order');
    const other = await w.card({ title: 'other' });
    const res = await w.t.req('PATCH', `/api/cards/${other.id}`, {
      cookie: w.owner.cookie,
      body: { dependencyKinds: { [a.id]: 'order' } },
    });
    expect(res.status).toBe(400);
  });

  it('a dependency with no kind is needs the code: B is not dispatched to build before A has landed (AC3, AC5)', async () => {
    await reset();
    const t = await team();
    for (const kind of [undefined, 'code'] as const) {
      const { a, b } = await pair(kind);
      expect(await kindOf(b.id, a.id)).toBe('code');
      await at(b.id, 'build');
      expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b.id)).toBe(false);
      const wk = (await cardWorkability(ctx(), [await cardRow(b.id)])).get(b.id);
      expect(wk).toMatchObject({ level: 'blocked', waitsFor: [a.ref] });
      await land(a.id);
      expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b.id)).toBe(true);
    }
  });

  it('the projection stamps landed_at the first time a card counts as landed, and keeps it', async () => {
    await reset();
    const a = await w.card({ title: 'A' });
    await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [a.id]);
    expect((await cardRow(a.id)).landed_at).toBeNull();
    await w.card({ title: 'any event' });
    const first = (await cardRow(a.id)).landed_at;
    expect(first).not.toBeNull();
    await w.card({ title: 'another event' });
    expect((await cardRow(a.id)).landed_at).toEqual(first);
  });

  it('a row written without a kind column value reads as needs the code (migration default)', async () => {
    await reset();
    const a = await w.card({ title: 'A' });
    const b = await w.card({ title: 'B' });
    await q('INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1,$2)', [b.id, a.id]);
    expect(await kindOf(b.id, a.id)).toBe('code');
  });

  it("'only the order': B runs build, review and test while A is open, and waits at Finalize (AC4)", async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    // the lean Test stage otherwise waits for a test environment, which is not what this test is about
    await q('UPDATE projects SET test_without_environment = true');
    for (const stage of ['build', 'review', 'test']) {
      await at(b.id, stage);
      const agent = t[roleFor[stage] as keyof typeof t];
      expect(await isCandidate(ctx().pool, await viewOf(agent.id), b.id), stage).toBe(true);
      const wk = (await cardWorkability(ctx(), [await cardRow(b.id)])).get(b.id);
      expect(wk?.level, stage).not.toBe('blocked');
    }
    await at(b.id, 'finalize');
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(false);
    const wk = (await cardWorkability(ctx(), [await cardRow(b.id)])).get(b.id);
    expect(wk).toMatchObject({ level: 'blocked', waitsFor: [a.ref] });
    expect(wk?.reason).toContain('before it merges');
    // A landed before B's review shift started (review rebases at its start): the reviewed commit had A's code, B goes
    // on by itself
    await handoffAt(b.id, 'review', 'approve', '1 second', '30 minutes');
    await land(a.id, "now() - interval '1 hour'");
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(true);
    expect(await orderGateRefusal(ctx().pool, await cardRow(b.id))).toBeNull();
  });

  it('A lands after B was reviewed: B goes back to Build for free, and merges after the re-check (AC7)', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    await q('UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1', [b.id, t.builder.id]);
    await handoffAt(b.id, 'build', 'handoff', '2 hours');
    await handoffAt(b.id, 'review', 'approve', '90 minutes');
    await at(b.id, 'finalize');
    await land(a.id, "now() - interval '1 minute'");
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(false);
    const refusal = await orderGateRefusal(ctx().pool, await cardRow(b.id));
    expect(refusal?.code).toBe('dependency_recheck_due');
    expect(await orderGatePass(ctx())).toBe(1);
    const moved = await cardRow(b.id);
    expect(moved).toMatchObject({ stage: 'build', status: 'queued', rework_round: 0 });
    expect(moved.affinity_agent_id).toBe(t.builder.id);
    const tr = await q(`SELECT reason FROM card_transitions WHERE card_id=$1 ORDER BY at DESC LIMIT 1`, [
      b.id,
    ]);
    expect(tr[0]!.reason).toBe('DependencyRecheckDue');
    const note = await q(
      `SELECT m.body FROM thread_messages m JOIN threads th ON th.id = m.thread_id WHERE th.card_id=$1 AND m.body LIKE '%goes back to Build%'`,
      [b.id],
    );
    expect(note).toHaveLength(1);
    // the sweep is idempotent
    expect(await orderGatePass(ctx())).toBe(0);
    // re-built and re-reviewed with A's code: B may merge
    await handoffAt(b.id, 'review', 'approve', '0 seconds');
    await at(b.id, 'finalize');
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(true);
    expect(await orderGatePass(ctx())).toBe(0);
  });

  it('A lands while B is in its review shift: the approval does not cover A, B is checked again (AC7)', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    // B's review shift started (and rebased) 30 minutes ago, A landed 10 minutes ago, the approval came a minute ago
    await handoffAt(b.id, 'build', 'handoff', '2 hours', '3 hours');
    await handoffAt(b.id, 'review', 'approve', '1 minute', '30 minutes');
    await at(b.id, 'finalize');
    await land(a.id, "now() - interval '10 minutes'");
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(false);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).toBe('dependency_recheck_due');
    await expect(queueExecute(ctx().pool as never, await cardRow(b.id), 'merge')).rejects.toThrow();
    expect(await orderGatePass(ctx())).toBe(1);
    expect((await cardRow(b.id)).stage).toBe('build');
  });

  it('B was built ahead, then the kind changed to needs the code: A landing still sends B back for the re-check (AC7)', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    await q('UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1', [b.id, t.builder.id]);
    // B is built and reviewed while A is open, and reaches Test; then the BA marks the dependency 'needs the code'
    await handoffAt(b.id, 'build', 'handoff', '3 hours', '4 hours');
    await handoffAt(b.id, 'review', 'approve', '2 hours', '150 minutes');
    await at(b.id, 'test');
    await q('UPDATE projects SET test_without_environment = true');
    expect(await isCandidate(ctx().pool, await viewOf(t.tester.id), b.id)).toBe(true);
    await ok(
      w.t.req('PATCH', `/api/cards/${b.id}`, {
        cookie: w.owner.cookie,
        body: { dependencyKinds: { [a.id]: 'code' } },
      }),
    );
    expect(await kindOf(b.id, a.id)).toBe('code');
    // B is now held at Test until A lands; A lands, B's test passes on its reviewed commit and B reaches Finalize
    expect(await isCandidate(ctx().pool, await viewOf(t.tester.id), b.id)).toBe(false);
    await land(a.id, "now() - interval '1 hour'");
    await handoffAt(b.id, 'test', 'pass', '10 minutes', '30 minutes');
    await at(b.id, 'finalize');
    const gate = await orderGate(ctx().pool, b);
    expect(gate.waitingFor).toEqual([]);
    expect(gate.recheck.map((d) => d.ref)).toEqual([a.ref]);
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(false);
    await expect(queueExecute(ctx().pool as never, await cardRow(b.id), 'merge')).rejects.toThrow();
    expect(await orderGatePass(ctx())).toBe(1);
    expect(await cardRow(b.id)).toMatchObject({ stage: 'build', status: 'queued' });
  });

  it('a needs-the-code dependency that landed before B was built never asks for a re-check', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('code');
    await land(a.id, "now() - interval '5 hours'");
    await handoffAt(b.id, 'build', 'handoff', '3 hours', '4 hours');
    await handoffAt(b.id, 'review', 'approve', '2 hours', '150 minutes');
    await at(b.id, 'finalize');
    expect((await orderGate(ctx().pool, b)).recheck).toEqual([]);
    expect(await orderGateRefusal(ctx().pool, await cardRow(b.id))).toBeNull();
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(true);
    expect(await orderGatePass(ctx())).toBe(0);
  });

  it('the re-check build starts on the working branch: its claim rebases, a plain rework build does not (AC7)', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    await q(
      `UPDATE cards SET worktree_path='/w/b', branch_name='b-branch', home_workstation_id=$2 WHERE id=$1`,
      [b.id, w.workstationId],
    );
    await handoffAt(b.id, 'build', 'handoff', '2 hours', '3 hours');
    await handoffAt(b.id, 'review', 'approve', '90 minutes', '100 minutes');
    await at(b.id, 'build');
    const claimB = async () => {
      const r = await claim(ctx(), { cardId: b.id, agentId: t.builder.id, expectedStage: 'build' });
      expect(r).not.toBeNull();
      await q(
        `UPDATE cards SET claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                status='queued' WHERE id=$1`,
        [b.id],
      );
      return r!;
    };
    // a rework build with A still open: no rebase (build does not rebase)
    expect((await claimB()).rebase).toBe(false);
    // A landed after B's approval: the gate sends B back, and the re-check build rebases onto the working branch
    await at(b.id, 'finalize');
    await land(a.id, "now() - interval '1 minute'");
    expect(await orderGatePass(ctx())).toBe(1);
    expect((await claimB()).rebase).toBe(true);
    // once that build handed off (its checks ran on A's code), the rule no longer holds
    await handoffAt(b.id, 'build', 'handoff', '0 seconds', '0 seconds');
    expect((await orderGate(ctx().pool, b)).recheck).toEqual([]);
  });

  it('a re-check rebase that conflicted is not tried again: the next build claim does not rebase (AC7)', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    await q(
      `UPDATE cards SET worktree_path='/w/b', branch_name='b-branch', home_workstation_id=$2 WHERE id=$1`,
      [b.id, w.workstationId],
    );
    await handoffAt(b.id, 'build', 'handoff', '2 hours', '3 hours');
    await handoffAt(b.id, 'review', 'approve', '90 minutes', '100 minutes');
    await at(b.id, 'finalize');
    await land(a.id, "now() - interval '1 minute'");
    expect(await orderGatePass(ctx())).toBe(1);
    const claimB = async () => {
      const r = await claim(ctx(), { cardId: b.id, agentId: t.builder.id, expectedStage: 'build' });
      expect(r).not.toBeNull();
      await q(
        `UPDATE cards SET claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
                status='queued' WHERE id=$1`,
        [b.id],
      );
      return r!;
    };
    expect((await claimB()).rebase).toBe(true);
    // that rebase conflicted: the card is back in Build for the builder to merge the working branch by hand
    const row = await cardRow(b.id);
    const conflict = () =>
      ctx().store.append([
        {
          streamId: streamId.card(b.id),
          event: {
            type: 'RebaseConflict',
            payload: {
              cardId: b.id,
              stage: 'build',
              baseBranch: 'development',
              conflictedFiles: ['a.ts'],
              realConflict: true,
            },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(row.org_id, row.project_id),
        },
      ]);
    await conflict();
    await q(`UPDATE cards SET status='queued' WHERE id=$1`, [b.id]);
    expect((await cardRow(b.id)).stage).toBe('build');
    // the re-check is still due (no build handoff yet), but the claim no longer rebases
    expect((await orderGate(ctx().pool, b)).recheck).not.toEqual([]);
    expect((await claimB()).rebase).toBe(false);
    expect((await claimB()).rebase).toBe(false);
  });

  it('a reopened card loses its landed_at stamp, and its next landing is stamped again (AC7)', async () => {
    await reset();
    const a = await w.card({ title: 'A' });
    await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [a.id]);
    await w.card({ title: 'any event' });
    expect((await cardRow(a.id)).landed_at).not.toBeNull();
    await q(`UPDATE cards SET status='queued', stage='build', merged_into_working_at=NULL WHERE id=$1`, [
      a.id,
    ]);
    await w.card({ title: 'another event' });
    expect((await cardRow(a.id)).landed_at).toBeNull();
    await q(`UPDATE cards SET merged_into_working_at=now() WHERE id=$1`, [a.id]);
    await w.card({ title: 'a third event' });
    expect((await cardRow(a.id)).landed_at).not.toBeNull();
  });

  it('A <- B <- C, all only the order: neither lands before its dependency, and they land A, B, C (AC6)', async () => {
    await reset();
    const t = await team();
    const a = await w.card({ title: 'A' });
    await q(`UPDATE cards SET stage='test', status='blocked' WHERE id=$1`, [a.id]);
    const b = await w.card({ title: 'B', dependencies: [a.id], dependencyKinds: { [a.id]: 'order' } });
    const c = await w.card({ title: 'C', dependencies: [b.id], dependencyKinds: { [b.id]: 'order' } });
    // B and C are built and reviewed while A is in Test
    for (const card of [b, c]) {
      await at(card.id, 'build');
      expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), card.id)).toBe(true);
      await handoffAt(card.id, 'review', 'approve', '3 hours');
      await at(card.id, 'finalize');
    }
    const mayLand = async (id: string) => isCandidate(ctx().pool, await viewOf(t.ba.id), id);
    expect([await mayLand(b.id), await mayLand(c.id)]).toEqual([false, false]);
    // every landing path asserts the gate
    await expect(queueExecute(ctx().pool as never, await cardRow(b.id), 'merge')).rejects.toThrow(
      /waits for/,
    );
    await land(a.id, "now() - interval '2 hours'"); // after B's and C's reviews
    // B: re-check is due (A landed after B's review), then B may land; C still waits for B
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).toBe('dependency_recheck_due');
    expect(await mayLand(c.id)).toBe(false);
    expect((await orderGateRefusal(ctx().pool, await cardRow(c.id)))?.code).toBe('waits_for_dependency');
    await orderGatePass(ctx());
    await handoffAt(b.id, 'review', 'approve', '0 seconds');
    await at(b.id, 'finalize');
    expect(await mayLand(b.id)).toBe(true);
    expect(await mayLand(c.id)).toBe(false);
    await land(b.id, "now() - interval '1 second'");
    expect((await orderGateRefusal(ctx().pool, await cardRow(c.id)))?.code).toBe('dependency_recheck_due');
    await orderGatePass(ctx());
    await handoffAt(c.id, 'review', 'approve', '0 seconds');
    await at(c.id, 'finalize');
    expect(await mayLand(c.id)).toBe(true);
    await land(c.id, 'now()');
    const landed = await q('SELECT title FROM cards WHERE id = ANY($1) ORDER BY landed_at', [
      [a.id, b.id, c.id],
    ]);
    expect(landed.map((x) => x.title)).toEqual(['A', 'B', 'C']);
  });

  it('the requestFinalize button answers 409 while the order holds', async () => {
    await reset();
    const { b } = await pair('order');
    await at(b.id, 'finalize');
    const res = await w.t.req('POST', `/api/cards/${b.id}/finalize`, { cookie: w.owner.cookie, body: {} });
    expect(res.status).toBe(409);
  });

  it('orderGate lists every unlanded dependency, whatever its kind', async () => {
    await reset();
    const a1 = await w.card({ title: 'A1' });
    const a2 = await w.card({ title: 'A2' });
    const b = await w.card({
      title: 'B',
      dependencies: [a1.id, a2.id],
      dependencyKinds: { [a2.id]: 'order' },
    });
    const g = await orderGate(ctx().pool, b);
    expect(g.waitingFor.map((d) => [d.ref, d.kind])).toEqual([
      [a1.ref, 'code'],
      [a2.ref, 'order'],
    ]);
    expect(g.recheck).toEqual([]);
  });
});

describe("'only the order' on a workflow whose review does not rebase (classic code v1 to v5)", () => {
  const codeVersion = async (version: number) =>
    (
      await q(`SELECT id FROM workflow_versions WHERE org_id IS NULL AND key='code' AND version=$1`, [
        version,
      ])
    )[0]!.id as string;

  it('builds ahead only where every review rebases and there is a Finalize; SQL and TS agree on every workflow', async () => {
    const all = await q(
      `SELECT wv.key, wv.version, wv.definition, ${orderBuildsAheadSql('c')} AS sql
         FROM workflow_versions wv CROSS JOIN LATERAL (SELECT wv.id AS workflow_version_id) c`,
    );
    expect(all.length).toBeGreaterThan(0);
    for (const r of all) expect(!!r.sql, `${r.key} v${r.version}`).toBe(orderBuildsAhead(r.definition));
    const code = new Map(all.filter((r) => r.key === 'code').map((r) => [r.version as number, !!r.sql]));
    for (const v of [1, 2, 3, 4, 5]) expect(code.get(v), `code v${v}`).toBe(false);
    for (const v of [6, 7, 8, 9]) if (code.has(v)) expect(code.get(v), `code v${v}`).toBe(true);
    expect(code.get(6)).toBe(true);
  });

  it('orderBuildsAhead: a review stage without rebaseBefore, no review, or no Finalize fail closed', () => {
    const review = (rebaseBefore?: boolean) => ({
      id: 'review',
      outcomes: [{ event: 'ReviewApproved' }],
      ...(rebaseBefore === undefined ? {} : { rebaseBefore }),
    });
    const fin = { id: 'finalize', outcomes: [{ event: 'StageCompleted' }] };
    const def = (stages: unknown[]) => ({ stages }) as never;
    expect(orderBuildsAhead(def([review(true), fin]))).toBe(true);
    expect(orderBuildsAhead(def([review(true), { ...review(false), id: 'merge_review' }, fin]))).toBe(false);
    expect(orderBuildsAhead(def([review(), fin]))).toBe(false);
    expect(orderBuildsAhead(def([fin]))).toBe(false);
    expect(orderBuildsAhead(def([review(true)]))).toBe(false);
  });

  it('B is held like needs the code at every stage until A lands, and the card still shows the recorded kind', async () => {
    await reset();
    const t = await team();
    const { a, b } = await pair('order');
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [b.id, await codeVersion(5)]);
    expect(await kindOf(b.id, a.id)).toBe('order');
    const [st] = await dependencyStates(ctx().pool, b.id);
    expect(st).toMatchObject({ kind: 'order', actsAs: 'code' });
    for (const stage of ['build', 'review', 'test', 'finalize']) {
      await at(b.id, stage);
      const agent = t[roleFor[stage] as keyof typeof t];
      expect(await isCandidate(ctx().pool, await viewOf(agent.id), b.id), stage).toBe(false);
      const wk = (await cardWorkability(ctx(), [await cardRow(b.id)])).get(b.id);
      expect(wk, stage).toMatchObject({ level: 'blocked', waitsFor: [a.ref] });
      expect(wk?.reason, stage).not.toContain('before it merges');
    }
    const read = await ok<any>(w.t.req('GET', `/api/cards/${b.id}`, { cookie: w.owner.cookie }));
    expect(read.card.dependencies[0]).toMatchObject({ cardId: a.id, kind: 'order' });
    // the same card on the lean flow is built ahead
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [b.id, await codeVersion(6)]);
    await at(b.id, 'build');
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b.id)).toBe(true);
    expect((await dependencyStates(ctx().pool, b.id))[0]).toMatchObject({ kind: 'order', actsAs: 'order' });
    // back on classic: once A has landed, B's build starts on a working branch that has A's code
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [b.id, await codeVersion(5)]);
    await land(a.id);
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b.id)).toBe(true);
  });

  it('a classic design before A lands does not cut a card branch ahead of A; a lean one does', async () => {
    await reset();
    const architect = await w.hire('Ari', 'architect', 'senior', { capacity: 4 });
    const { a, b } = await pair('order');
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [b.id, await codeVersion(2)]);
    await at(b.id, 'investigate');
    expect(await isCandidate(ctx().pool, await viewOf(architect.id), b.id)).toBe(false);
    expect((await dependencyStates(ctx().pool, b.id))[0]).toMatchObject({ ref: a.ref, actsAs: 'code' });
    // on the lean flow the design cuts its branch at once
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [b.id, await codeVersion(6)]);
    expect(await isCandidate(ctx().pool, await viewOf(architect.id), b.id)).toBe(true);
    const r = await claim(ctx(), { cardId: b.id, agentId: architect.id, expectedStage: 'investigate' });
    expect(r?.worktree).toMatchObject({ created: true });
    expect(r?.worktree?.readOnly).toBeUndefined();
  });

  it('a held classic design stays held while its only-the-order dependency is open, and is released when it lands', async () => {
    await reset();
    const { a, b } = await pair('order');
    await q(`UPDATE cards SET workflow_version_id=$2, stage='investigate', status='held' WHERE id=$1`, [
      b.id,
      await codeVersion(2),
    ]);
    // any later event runs the release: A is open and 'only the order' acts as 'needs the code' here
    await w.card({ title: 'any event' });
    expect((await cardRow(b.id)).status).toBe('held');
    await land(a.id);
    await w.card({ title: 'another event' });
    expect((await cardRow(b.id)).status).toBe('queued');
    // on the lean flow the same held design is released at once: it builds ahead of A
    const { b: lean } = await pair('order');
    await q(`UPDATE cards SET stage='investigate', status='held' WHERE id=$1`, [lean.id]);
    await w.card({ title: 'one more event' });
    expect((await cardRow(lean.id)).status).toBe('queued');
  });
});

describe('dependencyHoldsStage', () => {
  const card = (stage: string) => ({ stage, repo_id: 'r', worktree_path: '/w', worktree_card_id: null });
  it('order holds only at finalize; code (and a missing kind) holds every stage the gate covers', () => {
    expect(dependencyHoldsStage('order', card('build'), 'builder', true)).toBe(false);
    expect(dependencyHoldsStage('order', card('test'), 'tester', true)).toBe(false);
    expect(dependencyHoldsStage('order', card('finalize'), 'ba', true)).toBe(true);
    expect(dependencyHoldsStage('code', card('build'), 'builder', true)).toBe(true);
    expect(dependencyHoldsStage(undefined, card('build'), 'builder', true)).toBe(true);
    expect(dependencyHoldsStage('code', card('planning'), 'planner', true)).toBe(false);
  });
  it('a workflow that cannot build ahead (no Finalize, or a review without rebase) treats order as code', () => {
    expect(dependencyHoldsStage('order', card('build'), 'builder', false)).toBe(true);
  });
});

describe('aom block --on dependency --kind (card.depend)', () => {
  const shiftOf = async (agentId: string, cardId: string) => ({ agent_id: agentId, card_id: cardId });

  it('the BA adds with a kind and changes it; a builder is still refused; a bad kind is refused (AC2)', async () => {
    await reset();
    const ba = await w.hire('Bo', 'ba', 'senior');
    const builder = await w.hire('Bea', 'builder', 'senior');
    const a = await w.card({ title: 'A' });
    const b = await w.card({ title: 'B' });
    const shift = await shiftOf(ba.id, b.id);
    const [added, res] = await cardDependRpc(ctx(), shift as never, { on: a.ref, kind: 'order' });
    expect(added).toBe(true);
    expect(res).toMatchObject({ added: true, kind: 'order' });
    expect(await kindOf(b.id, a.id)).toBe('order');
    const [, again] = await cardDependRpc(ctx(), shift as never, { on: a.ref });
    expect(again).toMatchObject({ added: false, kind: 'order' });
    const [, changed] = await cardDependRpc(ctx(), shift as never, { on: a.ref, kind: 'code' });
    expect(changed).toMatchObject({ added: false, changed: true });
    expect(await kindOf(b.id, a.id)).toBe('code');
    const [bad, , badMsg] = await cardDependRpc(ctx(), shift as never, { on: a.ref, kind: 'later' });
    expect(bad).toBe(false);
    expect(badMsg).toContain('code or order');
    const [refused] = await cardDependRpc(ctx(), (await shiftOf(builder.id, b.id)) as never, {
      on: a.ref,
      kind: 'order',
    });
    expect(refused).toBe(false);
  });

  it('a new dependency without --kind is needs the code; a cycle is still refused', async () => {
    await reset();
    const ba = await w.hire('Bo', 'ba', 'senior');
    const a = await w.card({ title: 'A' });
    const b = await w.card({ title: 'B' });
    await cardDependRpc(ctx(), (await shiftOf(ba.id, b.id)) as never, { on: a.ref });
    expect(await kindOf(b.id, a.id)).toBe('code');
    const [cycle] = await cardDependRpc(ctx(), (await shiftOf(ba.id, a.id)) as never, {
      on: b.ref,
      kind: 'order',
    });
    expect(cycle).toBe(false);
  });
});
