import { randomUUID } from 'node:crypto';
import {
  type CeoPolicy,
  type ChecklistItem,
  type CheckRunRecord,
  type InvolvementLevel,
  involvementPreset,
  streamId,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildFloorDigest } from '../src/ceo/digest.ts';
import { gapFinishesOfPeriod } from '../src/ceo/gap-report.ts';
import { postCeoReport, renderCeoReportFallback } from '../src/ceo/report.ts';
import { gapListKey } from '../src/commands/finalize.ts';
import { act, appoint, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Ada finishes a card with a gap (owner's Card 71, point 4): only for a real device or a check that runs elsewhere, a
 * security or never-ran item only after a check run (Card 69), with the record on the thread and in the daily report.
 */
let w: World;
let r: FakeRunner;
let shiftId: string;
let orgId: string;
const runs = new Map<string, CheckRunRecord>();

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, ...(body === undefined ? {} : { body }) });
const setLevel = async (level: InvolvementLevel) => {
  await keepOnline(w);
  const cur = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
  await ok<any>(
    owner('PUT', '/api/ceo/policy', {
      policy: { ...cur, involvement: involvementPreset(level) },
      confirmDelegation: true,
      confirmInvolvement: true,
    }),
  );
};
const fileAda = async (params: Record<string, unknown>) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  return act(r, shiftId, 'finish-with-gap', params, { key: randomUUID() });
};

const gapItem = (over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  kind: 'acceptance',
  text: 'The photo upload works on an iPhone',
  class: 'required',
  verdict: 'not_met',
  reason: 'The upload failed on the simulator build',
  ...over,
});

/** A card held at finalize on a requirement gap Desk item that lists `missing`. */
async function heldCard(missing: ChecklistItem[]) {
  const card = await w.card();
  const deskItemId = randomUUID();
  const scope = { orgId, projectId: w.projectId, audience: 'project' as const };
  const system = { kind: 'system', id: null } as const;
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'approval',
          subkind: 'requirement_gap',
          title: `${card.ref} would finish without: x. Finish anyway, or keep it open?`,
          body: '',
          options: [],
          blocking: false,
          pinned: true,
          cardId: card.id,
          projectId: w.projectId,
          affectedCardIds: [card.id],
          askedBy: { kind: 'system' },
          subjectKey: `requirement_gap:${card.id}`,
          data: { missing },
        },
      },
      actor: system,
      scope,
    },
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'RequirementGapRaised',
        payload: {
          cardId: card.id,
          deskItemId,
          action: 'merge',
          missing,
          requestedBy: w.owner.id,
          via: 'manager',
        },
      },
      actor: system,
      scope,
    },
  ]);
  return { card, deskItemId };
}

const run = (cardId: string, over: Partial<CheckRunRecord> = {}): string => {
  const id = `run-${randomUUID().slice(0, 8)}`;
  runs.set(id, {
    id,
    cardId,
    status: 'failed',
    headSha: null,
    finishedAt: new Date(Date.now() + 60_000),
    ...over,
  });
  return id;
};

const finishGaps = [{ item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the camera roll' }];

/** Ada recommends finishing `deskItemId` (Hands-on): the open recommendation item and its stored params. */
async function recommended(deskItemId: string) {
  await setLevel('hands_on');
  const res = await fileAda({
    item: deskItemId,
    decision: 'finish',
    gaps: finishGaps,
    note: 'device only',
  });
  expect(executed(res), refusal(res)).toBe(false);
  const [rec] = await q(
    `SELECT d.id, a.params FROM desk_items d JOIN ceo_actions a ON a.id::text = d.data->>'actionId'
      WHERE d.subkind='ceo_recommendation' AND d.status='open' AND a.params->>'item'=$1`,
    [deskItemId],
  );
  expect(rec, 'the recommendation item').toBeDefined();
  return rec!;
}

const itemStatus = async (id: string) =>
  String((await q(`SELECT status FROM desk_items WHERE id=$1`, [id]))[0]!.status);
const executed = (res: any) => res?.result?.status === 'executed';
const refusal = (res: any) => JSON.stringify(res);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = String((await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id);
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada');
  await keepOnline(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r, r.received.length)).shiftId;
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await setLevel('hands_off');
  w.t.app.ctx.services.checkRuns = {
    find: async (_db, _org, id) => runs.get(id) ?? null,
  };
});

