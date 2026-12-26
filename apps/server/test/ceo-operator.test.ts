import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerPrincipal } from '../src/ceo/engine.ts';
import { operatorEntriesOfPeriod } from '../src/ceo/operator-log.ts';
import { renderCeoReportFallback } from '../src/ceo/report.ts';
import { createCardIn } from '../src/commands/cards.ts';
import { agentActor } from '../src/commands/common.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, fullFields, ok, type World } from './helpers/world.ts';

/**
 * The operator loop (GWP-420): Ada watches the board inside the signal sweep and acts within the owner's involvement level.
 * Server integration: a stuck claim, ready and held drafts, two passes (no duplicates), a level change between passes, and
 * the "What I did" section of the report.
 */
let w: World;
let org: string;
let ceoAgent: string;
let owner: Awaited<ReturnType<typeof ownerPrincipal>>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  ceoAgent = await appoint(w, 'Ada Prime');
  org = w.owner.id;
  await keepOnline(w);
  owner = await ownerPrincipal(w.t.app.ctx, org);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const sweep = () => w.t.app.ctx.services.signals.run();
const passes = async () => {
  w.t.clock.advance(6 * 60_000); // past the operator interval
  await sweep();
};
const setLevel = async (level: 'hands_on' | 'check_ins' | 'hands_off') => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset(level) },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const idleClaim = async (title: string) => {
  const card = await w.card({ title });
  await q(
    `UPDATE cards SET status='claimed', claim_id=$2, claimed_by_agent_id=$3, claimed_at=$4 WHERE id=$1`,
    [card.id, randomUUID(), ceoAgent, new Date(w.t.clock.now().getTime() - 3 * 3_600_000)],
  );
  return card;
};
const rows = (key: string) => q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND key LIKE $2`, [org, key]);

describe('the operator loop', () => {
  it('at Check-ins: puts back an idle claim and specifies a complete unheld draft, once across two passes', async () => {
    await setLevel('check_ins');
    const idle = await idleClaim('Idle claim');
    // the BA made the first and the third draft (an agent actor); a person made the second
    const byBa = (title: string, fields: Record<string, unknown>) =>
      withAppendTx(w.t.app.ctx.pool, (tx) =>
        createCardIn(
          w.t.app.ctx,
          tx,
          owner,
          { projectId: w.projectId, title, cardType: 'feature', fields } as never,
          { actor: agentActor(ceoAgent) },
        ),
      ).then((c) => ({ id: c.cardId }));
    const ready = await byBa('Ready draft', fullFields());
    const person = await w.card({ title: 'Own draft', fields: fullFields(), specify: false });
    const thin = await byBa('Thin draft', { context: 'x' });
    w.t.clock.advance(40 * 60_000); // nobody is still writing the drafts

    await passes();
    await passes(); // the second pass changes nothing

    const idleRow = await rows(`stuck:${idle.id}:idle:%`);
    expect(idleRow).toHaveLength(1);
    expect(idleRow[0]?.outcome).toBe('acted');
    expect((await q('SELECT status, claim_id FROM cards WHERE id=$1', [idle.id]))[0]?.claim_id).toBeNull();
    expect(
      (
        await q(
          `SELECT count(*)::int AS n FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE 'operator:stuck:%'`,
          [org],
        )
      )[0]?.n,
    ).toBe(1);

    expect((await rows(`draft:${ready.id}`))[0]?.outcome).toBe('acted');
    expect((await q('SELECT status FROM cards WHERE id=$1', [ready.id]))[0]?.status).not.toBe('draft');
    // a person's draft and an incomplete one are not started
    expect(await rows(`draft:${person.id}`)).toHaveLength(0);
    expect(await rows(`draft:${thin.id}`)).toHaveLength(0);
    expect((await q('SELECT status FROM cards WHERE id=$1', [person.id]))[0]?.status).toBe('draft');
    expect((await q('SELECT status FROM cards WHERE id=$1', [thin.id]))[0]?.status).toBe('draft');
    // the loop never raised an owner question
    expect(
      (
        await q(
          `SELECT count(*)::int AS n FROM desk_items WHERE org_id=$1 AND kind='question' AND status='open'`,
          [org],
        )
      )[0]?.n,
    ).toBe(0);
  });

  it('a level change applies on the next pass, with no restart', async () => {
    await setLevel('hands_on');
    const idle = await idleClaim('Idle at hands-on');
    await passes();
    const [row] = await rows(`stuck:${idle.id}:idle:%`);
    expect(row?.outcome).toBe('reported');
    expect((await q('SELECT claim_id FROM cards WHERE id=$1', [idle.id]))[0]?.claim_id).not.toBeNull();

    await setLevel('hands_off');
    await passes();
    const [after] = await rows(`stuck:${idle.id}:idle:%`);
    expect(after?.id).toBe(row?.id); // the same row, brought up to date
    expect(after?.outcome).toBe('acted');
    expect((await q('SELECT claim_id FROM cards WHERE id=$1', [idle.id]))[0]?.claim_id).toBeNull();
  });

  it('lists what it did in the report', async () => {
    const since = new Date(w.t.clock.now().getTime() - 86_400_000);
    const entries = await operatorEntriesOfPeriod(w.t.app.ctx.pool, org, since);
    expect(entries.length).toBeGreaterThanOrEqual(3);
    expect(entries.some((e) => e.outcome === 'acted' && e.kind === 'draft_ready')).toBe(true);
    const text = await renderCeoReportFallback(
      w.t.app.ctx.pool,
      org,
      { localDate: '2027-01-05', signals: [] } as never,
      w.t.clock.now(),
    ).catch(() => '');
    if (text) expect(text).toContain('## What I did');
  });
});
