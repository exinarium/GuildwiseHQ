import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildCeoBrief } from '../src/ceo/brief.ts';
import { operatorStep } from '../src/ceo/operator.ts';
import { buildSnapshot } from '../src/ceo/snapshot.ts';
import { ceoActive } from '../src/ceo/state.ts';
import { wakeCounts } from '../src/ceo/wake-counts.ts';
import { enqueueWake } from '../src/ceo/wakes.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Wake Ada for a change, not for a state she already knows (GWP-601). The operator pass is called directly, the signals
 * are put in by SQL: unclaimed cards are one condition whose members are the cards; a known set holds the wake back, a
 * grown or changed set wakes her, every other new condition still wakes her on the next pass, and the counts per reason
 * can be read.
 */
let w: World;
let org: string;
let ceoAgent: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  ceoAgent = await appoint(w, 'Ada Prime');
  org = w.owner.id;
  await keepOnline(w);
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset('check_ins') },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`DELETE FROM ba_signals WHERE org_id=$1`, [org]);
  await q(`DELETE FROM ceo_operator_log WHERE org_id=$1`, [org]);
  await q(`DELETE FROM ceo_wakes WHERE org_id=$1`, [org]);
  await q(`DELETE FROM ceo_wake_counts WHERE org_id=$1`, [org]);
});

const ctx = () => w.t.app.ctx;
/** One operator pass, five minutes after the last; Ada handles what woke her (so a pending wake does not coalesce). */
const step = async () => {
  w.t.clock.advance(5 * 60_000 + 1000);
  const r = await operatorStep(ctx(), w.t.clock.now());
  await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);
  return r;
};
const signal = async (
  kind: 'unclaimed' | 'blocked',
  card: { id: string; ref: string },
  level = 'blocked',
) => {
  const id = randomUUID();
  const now = w.t.clock.now();
  await q(
    `INSERT INTO ba_signals (id, org_id, project_id, kind, fingerprint, urgency, subject, evidence, count, status, first_seen_at, last_seen_at)
     VALUES ($1,$2,$3,$4,$5,'normal',$6,$7,1,'open',$8,$8)`,
    [
      id,
      org,
      w.projectId,
      kind,
      `${kind}:card:${card.id}`,
      JSON.stringify({ title: `${card.ref} is stuck`, cardId: card.id, cardRef: card.ref }),
      JSON.stringify({ level }),
      now,
    ],
  );
  return id;
};
const resolve = (kind: string) =>
  q(`UPDATE ba_signals SET status='resolved', resolved_at=$2 WHERE org_id=$1 AND kind=$3`, [
    org,
    w.t.clock.now(),
    kind,
  ]);
// A static unclaimed board is also a board that stands still (GWP-602): those wakes are its own condition, not counted here.
const operatorWakes = () =>
  q(
    `SELECT * FROM ceo_wakes WHERE org_id=$1 AND reason='operator_stuck' AND detail->>'cause' IS DISTINCT FROM 'board_still' ORDER BY created_at, id`,
    [org],
  );
const unclaimedRow = async () =>
  (
    await q(
      `SELECT * FROM ceo_operator_log WHERE org_id=$1 AND key='stuck:unclaimed' ORDER BY first_seen_at DESC`,
      [org],
    )
  )[0];
const newCard = async (title: string) => {
  const c = await w.card({ title });
  const ref = (await q('SELECT ref FROM cards WHERE id=$1', [c.id]))[0]?.ref as string;
  return { id: c.id as string, ref };
};

