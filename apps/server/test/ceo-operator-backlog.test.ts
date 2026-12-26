import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset, renderOperatorSection } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBacklogTriage } from '../src/ceo/backlog-triage.ts';
import { decisionsBriefSection, recordDecisionIn, showDecision } from '../src/ceo/decision-memory.ts';
import { operatorEntriesOfPeriod } from '../src/ceo/operator-log.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** Backlog triage (GWP-422) inside the operator loop: a verdict per open item after a release, acted within the level. */
let w: World;
let org: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  await w.hire('Ben', 'ba', 'senior');
  org = w.owner.id;
  await keepOnline(w);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const pass = async (minutes = 6) => {
  w.t.clock.advance(minutes * 60_000);
  await w.t.app.ctx.services.signals.run();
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
const item = async (
  title: string,
  o: {
    priority?: string;
    tags?: string[];
    source?: string;
    status?: string;
    reason?: string;
    cardRef?: string;
  } = {},
) => {
  const id = randomUUID();
  const now = w.t.clock.now();
  await q(
    `INSERT INTO backlog_items (id, org_id, project_id, title, priority, tags, source_kind, status, drop_reason, card_ref, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
    [
      id,
      org,
      w.projectId,
      title,
      o.priority ?? 'normal',
      o.tags ?? [],
      o.source ?? 'agent',
      o.status ?? 'open',
      o.reason ?? null,
      o.cardRef ?? null,
      now,
    ],
  );
  w.t.clock.advance(1000);
  return id;
};
const tagRelease = async (version: string) => {
  const id = randomUUID();
  const now = w.t.clock.now();
  await q(
    `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, tagged_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'{}','tagged',$8,$8,$8)`,
    [id, org, w.projectId, w.repoId, version, `v${version}`, now.toISOString().slice(0, 10), now],
  );
  return id;
};
const verdictOf = async (id: string) =>
  (
    await q(`SELECT * FROM backlog_triage_verdicts WHERE item_id=$1 ORDER BY created_at DESC LIMIT 1`, [id])
  )[0] as any;
const row = async (id: string) => (await q(`SELECT * FROM backlog_items WHERE id=$1`, [id]))[0] as any;
const count = async (sql: string, args: unknown[] = []) => Number(((await q(sql, args))[0] as any).n);

describe('backlog triage after a release', () => {
  const ids: Record<string, string> = {};
  const id = (k: string) => ids[k] as string;
  let ship: string;

  it('gives every open item one verdict, acts within the level and asks the owner about the rest', async () => {
    await setLevel('check_ins');
    await item('Retry login on rare DNS error', { status: 'dropped', reason: 'not worth a fix' });
    await item('Crash when the clock changes (rare)', { status: 'done', cardRef: 'PAW-40' });
    ids.a = await item('Export to CSV', { priority: 'high' });
    ids.b = await item('Dark mode');
    ids.c = await item('Compact table density', { priority: 'low' });
    ids.d = await item('Retry login when DNS fails (rare)', { priority: 'high' });
    ids.f = await item('Clock change crash', { tags: ['rare-case'], priority: 'critical' });
    ids.g = await item('Change the plan names', { tags: ['billing'], priority: 'high' });
    ids.h = await item('Tidy sidebar spacing', { priority: 'low', source: 'owner' });
    ids.j = await item('dark mode');
    ship = await tagRelease('1.4.0');
    await pass(31);
    const log = (await q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='release_backlog'`, [
      org,
    ])) as any[];
    expect(log).toHaveLength(1);
    expect(log[0].key).toBe(`backlog:release:${ship}`);
    expect(log[0].outcome).toBe('acted');

    const a = await verdictOf(id('a'));
    expect([a.verdict, a.state]).toEqual(['release_now', 'acted']);
    expect(a.card_ref).toBeTruthy();
    expect((await row(id('a'))).status).toBe('done');
    expect((await verdictOf(id('b'))).verdict).toBe('next_batch');
    expect((await verdictOf(id('c'))).verdict).toBe('park');
    // A repeat of a dropped item is dropped, with the reason and Ada named
    const d = await row(id('d'));
    expect([d.status, d.dropped_by]).toEqual(['dropped', 'ceo']);
    expect(d.drop_reason).toContain('not worth a fix');
    // A rare case that repeats a fixed one is dropped, never released
    expect((await row(id('f'))).status).toBe('dropped');
    expect((await row(id('f'))).drop_reason).toContain('already fixed');
    // Reserved and the owner's own items wait for the owner
    expect((await verdictOf(id('g'))).state).toBe('with_owner');
    expect((await verdictOf(id('h'))).state).toBe('with_owner');
    expect((await row(id('g'))).status).toBe('open');
    expect((await row(id('h'))).status).toBe('open');
    // One verdict per open item, a duplicate wording is dropped
    expect((await row(id('j'))).status).toBe('dropped');
    // One Desk question for the run; triage writes no "decided for you" entry
    expect(
      await count(`SELECT count(*) AS n FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage'`, [org]),
    ).toBe(1);
    expect(
      await count(`SELECT count(*) AS n FROM events WHERE org_id=$1 AND type='InvolvementDecisionTaken'`, [
        org,
      ]),
    ).toBe(0);
  });

  it('a second pass changes nothing', async () => {
    const events = await count(
      `SELECT count(*) AS n FROM events WHERE org_id=$1 AND type LIKE 'BacklogItem%'`,
      [org],
    );
    const cards = await count(`SELECT count(*) AS n FROM cards WHERE org_id=$1`, [org]);
    await pass();
    await pass();
    expect(
      await count(`SELECT count(*) AS n FROM events WHERE org_id=$1 AND type LIKE 'BacklogItem%'`, [org]),
    ).toBe(events);
    expect(await count(`SELECT count(*) AS n FROM cards WHERE org_id=$1`, [org])).toBe(cards);
    expect(
      await count(`SELECT count(*) AS n FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage'`, [org]),
    ).toBe(1);
  });

  it('lists the verdicts in the report entry of the run', async () => {
    const entries = await operatorEntriesOfPeriod(
      w.t.app.ctx.pool,
      org,
      new Date(w.t.clock.now().getTime() - 86_400_000),
    );
    const e = entries.find((x) => x.kind === 'release_backlog');
    expect(e?.triage?.length).toBeGreaterThanOrEqual(8);
    const md = renderOperatorSection(entries);
    expect(md).toContain('Backlog after');
    expect(md).toContain('Dropped:');
    expect(md).toContain('Left for you:');
  });

  it('the next release: a waited item goes out, a parked or rare one never does', async () => {
    await tagRelease('1.5.0');
    await pass(31);
    expect((await verdictOf(id('b'))).verdict).toBe('release_now');
    expect((await row(id('b'))).status).toBe('done');
    expect((await verdictOf(id('c'))).verdict).toBe('park');
    const rare = await item('Hang on intermittent resize', { priority: 'critical', tags: ['edge-case'] });
    await tagRelease('1.6.0');
    await pass(31);
    const v = await verdictOf(rare);
    expect(v.verdict).toBe('park');
    expect((await row(rare)).status).toBe('open');
  });

  it('the owner answers: do what Ada suggests applies the verdict as the owner', async () => {
    const desk = (await q(
      `SELECT id FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage' AND status='open' ORDER BY created_at LIMIT 1`,
      [org],
    )) as any[];
    expect(desk).toHaveLength(1);
    await ok<any>(
      w.t.req('POST', `/api/desk/${desk[0].id}/answer`, {
        cookie: w.owner.cookie,
        body: { optionId: 'o1', answer: 'Do what Ada suggests' },
      }),
    );
    expect((await row(id('g'))).status).toBe('done');
    expect(
      await count(
        `SELECT count(*) AS n FROM backlog_triage_verdicts WHERE item_id=$1 AND state='owner_decided'`,
        [id('g')],
      ),
    ).toBe(1);
  });

  it('at Hands-on every verdict is only a suggestion: no card, no drop, no Desk item', async () => {
    await setLevel('hands_on');
    const x = await item('Add a footer', { priority: 'high' });
    const y = await item('Retry login when DNS fails (rare)', { priority: 'high' });
    const desks = await count(
      `SELECT count(*) AS n FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage'`,
      [org],
    );
    await tagRelease('1.7.0');
    await pass(31);
    expect((await verdictOf(x)).state).toBe('suggested');
    expect((await verdictOf(y)).state).toBe('suggested');
    expect((await row(x)).status).toBe('open');
    expect((await row(y)).status).toBe('open');
    expect(
      await count(`SELECT count(*) AS n FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage'`, [org]),
    ).toBe(desks);
  });

  it('past the hourly limit the drops wait without recommendation rows, then all close exactly once', async () => {
    await setLevel('check_ins');
    const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
      .policy as CeoPolicy;
    await ok<any>(
      w.t.req('PUT', '/api/ceo/policy', {
        cookie: w.owner.cookie,
        body: { policy: { ...cur, limits: { ...cur.limits, maxActionsPerHour: 5 } } },
      }),
    );
    await item('Zebra widget flicker on resize', { status: 'dropped', reason: 'rare' });
    const many: string[] = [];
    for (let i = 0; i < 12; i++) many.push(await item('Zebra widget flicker on resize'));
    const recs = () =>
      count(
        `SELECT count(*) AS n FROM ceo_actions WHERE org_id=$1 AND mode='recommended' AND idem_key LIKE 'triage:%'`,
        [org],
      );
    const closed = async () =>
      count(`SELECT count(*) AS n FROM backlog_items WHERE id = ANY($1) AND status='dropped'`, [many]);
    await tagRelease('1.8.0');
    await pass(31);
    expect(await closed()).toBeLessThanOrEqual(5);
    expect(await recs()).toBe(0);
    // an hour later the budget is free again: every drop goes through, none twice
    for (let i = 0; i < 6 && (await closed()) < many.length; i++) await pass(61);
    expect(await closed()).toBe(many.length);
    expect(await recs()).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE 'triage:%' AND mode='decided' AND subject_id = ANY($2)`,
        [org, many],
      ),
    ).toBe(many.length);
  });

  it('a committed release with no tag starts no run', async () => {
    const before = await count(`SELECT count(*) AS n FROM backlog_triage_runs WHERE org_id=$1`, [org]);
    const now = w.t.clock.now();
    await q(
      `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'9.9.0','v9.9.0',$5,'{}','committed',$6,$6)`,
      [randomUUID(), org, w.projectId, w.repoId, now.toISOString().slice(0, 10), now],
    );
    await pass(31);
    expect(await count(`SELECT count(*) AS n FROM backlog_triage_runs WHERE org_id=$1`, [org])).toBe(before);
  });
});

describe("park and next-batch verdicts in Ada's decision memory", () => {
  const ids: Record<string, string> = {};
  const id = (k: string) => ids[k] as string;
  const runKey = `asked:${randomUUID()}:memory`;
  const owner = (method: string, url: string, body?: unknown) =>
    w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) });
  const memoryOf = async (itemId: string) =>
    (await q(
      `SELECT m.*, t.text, t.quote FROM ceo_memories m JOIN ceo_memory_text t ON t.memory_id = m.id
        WHERE m.org_id=$1 AND m.kind='decision' AND m.subject_id=$2 AND m.status <> 'forgotten'`,
      [org, itemId],
    )) as any[];
  const triage = async (key = runKey) => {
    const ceo = await loadCeo(w.t.app.ctx.pool, org);
    const projectKey = (await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]?.key as string;
    return runBacklogTriage(
      w.t.app.ctx,
      ceo as NonNullable<typeof ceo>,
      { orgId: org, projectId: w.projectId, projectKey, runKey: key, trigger: 'asked', openItems: 2 },
      w.t.clock.now(),
    );
  };

  it('an acted park or next batch writes one decision memory shaped like a drop, with the item, verdict and reason', async () => {
    await setLevel('check_ins');
    ids.next = await item('Keyboard shortcuts for the search box');
    ids.park = await item('Rounded corners on avatar pictures', { priority: 'low' });
    await triage();
    for (const [k, what] of [
      ['next', 'Keep a backlog item for the next batch'],
      ['park', 'Park a backlog item'],
    ] as const) {
      const v = await verdictOf(id(k));
      expect([v.verdict, v.state]).toEqual([k === 'park' ? 'park' : 'next_batch', 'acted']);
      const mem = await memoryOf(id(k));
      expect(mem).toHaveLength(1);
      const m = mem[0];
      expect(m).toMatchObject({
        kind: 'decision',
        source: 'ceo_decision',
        class: 'backlog.manage',
        subject_kind: 'backlog_item',
        subject_id: id(k),
        source_ref: `triage:${runKey}:${id(k)}`,
        action_id: null,
        quote: `Backlog triage: ${v.reason}`,
      });
      expect(m.text).toContain(what);
      expect(m.text).toContain((await row(id(k))).title);
    }
    // the same columns as the drop entry the engine wrote with its action, apart from the action
    const drop = (
      (await q(
        `SELECT m.*, t.text, t.quote FROM ceo_memories m JOIN ceo_memory_text t ON t.memory_id = m.id
          WHERE m.org_id=$1 AND m.kind='decision' AND m.class='backlog.manage' AND m.action_id IS NOT NULL LIMIT 1`,
        [org],
      )) as any[]
    )[0];
    expect(drop).toBeDefined();
    const filled = (r: Record<string, unknown>) =>
      Object.keys(r)
        .filter((k) => r[k] !== null && k !== 'action_id')
        .sort();
    expect(filled((await memoryOf(id('park')))[0])).toEqual(filled(drop));
  });

  it('a second run of the same key adds no entry', async () => {
    await triage();
    expect(await memoryOf(id('park'))).toHaveLength(1);
    expect(await memoryOf(id('next'))).toHaveLength(1);
  });

  it('the entry shows in the brief and in show decision', async () => {
    const brief = await decisionsBriefSection(w.t.app.ctx, org, {
      subjects: [{ kind: 'backlog_item', id: id('park') }],
      maxLines: 20,
    });
    expect(brief).toContain('Park a backlog item');
    const shown = await showDecision(w.t.app.ctx, org, id('park'));
    expect(shown).toContain('Park a backlog item');
    expect(shown).toContain((await memoryOf(id('park')))[0].id);
  });

  it('a correction naming the decision is recorded against it', async () => {
    const decision = (await memoryOf(id('next')))[0];
    const res = await ok<any>(
      owner('POST', '/api/ceo/corrections', {
        decisionId: decision.id,
        text: 'Shortcuts can wait longer than that',
        rule: 'Keyboard shortcut items are parked, not kept for the next batch',
      }),
    );
    const mem = (await q('SELECT * FROM ceo_memories WHERE id=$1', [res.memoryId]))[0] as any;
    expect(mem.about_memory_id).toBe(decision.id);
    expect(mem.class).toBe('backlog.manage');
    const ev = (
      await q(`SELECT payload FROM events WHERE type='CeoCorrected' AND payload->>'correctionId'=$1`, [
        res.correctionId,
      ])
    )[0] as any;
    expect(ev.payload.decisionId).toBe(decision.id);
    const brief = await decisionsBriefSection(w.t.app.ctx, org, {
      subjects: [{ kind: 'backlog_item', id: id('next') }],
      maxLines: 20,
    });
    expect(brief).toContain('CORRECTED');
  });

  it('an unknown decision is 404; undo of an action-less decision that is no triage verdict is refused', async () => {
    const unknown = await owner('POST', '/api/ceo/corrections', {
      decisionId: randomUUID(),
      text: 'That was wrong',
    });
    expect(unknown.status).toBe(404);
    const other = randomUUID();
    await withAppendTx(w.t.app.ctx.pool, async (tx) => {
      const ceo = await loadCeo(tx, org);
      await recordDecisionIn(w.t.app.ctx, tx, {
        orgId: org,
        ceoAgentId: ceo?.agentId as string,
        cls: 'backlog.manage',
        what: 'Something with no action',
        reason: 'a reason',
        subjectKind: 'backlog_item',
        subjectId: other,
        subjectLabel: 'X',
        level: 'check_ins',
        sourceRef: `test:${other}`,
      });
    });
    const memId = (await memoryOf(other))[0].id;
    const undo = await owner('POST', '/api/ceo/corrections', {
      decisionId: memId,
      text: 'Take that back',
      remedy: 'undo',
    });
    expect(undo.status).toBe(400);
    expect(undo.body?.error?.code ?? undo.body?.code).toBe('nothing_to_undo');
  });

  it("undo of a next batch keeps the item open as the owner's and records the lesson once", async () => {
    const decision = (await memoryOf(id('next')))[0];
    const res = await ok<any>(
      owner('POST', '/api/ceo/corrections', {
        decisionId: decision.id,
        text: 'Leave this one with me',
        remedy: 'undo',
      }),
    );
    expect(res.remedyResult).toMatch(/^Kept open/);
    const v = await verdictOf(id('next'));
    expect([v.verdict, v.state]).toEqual(['next_batch', 'owner_kept']);
    expect((await row(id('next'))).status).toBe('open');
    const lessons = async () =>
      (await q(`SELECT * FROM ceo_memories WHERE org_id=$1 AND source='owner_undo' AND about_memory_id=$2`, [
        org,
        decision.id,
      ])) as any[];
    const lesson = await lessons();
    expect(lesson).toHaveLength(1);
    expect(lesson[0].source_ref).toBe(decision.source_ref);
    // a second undo changes nothing more
    const again = await ok<any>(
      owner('POST', '/api/ceo/corrections', {
        decisionId: decision.id,
        text: 'Leave this one with me',
        remedy: 'undo',
      }),
    );
    expect(again.remedyResult).toMatch(/already kept open/);
    expect((await verdictOf(id('next'))).state).toBe('owner_kept');
  });

  it("undo of a park keeps the item open as the owner's, records the lesson, and the next run only suggests", async () => {
    const decision = (await memoryOf(id('park')))[0];
    const res = await ok<any>(
      owner('POST', '/api/ceo/corrections', {
        decisionId: decision.id,
        text: 'I want to keep this one open',
        remedy: 'undo',
      }),
    );
    expect(res.remedyResult).toMatch(/^Kept open/);
    expect((await verdictOf(id('park'))).state).toBe('owner_kept');
    expect((await row(id('park'))).status).toBe('open');
    const lesson = (await q(
      `SELECT * FROM ceo_memories WHERE org_id=$1 AND source='owner_undo' AND about_memory_id=$2`,
      [org, decision.id],
    )) as any[];
    expect(lesson).toHaveLength(1);
    expect(lesson[0].source_ref).toBe(decision.source_ref);
    // kept by the owner: the API carries no verdict, so the page shows no Park badge
    const kept = (await ok<any>(owner('GET', `/api/backlog/${id('park')}`))).item;
    expect(kept.triage).toBeNull();
    // a later run parks it no more: the owner kept it
    await triage(`asked:${randomUUID()}:after-undo`);
    const v = await verdictOf(id('park'));
    expect(v.verdict).toBe('park');
    expect(v.state).toBe('suggested');
  });

  it('a park that is only a suggestion (Hands-on) writes no decision memory', async () => {
    await setLevel('hands_on');
    const parked = await item('Thinner borders on the settings cards', { priority: 'low' });
    await triage(`asked:${randomUUID()}:hands-on`);
    expect((await verdictOf(parked)).state).not.toBe('acted');
    expect(await memoryOf(parked)).toHaveLength(0);
  });
});

describe("the owner's answer 'Keep them open'", () => {
  it('keeps every listed item open with no verdict in the backlog API, so no Drop badge', async () => {
    await setLevel('check_ins');
    await item('Tooltip jitter on the burndown chart', { status: 'dropped', reason: 'not worth a fix' });
    const mine = await item('Tooltip jitter on the burndown chart', { source: 'owner' });
    const runKey = `asked:${randomUUID()}:keep`;
    const ceo = await loadCeo(w.t.app.ctx.pool, org);
    const projectKey = (await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]?.key as string;
    await runBacklogTriage(
      w.t.app.ctx,
      ceo as NonNullable<typeof ceo>,
      { orgId: org, projectId: w.projectId, projectKey, runKey, trigger: 'asked', openItems: 1 },
      w.t.clock.now(),
    );
    const v = await verdictOf(mine);
    expect([v.verdict, v.state]).toEqual(['drop', 'with_owner']);
    const desk = (await q(
      `SELECT d.id, d.data FROM desk_items d JOIN backlog_triage_runs r ON r.desk_item_id = d.id
        WHERE r.run_key=$1 AND d.status='open'`,
      [runKey],
    )) as any[];
    expect(desk).toHaveLength(1);
    const listed = (desk[0].data.items as Array<{ itemId: string; verdict: string }>).map((i) => i.itemId);
    expect(listed).toContain(mine);
    // before the answer the item carries Ada's drop verdict
    const list = async () =>
      (
        await ok<any>(
          w.t.req('GET', `/api/projects/${w.projectId}/backlog?status=open,dropped`, {
            cookie: w.owner.cookie,
          }),
        )
      ).items as any[];
    expect((await list()).find((i) => i.id === mine)?.triage?.verdict).toBe('drop');

    await ok<any>(
      w.t.req('POST', `/api/desk/${desk[0].id}/answer`, {
        cookie: w.owner.cookie,
        body: { optionId: 'o2', answer: 'Keep them open' },
      }),
    );
    const items = await list();
    for (const itemId of listed) {
      expect((await row(itemId)).status).toBe('open');
      expect((await verdictOf(itemId)).state).toBe('owner_kept');
      const dto = items.find((i) => i.id === itemId);
      expect(dto?.status).toBe('open');
      expect(dto?.triage).toBeNull();
      expect(
        (await ok<any>(w.t.req('GET', `/api/backlog/${itemId}`, { cookie: w.owner.cookie }))).item.triage,
      ).toBeNull();
    }
    // the verdict history and the item's columns stay: the sweep still counts the item as triaged
    expect((await row(mine)).triage_verdict).toBe('drop');
    expect(
      await count(`SELECT count(*) AS n FROM backlog_triage_verdicts WHERE item_id=$1 AND verdict='drop'`, [
        mine,
      ]),
    ).toBe(1);
  });
});
