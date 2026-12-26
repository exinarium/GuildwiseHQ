import { randomUUID } from 'node:crypto';
import { AGENT_TEST_RUN_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  cardRow,
  DIFF_LARGE,
  DIFF_SMALL,
  eventsOfType,
  hireTeam,
  pipeline,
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

type Item = Record<string, unknown>;
const item = (text: string, verdict: string, over: Item = {}): Item => ({
  kind: 'requirement',
  text,
  class: 'required',
  verdict,
  reason: verdict === 'met' ? 'done' : 'no approved values',
  ...over,
});
const finalize = (id: string, status = 200) =>
  ok<any>(w.t.req('POST', `/api/cards/${id}/finalize`, { cookie: w.owner.cookie, body: {} }), status);
/** The `data.gapListKey` the Desk shows for an item (what the web sends back with Finish anyway). */
const shownKey = async (id: string): Promise<string | undefined> => {
  const desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
  return desk.items.find((i: any) => i.id === id)?.data?.gapListKey;
};
const resolve = async (id: string, resolution: string, status = 200, note?: string, key?: string | null) => {
  const gapListKey = key === undefined && resolution === 'approved' ? await shownKey(id) : (key ?? undefined);
  return ok<any>(
    w.t.req('POST', `/api/desk/${id}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution, note, ...(gapListKey ? { gapListKey } : {}) },
    }),
    status,
  );
};
const gapItems = (cardId: string) =>
  q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='requirement_gap'`, [cardId]);
const executes = () => q(`SELECT 1 FROM runner_commands WHERE type='finalize.execute'`);
const nextCommand = (from: number) =>
  r.waitFor('command', (f) => f.command === 'finalize.execute', 15_000, from);

/** A card at Finalize whose reviewer reported `checklist` (none: a legacy card). */
async function cardAtFinalize(checklist: Item[] | null, over: Record<string, unknown> = {}, large = false) {
  await freshState();
  await hireTeam(w, { reviewers: ['Rex', 'Ria'] });
  await w.hire('Ben', 'ba', 'senior');
  const card = await w.card(over);
  await p.run(
    'Bea',
    { kind: 'outcome', outcomeId: 'handoff', note: 'x', data: {} },
    large ? DIFF_LARGE : DIFF_SMALL,
  );
  const data = { score: 4, ...(checklist ? { checklist: { items: checklist } } : {}) };
  await p.run('Rex', { kind: 'outcome', outcomeId: 'approve', note: 'ok', data });
  if (large) await p.run('Ria', { kind: 'outcome', outcomeId: 'approve', note: 'ok', data });
  await p.run('Tess', testPass());
  expect((await cardRow(card.id)).stage).toBe('finalize');
  return card;
}

describe('requirement gate: owner / API finalize', () => {
  it('refuses a required item that is not met, with one Desk item, and a retry adds none', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met'), item('Add docs', 'met')]);
    const out = await finalize(card.id);
    expect(out).toMatchObject({ state: 'awaiting_approval', gate: 'requirement_gap' });
    expect(await executes()).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ status: 'waiting', finalize_state: 'awaiting_approval' });
    const items = await gapItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe(
      `${card.ref} would finish without: Pin the digests. Finish anyway, or keep it open?`,
    );
    expect(items[0]!.status).toBe('open');
    await finalize(card.id, 409);
    expect(await gapItems(card.id)).toHaveLength(1);
    expect((await eventsOfType('FinalizeRequested')).filter((e) => e.cardId === card.id)).toHaveLength(0);
    // dismissing is not a decision
    await resolve(items[0]!.id, 'dismissed', 400);
  });

  it('names no runnable test nobody ran: tests the service cannot run are marked, a test that ran shows its run', async () => {
    const box = 'apps/runner/test/box.test.ts';
    const card = await cardAtFinalize([
      item(`${box} refuses a symlink`, 'not_met'),
      item('Login works', 'not_met', { reason: 'e2e/login.spec.ts was not run' }),
      item('Queue order kept', 'not_met', { tests: ['apps/runner/test/store.test.ts'] }),
    ]);
    const suite = (name: string, cwd: string) => ({
      name,
      repoId: w.repoId,
      cwd,
      cmd: ['vitest', 'run'],
      handoffCmd: ['vitest', 'run', '{files}'],
      kind: 'unit',
      timeoutMin: 20,
      destructive: false,
      confirmed: true,
    });
    const [before] = await q('SELECT integration_tests FROM projects WHERE id=$1', [w.projectId]);
    await q(
      `UPDATE projects SET integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb)
        WHERE id=$1`,
      [w.projectId, JSON.stringify([suite('runner', 'apps/runner')])],
    );
    await q(
      `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, $2) || ARRAY[$2]
        WHERE workstation_id=$1`,
      [w.workstationId, AGENT_TEST_RUN_CAPABILITY],
    );
    await q('UPDATE cards SET repo_id=$2, home_workstation_id=$3 WHERE id=$1', [
      card.id,
      w.repoId,
      w.workstationId,
    ]);
    const head = (await cardRow(card.id)).head_sha ?? 'c'.repeat(40);
    const runId = randomUUID();
    await q(
      `INSERT INTO card_test_runs (id, card_id, project_id, repo_id, files, status, head_sha, requested_at)
        VALUES ($1,$2,$3,$4,$5::jsonb,'failed',$6,now())`,
      [runId, card.id, w.projectId, w.repoId, JSON.stringify(['apps/runner/test/store.test.ts']), head],
    );
    try {
      // The owner's finalize is never blocked by it: the gap opens on the Desk as today.
      const out = await finalize(card.id);
      expect(out).toMatchObject({ state: 'awaiting_approval', gate: 'requirement_gap' });
      const [gap] = await gapItems(card.id);
      expect(gap!.title).not.toContain(box);
      expect(gap!.body).not.toContain(box);
      expect(gap!.title).toContain(
        'a test file the test service can run (not run at this commit) refuses a symlink',
      );
      expect(gap!.body).toContain('e2e/login.spec.ts (the test service cannot run this:');
      expect(gap!.body).toContain(
        `apps/runner/test/store.test.ts (T-${runId.slice(-8)}: FAILED in the test service)`,
      );
      // What "Finish anyway" files stays the items as they were.
      expect(gap!.data.missing[0].text).toBe(`${box} refuses a symlink`);
    } finally {
      await q(
        `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, $2) WHERE workstation_id=$1`,
        [w.workstationId, AGENT_TEST_RUN_CAPABILITY],
      );
      await q('UPDATE projects SET integration_tests=$2 WHERE id=$1', [
        w.projectId,
        before!.integration_tests,
      ]);
    }
  });

  it('a card moved back to Finalize while its Desk item is open is held again on that same item', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    const out = await finalize(card.id);
    // what a manager move leaves behind: the card queued in Finalize, the Desk item still open
    await q(`UPDATE cards SET status='queued', finalize_state=NULL WHERE id=$1`, [card.id]);
    const again = await finalize(card.id);
    expect(again).toMatchObject({ state: 'awaiting_approval', gate: 'requirement_gap' });
    const items = await gapItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(out.deskItemId);
    expect(await cardRow(card.id)).toMatchObject({
      status: 'waiting',
      finalize_state: 'awaiting_approval',
      finalize_desk_item_id: out.deskItemId,
    });
    await resolve(out.deskItemId, 'approved');
    expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [card.id])).toHaveLength(1);
  });

  it('refuses a required item deferred without the owner agreement; with a verified agreement it does not block', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'deferred')]);
    expect(await finalize(card.id)).toMatchObject({ gate: 'requirement_gap' });

    const agreed = randomUUID();
    const card2 = await cardAtFinalize([item('Pin the digests', 'deferred', { agreement: agreed })]);
    await q(
      `INSERT INTO desk_items (id, org_id, card_id, kind, title, status, answered_by, created_at, updated_at)
       VALUES ($1,$2,$3,'question','Pin now?','answered',$2,now(),now())`,
      [agreed, w.owner.id, card2.id],
    );
    const from = r.received.length;
    expect(await finalize(card2.id)).toMatchObject({ state: 'running', deskItemId: null });
    await nextCommand(from);
    expect(await gapItems(card2.id)).toHaveLength(0);
  });

  it('an agreement on a Desk item that no person answered does not count', async () => {
    const unanswered = randomUUID();
    const card = await cardAtFinalize([item('Pin the digests', 'deferred', { agreement: unanswered })]);
    await q(
      `INSERT INTO desk_items (id, org_id, card_id, kind, title, status, created_at, updated_at)
       VALUES ($1,$2,$3,'question','Pin now?','open',now(),now())`,
      [unanswered, w.owner.id, card.id],
    );
    expect(await finalize(card.id)).toMatchObject({ gate: 'requirement_gap' });
  });

  it('a dismissed or refused Desk item does not count as an agreement', async () => {
    const dismissed = randomUUID();
    const refused = randomUUID();
    const card = await cardAtFinalize([
      item('Pin the digests', 'deferred', { agreement: dismissed }),
      item('Pin the arm64 digests', 'deferred', { agreement: refused }),
    ]);
    await q(
      `INSERT INTO desk_items (id, org_id, card_id, kind, title, status, answer_option, answered_by, created_at, updated_at)
       VALUES ($1,$3,$4,'approval','Pin now?','dismissed','dismissed',$3,now(),now()),
              ($2,$3,$4,'approval','Pin later?','answered','rejected',$3,now(),now())`,
      [dismissed, refused, w.owner.id, card.id],
    );
    const out = await finalize(card.id);
    expect(out).toMatchObject({ gate: 'requirement_gap' });
    const [gap] = await gapItems(card.id);
    expect(gap!.data.missing.map((m: any) => m.text)).toEqual(['Pin the digests', 'Pin the arm64 digests']);
  });

  it("the owner's Keep it open on the requirement gap is never an agreement to defer", async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    const out = await finalize(card.id);
    await resolve(out.deskItemId, 'rejected', 200, 'wait for the values');
    // the next reviewer cites the kept-open item as the agreement, and the card comes back to Finalize
    await q(
      `UPDATE cards SET stage='finalize', status='queued', requirement_checklist=$2::jsonb WHERE id=$1`,
      [
        card.id,
        JSON.stringify({ items: [item('Pin the digests', 'deferred', { agreement: out.deskItemId })] }),
      ],
    );
    const again = await finalize(card.id);
    expect(again).toMatchObject({ state: 'awaiting_approval', gate: 'requirement_gap' });
    expect(again.deskItemId).not.toBe(out.deskItemId);
    expect(await executes()).toHaveLength(0);
    expect((await gapItems(card.id)).filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('a held card whose missing items changed is held on the same item, rewritten to the new list', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    const out = await finalize(card.id);
    // a manager move and a rework: the item stays open, the new checklist misses something else
    await q(
      `UPDATE cards SET status='queued', finalize_state=NULL, requirement_checklist=$2::jsonb WHERE id=$1`,
      [
        card.id,
        JSON.stringify({ items: [item('Pin the digests', 'met'), item('Sign the release', 'not_met')] }),
      ],
    );
    const again = await finalize(card.id);
    expect(again).toMatchObject({ gate: 'requirement_gap', deskItemId: out.deskItemId });
    const items = await gapItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe(
      `${card.ref} would finish without: Sign the release. Finish anyway, or keep it open?`,
    );
    expect(items[0]!.body).toContain('Sign the release');
    expect(items[0]!.body).not.toContain('Pin the digests');
    expect(items[0]!.data.missing.map((m: any) => m.text)).toEqual(['Sign the release']);
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [card.id]);
    expect(msgs.some((m) => /Sign the release/.test(m.body) && /now lists these/.test(m.body))).toBe(true);

    await resolve(out.deskItemId, 'approved');
    const backlog = await q(`SELECT title FROM backlog_items WHERE source_card_id=$1`, [card.id]);
    expect(backlog.map((b) => b.title)).toEqual([`Follow-up to ${card.ref}: Sign the release`]);
    expect((await cardRow(card.id)).requirement_agreements.map((a: any) => a.text)).toEqual([
      'sign the release',
    ]);
  });

  it('a held card rewritten to a long list keeps a title the Desk accepts, and each retry holds it on that item', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    const out = await finalize(card.id);
    // two long missing items: their full title would run past 280 characters
    const longA = `Sign every release artefact ${'a'.repeat(130)}`;
    const longB = `Publish the checksums ${'b'.repeat(78)}`;
    expect(longB).toHaveLength(100);
    const uncapped = `${card.ref} would finish without: ${longA.slice(0, 117)}...; ${longB}. Finish anyway, or keep it open?`;
    expect(uncapped.length).toBeGreaterThan(280);
    await q(
      `UPDATE cards SET status='queued', finalize_state=NULL, requirement_checklist=$2::jsonb WHERE id=$1`,
      [
        card.id,
        JSON.stringify({
          items: [item('Pin the digests', 'met'), item(longA, 'not_met'), item(longB, 'not_met')],
        }),
      ],
    );
    const again = await finalize(card.id);
    expect(again).toMatchObject({
      state: 'awaiting_approval',
      gate: 'requirement_gap',
      deskItemId: out.deskItemId,
    });
    let items = await gapItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.title.length).toBeLessThanOrEqual(280);
    expect(items[0]!.title).toMatch(/\(and 1 more\)\. Finish anyway, or keep it open\?$/);
    expect(items[0]!.data.missing.map((m: any) => m.text)).toEqual([longA, longB]);
    expect(items[0]!.body).toContain(longB);

    // the card is moved back once more: the retry holds it again on the same rewritten item
    await q(`UPDATE cards SET status='queued', finalize_state=NULL WHERE id=$1`, [card.id]);
    expect(await finalize(card.id)).toMatchObject({ gate: 'requirement_gap', deskItemId: out.deskItemId });
    items = await gapItems(card.id);
    expect(items).toHaveLength(1);
    expect(await cardRow(card.id)).toMatchObject({
      status: 'waiting',
      finalize_state: 'awaiting_approval',
      finalize_desk_item_id: out.deskItemId,
    });
    expect(await executes()).toHaveLength(0);
  });

  it('Finish anyway records the agreement, finalizes, and files one linked backlog item per missing item', async () => {
    const card = await cardAtFinalize([
      item('Pin the digests', 'not_met'),
      item('Document the pins', 'deferred', { kind: 'acceptance' }),
      item('Add a flag if possible', 'not_met', { class: 'optional' }),
    ]);
    const out = await finalize(card.id);
    const from = r.received.length;
    await resolve(out.deskItemId, 'approved');
    const cmd = await nextCommand(from);
    expect(cmd.payload).toMatchObject({ cardId: card.id, action: 'merge' });
    expect(await cardRow(card.id)).toMatchObject({ finalize_state: 'running' });
    expect((await cardRow(card.id)).requirement_agreements).toHaveLength(2);
    expect((await eventsOfType('RequirementGapAccepted')).filter((e) => e.cardId === card.id)).toHaveLength(
      1,
    );

    const backlog = await q(`SELECT * FROM backlog_items WHERE source_card_id=$1 ORDER BY created_at`, [
      card.id,
    ]);
    expect(backlog.map((b) => b.title)).toEqual([
      `Follow-up to ${card.ref}: Pin the digests`,
      `Follow-up to ${card.ref}: Document the pins`,
    ]);
    expect(backlog[0]!.description).toContain('no approved values');
    expect(backlog[0]!.source_card_ref).toBe(card.ref);

    const detail = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(detail.followUps).toHaveLength(2);
    expect(detail.followUps[0]).toMatchObject({ title: backlog[0]!.title, cardRef: card.ref });
    const list = await ok<any>(
      w.t.req('GET', `/api/projects/${w.projectId}/backlog`, { cookie: w.owner.cookie }),
    );
    expect(list.items.find((i: any) => i.title === backlog[0]!.title)?.source).toMatchObject({
      kind: 'owner',
      cardRef: card.ref,
    });

    cmd &&
      r.send('command.result', {
        commandId: cmd.commandId,
        ok: true,
        result: { ok: true, action: 'merge', mergeCommit: 'abc1234567' },
      });
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'finalized');
  });

  it('Keep it open leaves the card unfinalized, back in Build, with the decision on the thread', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    const out = await finalize(card.id);
    await resolve(out.deskItemId, 'rejected', 200, 'wait for the values');
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', status: 'queued', finalize_state: null });
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [card.id]);
    expect(msgs.some((m) => /kept .* open/.test(m.body) && /back in Build/.test(m.body))).toBe(true);
    expect(await executes()).toHaveLength(0);
    expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [card.id])).toHaveLength(0);
  });

  it('only optional items unmet: finalizes as today, no Desk item, no follow-up', async () => {
    const card = await cardAtFinalize([
      item('Pin the digests', 'met'),
      item('Add a flag if possible', 'not_met', { class: 'optional' }),
    ]);
    const from = r.received.length;
    expect(await finalize(card.id)).toMatchObject({ state: 'running', deskItemId: null });
    await nextCommand(from);
    expect(await gapItems(card.id)).toHaveLength(0);
    expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [card.id])).toHaveLength(0);
  });

  it('an item labelled optional without optional wording still blocks', async () => {
    const card = await cardAtFinalize([item('Add the digests', 'not_met', { class: 'optional' })]);
    expect(await finalize(card.id)).toMatchObject({ gate: 'requirement_gap' });
  });

  it('every item met, and no checklist at all: the same events as before', async () => {
    const eventTypes = async (cardId: string) =>
      (await q(`SELECT type FROM events WHERE payload->>'cardId'=$1 ORDER BY seq`, [cardId]))
        .map((e) => e.type as string)
        .filter((t) =>
          ['FinalizeRequested', 'FinalizeApprovalRequested', 'RequirementGapRaised'].includes(t),
        );
    for (const checklist of [[item('Pin the digests', 'met')], null]) {
      const card = await cardAtFinalize(checklist);
      const from = r.received.length;
      expect(await finalize(card.id)).toMatchObject({ state: 'running', deskItemId: null });
      await nextCommand(from);
      expect(await eventTypes(card.id)).toEqual(['FinalizeRequested']);
      expect(await gapItems(card.id)).toHaveLength(0);
    }
    // a large merge keeps its merge approval
    const large = await cardAtFinalize([item('Pin the digests', 'met')], { title: 'Large' }, true);
    const out = await finalize(large.id);
    expect(out).toMatchObject({ state: 'awaiting_approval' });
    expect(out.gate).toBeUndefined();
    expect(
      await q(`SELECT 1 FROM desk_items WHERE id=$1 AND subkind='large_merge'`, [out.deskItemId]),
    ).toHaveLength(1);
  });

  it('Finish anyway on a large card then asks for the merge approval as usual', async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')], { title: 'Large gap' }, true);
    const out = await finalize(card.id);
    await resolve(out.deskItemId, 'approved');
    const c = await cardRow(card.id);
    expect(c).toMatchObject({ status: 'waiting', finalize_state: 'awaiting_approval' });
    expect(c.finalize_desk_item_id).not.toBe(out.deskItemId);
    expect(
      await q(`SELECT 1 FROM desk_items WHERE id=$1 AND subkind='large_merge'`, [c.finalize_desk_item_id]),
    ).toHaveLength(1);
  });
});