describe('finish-with-gap: AC1 reason class and reason', () => {
  it('refuses another reason class, and a missing or copied reason; the card keeps waiting', async () => {
    const { deskItemId } = await heldCard([gapItem()]);
    const bad = [
      { item: 1, reasonClass: 'too_hard', reason: 'It would take another day' },
      { item: 1, reasonClass: 'real_device', reason: '' },
      { item: 1, reasonClass: 'real_device', reason: 'The upload failed on the simulator build' },
    ];
    for (const g of bad) {
      const res = await fileAda({ item: deskItemId, decision: 'finish', gaps: [g], note: 'device only' });
      expect(executed(res), refusal(res)).toBe(false);
    }
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'too_hard', reason: 'It would take another day' }],
      note: 'device only',
    });
    expect(refusal(res)).toMatch(/real device or the check runs elsewhere/);
    expect(await itemStatus(deskItemId)).toBe('open');
  });

  it('refuses when a missing item has no gap entry', async () => {
    const { deskItemId } = await heldCard([gapItem(), gapItem({ text: 'Works offline' })]);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the camera roll' }],
      note: 'device only',
    });
    expect(refusal(res)).toMatch(/without one: item 2/);
  });
});

describe('finish-with-gap: AC2 security and never-ran items need a check run', () => {
  it('refuses a security item and a never-ran item without a run, and while Card 69 is absent', async () => {
    const { card, deskItemId } = await heldCard([gapItem({ text: 'Tokens never leak to the log' })]);
    const noRun = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'runs_elsewhere', reason: 'The nightly security scan covers this' }],
      note: 'scan covers it',
    });
    expect(refusal(noRun)).toMatch(/security criterion/);

    const never = await heldCard([gapItem({ reason: 'E2E not run in the sandbox' })]);
    const res2 = await fileAda({
      item: never.deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the camera roll' }],
      note: 'device only',
    });
    expect(refusal(res2)).toMatch(/never ran/);

    w.t.app.ctx.services.checkRuns = undefined;
    const absent = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [
        {
          item: 1,
          reasonClass: 'runs_elsewhere',
          reason: 'The nightly security scan covers this',
          checkRun: run(card.id),
        },
      ],
      note: 'scan covers it',
    });
    expect(refusal(absent)).toMatch(/not available on this server yet/);
    expect(await itemStatus(deskItemId)).toBe('open');
  });

  it('refuses a run of another card, a running or errored run, and a run older than the gap', async () => {
    const { card, deskItemId } = await heldCard([gapItem({ security: true })]);
    const bad = [
      run(randomUUID()),
      run(card.id, { status: 'running', finishedAt: null }),
      run(card.id, { status: 'error' }),
      run(card.id, { finishedAt: new Date('2020-01-01T00:00:00Z') }),
    ];
    for (const id of bad) {
      const res = await fileAda({
        item: deskItemId,
        decision: 'finish',
        gaps: [
          { item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the keychain', checkRun: id },
        ],
        note: 'device only',
      });
      expect(executed(res), refusal(res)).toBe(false);
      expect(refusal(res)).toMatch(/check run/);
    }
    expect(await itemStatus(deskItemId)).toBe('open');
  });

  it('accepts a security item after a finished run, and records it on the thread and the report (AC3, AC4)', async () => {
    const { card, deskItemId } = await heldCard([
      gapItem({ security: true }),
      gapItem({ kind: 'requirement', text: 'Sync runs nightly', reason: 'The sync failed in the unit test' }),
    ]);
    const runId = run(card.id);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: JSON.stringify([
        {
          item: 1,
          reasonClass: 'real_device',
          reason: 'Only a real phone has the keychain',
          checkRun: runId,
        },
        { item: 2, reasonClass: 'runs_elsewhere', reason: 'The nightly job on the server runs it' },
      ]),
      note: 'device and nightly only',
    });
    expect(executed(res), refusal(res)).toBe(true);
    expect(await itemStatus(deskItemId)).not.toBe('open');

    const accepted = await q(
      `SELECT payload FROM events WHERE type='RequirementGapAccepted' AND payload->>'cardId'=$1`,
      [card.id],
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.payload).toMatchObject({
      decidedBy: { kind: 'ceo' },
      items: [
        {
          reasonClass: 'real_device',
          reasonText: 'Only a real phone has the keychain',
          security: true,
          checkRun: { id: runId, status: 'failed' },
        },
        {
          reasonClass: 'runs_elsewhere',
          reasonText: 'The nightly job on the server runs it',
          security: false,
        },
      ],
    });

    const note = (
      await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%with a gap%'`, [card.id])
    )[0]!.body as string;
    expect(note).toContain(`finished ${card.ref} with a gap.`);
    expect(note).toContain(
      `- [acceptance criterion] The photo upload works on an iPhone: needs a real device. Only a real phone has the keychain. Check run ${runId} (failed).`,
    );
    expect(note).toContain(
      '- [requirement] Sync runs nightly: runs elsewhere anyway. The nightly job on the server runs it. No check run',
    );

    const now = w.t.clock.now();
    const digest = await buildFloorDigest(w.t.app.ctx.pool, orgId, now, '2026-12-24');
    const report = await renderCeoReportFallback(w.t.app.ctx.pool, orgId, digest, now);
    expect(report).toContain('## Finished with a gap');
    expect(report).toContain(
      `- ${card.ref} (${card.title}): acceptance criterion "The photo upload works on an iPhone": needs a real device. Only a real phone has the keychain. Check run ${runId} (failed). Decided by Ada.`,
    );
    expect(report).toContain(
      `- ${card.ref} (${card.title}): requirement "Sync runs nightly": runs elsewhere anyway.`,
    );
  });

  it('a gap whose check ran and failed, not security, needs no run', async () => {
    const { deskItemId } = await heldCard([gapItem()]);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the camera roll' }],
      note: 'device only',
    });
    expect(executed(res), refusal(res)).toBe(true);
  });

  it('keep_open sends the card back with no gap rules', async () => {
    const { card, deskItemId } = await heldCard([gapItem({ security: true })]);
    const res = await fileAda({ item: deskItemId, decision: 'keep_open', note: 'needs the fix first' });
    expect(executed(res), refusal(res)).toBe(true);
    const kept = await q(
      `SELECT 1 FROM events WHERE type='RequirementGapKeptOpen' AND payload->>'cardId'=$1`,
      [card.id],
    );
    expect(kept).toHaveLength(1);
  });

  it('at Hands-on it is only a recommendation: the item stays open for the owner', async () => {
    await setLevel('hands_on');
    const { deskItemId } = await heldCard([gapItem()]);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: [{ item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the camera roll' }],
      note: 'device only',
    });
    expect(executed(res), refusal(res)).toBe(false);
    expect(await itemStatus(deskItemId)).toBe('open');
  });
});