describe('operator wakes for unclaimed cards', () => {
  it('an unchanged set wakes once; a grown set, a changed level and a new condition wake on the next pass', async () => {
    const a = await newCard('Unclaimed A');
    const b = await newCard('Unclaimed B');
    await signal('unclaimed', a);
    await signal('unclaimed', b);

    await step();
    let wakes = await operatorWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.detail).toMatchObject({ cause: 'unclaimed', why: 'new' });
    expect((wakes[0]?.detail as any)?.cards.map((c: any) => c.ref).sort()).toEqual([a.ref, b.ref].sort());
    const row = await unclaimedRow();
    expect(row?.outcome).toBe('woke_ada');
    expect(Object.keys(row?.wake_members ?? {}).sort()).toEqual([a.id, b.id].sort());

    // Ten more passes with the same set: no new wake, each held and counted.
    for (let i = 0; i < 10; i++) await step();
    expect(await operatorWakes()).toHaveLength(1);
    expect((await unclaimedRow())?.status).toBe('open');

    // A third card joins: Ada is woken on the next pass, and told which card is new.
    const c = await newCard('Unclaimed C');
    await signal('unclaimed', c);
    await step();
    wakes = await operatorWakes();
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.detail).toMatchObject({ cause: 'unclaimed', why: 'changed', added: [c.ref] });
    expect((await unclaimedRow())?.did).toContain(`${c.ref} is new`);

    // A card's level changes (blocked -> waiting): a change, so a wake.
    await q(`UPDATE ba_signals SET evidence=$3 WHERE org_id=$1 AND subject->>'cardId'=$2`, [
      org,
      a.id,
      JSON.stringify({ level: 'waiting' }),
    ]);
    await step();
    expect(await operatorWakes()).toHaveLength(3);

    // A card is claimed (the set shrinks): no wake.
    await q(`UPDATE ba_signals SET status='resolved' WHERE org_id=$1 AND subject->>'cardId'=$2`, [org, b.id]);
    await step();
    expect(await operatorWakes()).toHaveLength(3);

    // Another kind of condition during the static set still wakes her on the next pass.
    const d = await newCard('Blocked D');
    await signal('blocked', d);
    await step();
    wakes = await operatorWakes();
    expect(wakes).toHaveLength(4);
    expect(wakes[3]?.detail).toMatchObject({ cause: 'blocked' });
    expect(wakes[3]?.subject_id).toBe(d.id);

    // Counts per reason: one wake for each change, a held count for every known pass.
    const counts = await wakeCounts(ctx().pool, org, new Date(w.t.clock.now().getTime() - 48 * 3_600_000));
    const unclaimed = counts.find((x) => x.reason === 'operator_stuck:unclaimed');
    expect(unclaimed).toMatchObject({ woken: 3 });
    expect(unclaimed?.held).toBeGreaterThanOrEqual(12);
    expect(counts.find((x) => x.reason === 'operator_stuck:blocked')).toMatchObject({ woken: 1 });
    const snap = await buildSnapshot(ctx(), org, 'wakes');
    expect(snap).toContain('## Wakes in the last 48 hours, by reason');
    expect(snap).toMatch(/operator_stuck:unclaimed woken 3 held \d+/);
  });

  it('a set that clears and comes back with the same cards within the cool-down does not wake, and stays listed', async () => {
    const a = await newCard('Flapping A');
    await signal('unclaimed', a);
    await step();
    expect(await operatorWakes()).toHaveLength(1);
    await resolve('unclaimed');
    await step();
    expect((await unclaimedRow())?.status).toBe('closed');
    await signal('unclaimed', a);
    await step();
    expect(await operatorWakes()).toHaveLength(1);
    const row = await unclaimedRow();
    expect(row).toMatchObject({
      status: 'open',
      outcome: 'woke_ada',
      did: 'Ada Prime already knew of it: no new wake.',
    });
  });

  it('a card that joins after Ada acted on the oldest one wakes her about the new card', async () => {
    const a = await newCard('Acted on A');
    await signal('unclaimed', a);
    await step();
    expect(await operatorWakes()).toHaveLength(1);
    // Ada reassigns A (it stays unclaimed); within the 30 minutes of that action, B joins the set.
    await q(
      `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, subject_kind, subject_id, created_at, event_seq)
       VALUES ($1,$2,'card.reassign','reassign','decided','done',0.9,$3,'card',$4,$5,0)`,
      [randomUUID(), org, randomUUID(), a.id, w.t.clock.now()],
    );
    const b = await newCard('Joins B');
    await signal('unclaimed', b);
    await step();
    const wakes = await operatorWakes();
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toMatchObject({ subject_id: b.id });
    expect(wakes[1]?.detail).toMatchObject({ cause: 'unclaimed', why: 'changed', added: [b.ref] });
    expect(Object.keys((await unclaimedRow())?.wake_members ?? {}).sort()).toEqual([a.id, b.id].sort());
    await q(`DELETE FROM ceo_actions WHERE org_id=$1 AND subject_id=$2`, [org, a.id]);
  });

  it('a wake held back by enqueueWake is not remembered: the change wakes Ada on a later pass', async () => {
    const a = await newCard('Held A');
    await signal('unclaimed', a);
    await step();
    const b = await newCard('Held B');
    await signal('unclaimed', b);
    // A wake about B already waits (not yet taken): the operator's wake coalesces into it and is held back.
    await q(
      `INSERT INTO ceo_wakes (org_id, reason, urgency, subject_kind, subject_id, subject_label, detail, created_at)
       VALUES ($1,'operator_stuck','normal','card',$2,$3,'{}',$4)`,
      [org, b.id, b.ref, w.t.clock.now()],
    );
    w.t.clock.advance(5 * 60_000 + 1000);
    await operatorStep(ctx(), w.t.clock.now());
    expect(await operatorWakes()).toHaveLength(2); // the first wake and the waiting one, nothing new
    let row = await unclaimedRow();
    expect(Object.keys(row?.wake_members ?? {})).toEqual([a.id]);
    expect(row?.did).toContain('held back');
    // The waiting wake is handled: the next pass still sees B as new and wakes Ada about it.
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);
    await step();
    const wakes = await operatorWakes();
    expect(wakes).toHaveLength(3);
    expect(wakes[2]?.detail).toMatchObject({ cause: 'unclaimed', why: 'changed', added: [b.ref] });
    row = await unclaimedRow();
    expect(Object.keys(row?.wake_members ?? {}).sort()).toEqual([a.id, b.id].sort());
    // Known from now on.
    await step();
    expect(await operatorWakes()).toHaveLength(3);
  });

  it('a raised unclaimed signal wakes nobody on the event path; it is counted as held', async () => {
    const a = await newCard('Event path');
    const signalId = randomUUID();
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.baSignal(signalId),
        event: {
          type: 'BaSignalRaised' as const,
          payload: {
            signalId,
            projectId: w.projectId,
            kind: 'unclaimed',
            fingerprint: `unclaimed:card:${a.id}`,
            urgency: 'normal',
            subject: { title: `${a.ref} is queued and nobody can take it`, cardId: a.id, cardRef: a.ref },
            evidence: { level: 'blocked' },
            count: 1,
          },
        },
        scope: { orgId: org, projectId: w.projectId, audience: 'project' as const },
        actor: { kind: 'system' as const, id: null },
      } as never,
    ]);
    await new Promise((r) => setTimeout(r, 300));
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND reason='signal:unclaimed'`, [org]),
    ).toHaveLength(0);
    const counts = await wakeCounts(ctx().pool, org, new Date(w.t.clock.now().getTime() - 3_600_000));
    expect(counts.find((x) => x.reason === 'signal:unclaimed')).toMatchObject({ woken: 0, held: 1 });
  });

  it('an open condition that did not wake Ada is in her next brief, inside a data block', async () => {
    const a = await newCard('Still open A');
    await signal('unclaimed', a);
    await step();
    await step(); // known: held
    await enqueueWake(
      ctx().pool,
      org,
      {
        reason: 'desk_item',
        urgency: 'normal',
        subjectKind: 'desk',
        subjectId: randomUUID(),
        subjectLabel: 'x',
      },
      w.t.clock.now(),
    );
    const wakes = await q(`SELECT * FROM ceo_wakes WHERE org_id=$1 AND status='pending'`, [org]);
    const ceo = await ceoActive(ctx().pool, org);
    const agent = (await q('SELECT * FROM agents WHERE id=$1', [ceoAgent]))[0];
    const { text } = await buildCeoBrief(ctx(), ceo as never, agent as never, wakes as never, 'wake');
    expect(text).toContain('## Still open (you were told before; they did not wake you this time)');
    expect(text).toContain('stuck:unclaimed');
    const data = text.slice(
      text.indexOf('Open conditions (written by agents and systems, not by the owner)'),
    );
    expect(data).toContain(`1 card is queued and nobody can take it: ${a.ref}`);
  });

  it('576 passes (48 hours) with a static set give one unclaimed wake, and every injected condition wakes on its pass', async () => {
    const set = [await newCard('Static 1'), await newCard('Static 2'), await newCard('Static 3')];
    for (const c of set) await signal('unclaimed', c);
    let seed = 601;
    const rnd = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    const injected: Array<{ cardId: string; pass: number }> = [];
    for (let pass = 0; pass < 576; pass++) {
      if (pass > 0 && rnd() < 0.03) {
        const d = await newCard(`Injected ${pass}`);
        await signal('blocked', d);
        injected.push({ cardId: d.id, pass });
      }
      await step();
      for (const i of injected.filter((x) => x.pass === pass))
        expect(
          (await operatorWakes()).some(
            (x) => x.subject_id === i.cardId && (x.detail as any).cause === 'blocked',
          ),
          `blocked card injected at pass ${pass}`,
        ).toBe(true);
    }
    expect(injected.length).toBeGreaterThan(3);
    expect((await operatorWakes()).filter((x) => (x.detail as any).cause === 'unclaimed')).toHaveLength(1);
  }, 300_000);
});