describe('requirement gate: BA finalize', () => {
  const finalized = (checklist?: Item[]) => ({
    kind: 'outcome',
    outcomeId: 'finalized',
    note: 'ready',
    data: checklist ? { checklist: { items: checklist } } : {},
  });

  it("refuses to finalize on the BA's own not-met item and raises one Desk item", async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'met')]);
    const out = await p.run('Ben', finalized([item('Pin the digests', 'not_met')]));
    expect(out.res).toMatchObject({ accepted: true });
    expect(out.res.message).toMatch(/would finish without required items/);
    expect(await executes()).toHaveLength(0);
    expect(await gapItems(card.id)).toHaveLength(1);
    expect((await cardRow(card.id)).requirement_checklist.role).toBe('ba');
    expect((await eventsOfType('FinalizeRequested')).filter((e) => e.cardId === card.id)).toHaveLength(0);
  });

  it("uses the reviewer's stored checklist when the BA sends none", async () => {
    const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
    await p.run('Ben', finalized());
    expect(await gapItems(card.id)).toHaveLength(1);
    expect(await executes()).toHaveLength(0);
  });

  it('every item met: finalizes as today with no Desk item', async () => {
    const card = await cardAtFinalize(null);
    const from = r.received.length;
    const out = await p.run('Ben', finalized([item('Pin the digests', 'met')]));
    expect(out.res.message).toMatch(/executing the completion action \(merge\)/);
    await nextCommand(from);
    expect(await gapItems(card.id)).toHaveLength(0);
    expect(
      (await eventsOfType('RequirementChecklistRecorded')).filter(
        (e) => e.cardId === card.id && e.role === 'ba',
      ),
    ).toHaveLength(1);
  });

  describe('Finish anyway on a gap list that changed', () => {
    /** A held card, then a rework that rewrites the open item's list to `next` (the key read before stays old). */
    async function rewritten(next: Item[]) {
      const card = await cardAtFinalize([item('Pin the digests', 'not_met'), item('Sign it', 'not_met')]);
      const out = await finalize(card.id);
      const seen = await shownKey(out.deskItemId);
      expect(seen).toMatch(/^[0-9a-f]{24}$/);
      await q(
        `UPDATE cards SET status='queued', finalize_state=NULL, requirement_checklist=$2::jsonb WHERE id=$1`,
        [card.id, JSON.stringify({ items: next })],
      );
      expect(await finalize(card.id)).toMatchObject({ deskItemId: out.deskItemId });
      expect(await shownKey(out.deskItemId)).not.toBe(seen);
      return { card, out, seen: seen as string };
    }
    async function nothingFinished(cardId: string, deskItemId: string) {
      expect(await cardRow(cardId)).toMatchObject({
        status: 'waiting',
        finalize_state: 'awaiting_approval',
        finalize_desk_item_id: deskItemId,
      });
      expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [cardId])).toHaveLength(0);
      expect(await q(`SELECT 1 FROM card_gap_finishes WHERE card_id=$1`, [cardId])).toHaveLength(0);
      expect(
        await q(`SELECT 1 FROM events WHERE type='RequirementGapAccepted' AND payload->>'cardId'=$1`, [
          cardId,
        ]),
      ).toHaveLength(0);
      expect((await gapItems(cardId))[0]!.status).toBe('open');
    }

    it.each([
      [
        'a gap added',
        [item('Pin the digests', 'not_met'), item('Sign it', 'not_met'), item('Docs', 'not_met')],
      ],
      ['a gap removed', [item('Pin the digests', 'not_met'), item('Sign it', 'met')]],
      [
        "a gap's text changed",
        [item('Pin the digests', 'not_met'), item('Sign it', 'not_met', { reason: 'no key yet' })],
      ],
    ])('%s: refused with gap_list_changed, nothing finished', async (_, next) => {
      const { card, out, seen } = await rewritten(next);
      const res = await resolve(out.deskItemId, 'approved', 409, undefined, seen);
      expect(res.error.code).toBe('gap_list_changed');
      expect(res.error.message).toContain('the gap list changed');
      await nothingFinished(card.id, out.deskItemId);
      // the list shown now finishes
      await resolve(out.deskItemId, 'approved');
      expect((await cardRow(card.id)).finalize_state).not.toBe('awaiting_approval');
    });

    it('Finish anyway without a key is refused; Keep it open needs none', async () => {
      const card = await cardAtFinalize([item('Pin the digests', 'not_met')]);
      const out = await finalize(card.id);
      const res = await resolve(out.deskItemId, 'approved', 409, undefined, null);
      expect(res.error.code).toBe('gap_list_unconfirmed');
      await nothingFinished(card.id, out.deskItemId);
      await resolve(out.deskItemId, 'rejected', 200, 'wait for the values', null);
      expect((await gapItems(card.id))[0]!.status).not.toBe('open');
    });

    it('POST /decide approved passes the key on: the old one is refused, the shown one finishes', async () => {
      const { card, out, seen } = await rewritten([item('Pin the digests', 'not_met')]);
      const decide = (gapListKey: string | undefined, status: number) =>
        ok<any>(
          w.t.req('POST', `/api/desk/${out.deskItemId}/decide`, {
            cookie: w.owner.cookie,
            body: { choiceId: 'approved', ...(gapListKey ? { gapListKey } : {}) },
          }),
          status,
        );
      expect((await decide(seen, 409)).error.code).toBe('gap_list_changed');
      await nothingFinished(card.id, out.deskItemId);
      await decide(await shownKey(out.deskItemId), 200);
      expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [card.id])).toHaveLength(1);
    });
  });
});