describe('daily report: Finished with a gap (AC4)', () => {
  it('the section is there and says so on a day without any', async () => {
    await q('DELETE FROM card_gap_finishes');
    const now = w.t.clock.now();
    const digest = await buildFloorDigest(w.t.app.ctx.pool, orgId, now, '2026-12-24');
    const report = await renderCeoReportFallback(w.t.app.ctx.pool, orgId, digest, now);
    expect(report).toContain('## Finished with a gap\nNo card was finished with a gap in the last 24 hours.');
  });
});

describe('finish-with-gap: the gap list changed between the check and the finish', () => {
  /** Rewrites the open item's list, as a finalize after a rework does. */
  const rewrite = (deskItemId: string, missing: ChecklistItem[]) =>
    seed(w, [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemUpdated',
          payload: { deskItemId, title: 'rewritten', body: '', data: { missing } },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId, projectId: w.projectId, audience: 'project' },
      },
    ]);

  async function nothingRecorded(cardId: string, deskItemId: string) {
    expect(await itemStatus(deskItemId)).toBe('open');
    expect((await q(`SELECT finalize_state FROM cards WHERE id=$1`, [cardId]))[0]!.finalize_state).toBe(
      'awaiting_approval',
    );
    expect(await q(`SELECT 1 FROM card_gap_finishes WHERE card_id=$1`, [cardId])).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM events WHERE type='RequirementGapAccepted' AND payload->>'cardId'=$1`, [cardId]),
    ).toHaveLength(0);
    expect(await q(`SELECT 1 FROM backlog_items WHERE source_card_id=$1`, [cardId])).toHaveLength(0);
  }

  it.each([
    ['a gap added', [gapItem(), gapItem({ text: 'Works offline' })]],
    ['a gap removed', [] as ChecklistItem[]],
    ['a gap text changed', [gapItem({ text: 'The photo upload works on an iPad' })]],
  ])('execute after %s is refused with gap_list_changed and records nothing', async (_, next) => {
    const { card, deskItemId } = await heldCard([gapItem()]);
    const listKey = gapListKey([gapItem()]);
    await rewrite(deskItemId, next);
    const env = {
      ctx: w.t.app.ctx,
      owner: { id: w.owner.id, displayName: 'Owner' },
      agentId: randomUUID(),
      agentName: 'Ada',
    };
    const pr = {
      subjectKind: 'card',
      subjectId: card.id,
      subjectLabel: card.ref,
      data: { item: { id: deskItemId }, gaps: [], listKey },
    };
    // loaded late: a static import would load the action module before the registry that spreads it
    const { ACTIONS14 } = await import('../src/ceo/actions14.ts');
    const p = { item: deskItemId, decision: 'finish', gaps: finishGaps, note: 'device only' };
    await expect(
      ACTIONS14['finish-with-gap']!.execute(env as never, p as never, pr as never),
    ).rejects.toMatchObject({
      code: 'gap_list_changed',
    });
    await nothingRecorded(card.id, deskItemId);
  });

  it('a call naming the list it read is refused when the list changed since; the current key finishes', async () => {
    const { card, deskItemId } = await heldCard([gapItem()]);
    const old = gapListKey([gapItem()]);
    await rewrite(deskItemId, [gapItem({ reason: 'The upload timed out on the simulator' })]);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: finishGaps,
      note: 'device only',
      listKey: old,
    });
    expect(executed(res), refusal(res)).toBe(false);
    expect(refusal(res)).toMatch(/the gap list changed/);
    await nothingRecorded(card.id, deskItemId);
    const shown = gapListKey([gapItem({ reason: 'The upload timed out on the simulator' })]);
    const ok2 = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: finishGaps,
      note: 'device only',
      listKey: shown,
    });
    expect(executed(ok2), refusal(ok2)).toBe(true);
  });

  it('a recommendation stores the list at the call; accepting it after a rewrite finishes nothing', async () => {
    const { card, deskItemId } = await heldCard([gapItem()]);
    const rec = await recommended(deskItemId);
    expect(rec.params.listKey).toBe(gapListKey([gapItem()]));
    await rewrite(deskItemId, [gapItem(), gapItem({ text: 'Works offline' })]);
    await owner('POST', `/api/desk/${rec.id}/resolve`, { resolution: 'approved' });
    await nothingRecorded(card.id, deskItemId);
  });

  it('accepting the recommendation on an unchanged list finishes the card', async () => {
    const { card, deskItemId } = await heldCard([gapItem()]);
    const rec = await recommended(deskItemId);
    await ok(owner('POST', `/api/desk/${rec.id}/resolve`, { resolution: 'approved' }));
    expect(await itemStatus(deskItemId)).not.toBe('open');
    expect(await q(`SELECT 1 FROM card_gap_finishes WHERE card_id=$1`, [card.id])).toHaveLength(1);
  });
});

describe('finish-with-gap: the owner accepting the recommendation decides as the owner', () => {
  it("records the owner's decision with Ada's gaps, and the report says Decided by you", async () => {
    await q('DELETE FROM card_gap_finishes');
    const { card, deskItemId } = await heldCard([gapItem()]);
    const rec = await recommended(deskItemId);
    await ok(owner('POST', `/api/desk/${rec.id}/resolve`, { resolution: 'approved' }));

    const accepted = await q(
      `SELECT payload FROM events WHERE type='RequirementGapAccepted' AND payload->>'cardId'=$1`,
      [card.id],
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.payload).toMatchObject({
      decidedBy: { kind: 'owner' },
      items: [{ reasonClass: 'real_device', reasonText: 'Only a real phone has the camera roll' }],
    });
    const [row] = await q(
      `SELECT decided_by, decided_by_agent_id, reason_class FROM card_gap_finishes WHERE card_id=$1`,
      [card.id],
    );
    expect(row).toMatchObject({
      decided_by: 'owner',
      decided_by_agent_id: null,
      reason_class: 'real_device',
    });
    const [resolved] = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [deskItemId],
    );
    expect(resolved!.payload.by).toMatchObject({ kind: 'user', userId: w.owner.id });

    const name = String(
      (await q(`SELECT display_name FROM users WHERE id=$1`, [w.owner.id]))[0]!.display_name,
    );
    const note = (
      await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%with a gap%'`, [card.id])
    )[0]!.body as string;
    expect(note).toContain(`${name} finished ${card.ref} with a gap, on Ada's recommendation.`);
    expect(note).toContain('needs a real device. Only a real phone has the camera roll.');

    const now = w.t.clock.now();
    const digest = await buildFloorDigest(w.t.app.ctx.pool, orgId, now, '2026-12-24');
    const report = await renderCeoReportFallback(w.t.app.ctx.pool, orgId, digest, now);
    expect(report).toContain(
      `- ${card.ref} (${card.title}): acceptance criterion "The photo upload works on an iPhone": needs a real device. Only a real phone has the camera roll. Decided by you.`,
    );
  });
});

describe('finish-with-gap: a check run must finish after the gap list was last set', () => {
  it('refuses a run older than the last rewrite of the list, and accepts one after it', async () => {
    const { card, deskItemId } = await heldCard([gapItem({ security: true })]);
    // the item was raised an hour ago; the list was rewritten (unchanged here) just now
    await q(`UPDATE desk_items SET created_at = created_at - interval '1 hour' WHERE id=$1`, [deskItemId]);
    await seed(w, [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemUpdated',
          payload: {
            deskItemId,
            title: 'rewritten',
            body: '',
            data: { missing: [gapItem({ security: true })] },
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId, projectId: w.projectId, audience: 'project' },
      },
    ]);
    const [rewrite] = await q(
      `SELECT max(created_at) AS at FROM events WHERE stream_id=$1 AND type='DeskItemUpdated'`,
      [streamId.desk(deskItemId)],
    );
    const rewrittenAt = new Date(rewrite!.at).getTime();
    const finish = (checkRun: string) =>
      fileAda({
        item: deskItemId,
        decision: 'finish',
        gaps: [
          { item: 1, reasonClass: 'real_device', reason: 'Only a real phone has the keychain', checkRun },
        ],
        note: 'device only',
      });

    const before = await finish(run(card.id, { finishedAt: new Date(rewrittenAt - 30 * 60_000) }));
    expect(executed(before), refusal(before)).toBe(false);
    expect(refusal(before)).toMatch(/finished before this gap was raised/);
    expect(await itemStatus(deskItemId)).toBe('open');

    const after = await finish(run(card.id, { finishedAt: new Date(rewrittenAt + 60_000) }));
    expect(executed(after), refusal(after)).toBe(true);
  });
});

describe('daily report: Finished with a gap in a report the CEO wrote', () => {
  const post = async (report: string) => {
    await postCeoReport(w.t.app.ctx, w.t.app.ctx.pool, orgId, {
      report,
      localDate: '2026-12-24',
      fallback: false,
    });
    return (
      await q(`SELECT body FROM desk_items WHERE subkind='ceo_report' ORDER BY created_at DESC LIMIT 1`)
    )[0]!.body as string;
  };
  const adaFinishes = async () => {
    const { card, deskItemId } = await heldCard([gapItem()]);
    const res = await fileAda({
      item: deskItemId,
      decision: 'finish',
      gaps: finishGaps,
      note: 'device only',
    });
    expect(executed(res), refusal(res)).toBe(true);
    return card;
  };
  const line = (card: { ref: string; title: string }, by: string) =>
    `- ${card.ref} (${card.title}): acceptance criterion "The photo upload works on an iPhone": needs a real device. Only a real phone has the camera roll. Decided by ${by}.`;

  it('places the server section after What I did and before Decided for you', async () => {
    await q('DELETE FROM card_gap_finishes');
    const card = await adaFinishes();
    const body = await post('# Daily report\n\n## Needs you\n- x\n\n## Decided for you\n- y');
    const did = body.indexOf('## What I did');
    const gap = body.indexOf('## Finished with a gap');
    const decided = body.indexOf('## Decided for you');
    expect(did).toBeGreaterThan(body.indexOf('## Needs you'));
    expect(gap).toBeGreaterThan(did);
    expect(decided).toBeGreaterThan(gap);
    expect(body.slice(gap, decided)).toContain(line(card, 'Ada'));
  });

  it("replaces the CEO's own Finished with a gap section with the server's list", async () => {
    await q('DELETE FROM card_gap_finishes');
    const card = await adaFinishes();
    const body = await post(
      '# Daily report\n\n## Finished with a gap\nNothing today, I think.\n\n## Decided for you\n- y',
    );
    expect(body.match(/^## Finished with a gap$/gm)).toHaveLength(1);
    expect(body).not.toContain('Nothing today, I think.');
    expect(body).toContain(line(card, 'Ada'));
    expect(body.indexOf('## Decided for you')).toBeGreaterThan(body.indexOf(line(card, 'Ada')));
  });

  it('two cards finished with gaps on one day: both lines, oldest first, by Ada and by the owner', async () => {
    await q('DELETE FROM card_gap_finishes');
    const first = await adaFinishes();
    // the owner's decision: accepting Ada's recommendation on the second card
    const second = await heldCard([gapItem()]);
    const rec = await recommended(second.deskItemId);
    await ok(owner('POST', `/api/desk/${rec.id}/resolve`, { resolution: 'approved' }));
    const since = new Date(w.t.clock.now().getTime() - 86_400_000);
    const entries = await gapFinishesOfPeriod(w.t.app.ctx.pool, orgId, since);
    expect(entries.map((e) => [e.cardRef, e.decidedBy])).toEqual([
      [first.ref, 'ceo'],
      [second.card.ref, 'owner'],
    ]);
    const body = await post('# Daily report\n\n## Needs you\n- x');
    expect(body).toContain(line(first, 'Ada'));
    expect(body).toContain(line(second.card, 'you'));
    expect(body.indexOf(first.ref)).toBeLessThan(body.indexOf(second.card.ref));
  });
});
