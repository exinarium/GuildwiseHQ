import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildOwnerContext } from '../src/ceo/brief.ts';
import { closeSupersededNotices } from '../src/ceo/notice-supersede.ts';
import { notifyOwner } from '../src/ceo/notify.ts';
import { buildSnapshot } from '../src/ceo/snapshot.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { DESK_WAITING_SQL } from '../src/queries/desk-attention.ts';
import { appoint, ceo, graduate, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * p3 card 3 (DESIGN B2, S4): a CEO notice closes by itself only when the owner acted on what it is about, or on an explicit
 * supersede of the same kind and the same subject. Never an urgent notice or a failure report on a state change elsewhere.
 * UAT deploy 6: a stale "Urgent" made the CEO refuse a new request until it was acknowledged.
 */
let w: World;
let r: FakeRunner;
let orgId: string;
let otherOrg: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
  await graduate(w);
  orgId = w.owner.id;
  otherOrg = randomUUID();
  await q(
    `INSERT INTO users (id, email, display_name, password_hash, kind, status, created_at)
     VALUES ($1, 'p3-other-org@example.test', 'Other', 'x', 'user', 'active', now())`,
    [otherOrg],
  );
  await q(
    `INSERT INTO organizations (id, name, owner_user_id, status, status_changed_at, plan, created_via, created_at)
     VALUES ($1, 'Other org', $1, 'active', now(), 'free', 'cli', now())`,
    [otherOrg],
  );
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const sweep = () => closeSupersededNotices(ctx(), orgId);
const dispatcher = () => w.t.app.ctx.services.dispatcher;
const noticeById = async (id: string) =>
  (await q(`SELECT status, answer, body, title, data FROM desk_items WHERE id=$1`, [id]))[0] as any;
const openNotices = () =>
  q(
    `SELECT id, title, body, data FROM desk_items WHERE subkind='ceo_notice' AND status='open' ORDER BY created_at`,
  );

async function clean() {
  await q(`TRUNCATE ceo_wakes, ceo_batches, ceo_flags`);
  await q(`DELETE FROM desk_items WHERE subkind='ceo_notice' OR kind='escalation'`);
  await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE kind='ceo' AND status <> 'ended'`);
  await keepOnline(w);
}

/** An escalation on the owner's Desk (something that needs the owner). */
async function escalation(title: string, blocking = false) {
  const id = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: 'escalation',
          subkind: 'tester_bottleneck',
          title,
          body: title,
          pinned: true,
          blocking,
          askedBy: { kind: 'system' },
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId, projectId: null, audience: 'org' },
    },
  ]);
  return id;
}

async function closedBy(id: string, by: Record<string, unknown>) {
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: { type: 'DeskItemResolved', payload: { deskItemId: id, resolution: 'acknowledged', by } },
      actor: { kind: 'system', id: null },
      scope: { orgId, projectId: null, audience: 'org' },
    },
  ]);
}

const ownerDismiss = (id: string) =>
  ok(w.t.req('POST', `/api/desk/${id}/dismiss`, { cookie: w.owner.cookie, body: {} }));

async function devopsRequest(status: string, org = orgId) {
  const agent = (await q(`SELECT id FROM agents WHERE workstation_id=$1 LIMIT 1`, [w.workstationId]))[0] as {
    id: string;
  };
  const id = randomUUID();
  await q(
    `INSERT INTO devops_requests (id, org_id, workstation_id, devops_agent_id, thread_id, requested_by_kind,
       summary, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'agent', 'install Bun', $6, now(), now())`,
    [id, org, w.workstationId, agent.id, randomUUID(), status],
  );
  return id;
}

/** A notice the way `aom ceo notify --request <id>` raises it (subject `devops:<id>`, the request status as its state). */
async function requestNotice(kind: 'needs_you' | 'urgent', req: string, title: string) {
  const st = (await q(`SELECT status FROM devops_requests WHERE id=$1`, [req]))[0]?.status as string;
  const n = await notifyOwner(ctx(), orgId, {
    kind,
    title,
    text: title,
    once: { key: `devops:${req}:notify:${kind}`, state: st },
    requestId: req,
  });
  return n.deskItemId as string;
}

async function aboutNotice(kind: 'needs_you' | 'urgent', about: string, title: string) {
  const n = await notifyOwner(ctx(), orgId, { kind, title, text: title, deskItemId: about });
  return n.deskItemId as string;
}

describe('p3 card 3: superseded CEO notices close by themselves', () => {
  it('[T3a] closes when the owner resolves its `about` item; a needs_you raised while its request ran closes when it ends', async () => {
    await clean();
    const esc = await escalation('Testing is stuck on P4');
    const urgent = await aboutNotice('urgent', esc, 'Urgent: Testing is stuck on P4');
    await sweep();
    expect((await noticeById(urgent)).status, 'still open while the item is open').toBe('open');
    await ownerDismiss(esc);
    await sweep();
    const closed = await noticeById(urgent);
    expect(closed.status).toBe('answered');
    expect(closed.answer).toMatch(/^Closed by itself: you resolved the item/);

    const req = await devopsRequest('running');
    const pending = await requestNotice('needs_you', req, 'Check the Bun install when it finishes');
    expect((await noticeById(pending)).data).toMatchObject({
      request: req,
      state: 'running',
      kind: 'needs_you',
    });
    await sweep();
    expect((await noticeById(pending)).status).toBe('open');
    await q(`UPDATE devops_requests SET status='done' WHERE id=$1`, [req]);
    await sweep();
    expect((await noticeById(pending)).status).toBe('answered');
    expect((await noticeById(pending)).answer).toMatch(/DevOps request it was about is done/);
  });

  it.each(['cancelled', 'done', 'failed'])(
    '[T3a] a needs_you raised while its request was queued closes when the request ends as %s',
    async (end) => {
      await clean();
      const req = await devopsRequest('queued');
      const pending = await requestNotice('needs_you', req, `Check the Bun install (${end})`);
      await sweep();
      expect((await noticeById(pending)).status).toBe('open');
      await q(`UPDATE devops_requests SET status=$2 WHERE id=$1`, [req, end]);
      await sweep();
      const n = await noticeById(pending);
      expect(n.status).toBe('answered');
      expect(n.answer).toMatch(new RegExp(`DevOps request it was about is ${end}`));
    },
  );

  it('[T3e] a needs_you raised when its request was already cancelled is a report: it stays open', async () => {
    await clean();
    const req = await devopsRequest('cancelled');
    const report = await requestNotice('needs_you', req, 'The Bun install was cancelled');
    await sweep();
    expect((await noticeById(report)).status).toBe('open');
  });

  it('[T3a] the CEO pass runs the sweep', async () => {
    await clean();
    const esc = await escalation('Deploy waits for a decision');
    const urgent = await aboutNotice('urgent', esc, 'Urgent: deploy waits');
    await ownerDismiss(esc);
    await dispatcher().run();
    expect((await noticeById(urgent)).status).toBe('answered');
  });

  it('[T3b] `notify --request` re-raised in a new state leaves one open notice with the new text and "Earlier:"', async () => {
    await clean();
    await wakeNow(w, 'desk_item', 'urgent');
    const start = await startCeoShift(w, r, r.received.length);
    const req = await devopsRequest('running');
    const first = (await ceo(r, start.shiftId, {
      op: 'notify',
      kind: 'needs_you',
      title: 'Bun install is running',
      text: 'DevOps is installing Bun.',
      request: req,
    })) as any;
    expect(first.result.status).toBe('executed');
    const reworded = (await ceo(r, start.shiftId, {
      op: 'notify',
      kind: 'needs_you',
      text: 'Still installing Bun.',
      request: req,
    })) as any;
    expect(reworded.result.status).toBe('duplicate');
    await q(`UPDATE devops_requests SET status='needs_approval' WHERE id=$1`, [req]);
    const again = (await ceo(r, start.shiftId, {
      op: 'notify',
      kind: 'needs_you',
      title: 'Bun install needs your yes',
      text: 'DevOps needs your approval.',
      request: req,
    })) as any;
    expect(again.result.status).toBe('executed');
    const open = await openNotices();
    expect(open).toHaveLength(1);
    expect(open[0]?.title).toBe('Bun install needs your yes');
    expect(open[0]?.body).toBe('Earlier: Bun install is running\n\nDevOps needs your approval.');
    expect(open[0]?.data).toMatchObject({ request: req, state: 'needs_approval' });
    const old = (
      await q(`SELECT answer FROM desk_items WHERE subkind='ceo_notice' AND title='Bun install is running'`)
    )[0];
    expect(old?.answer).toBe('Closed by itself: replaced by a newer notice');
    r.ended(start.shiftId, 'reported');
    await r.barrier();
  });

  it('[T3b] the offline and start-failed notices close when their episode ends', async () => {
    await clean();
    const past = new Date(w.t.clock.now().getTime() - 60 * 60_000);
    await q(`INSERT INTO ceo_flags (org_id, flag, value, at) VALUES ($1,'offline_notice','1',$2)`, [
      orgId,
      past,
    ]);
    await q(`INSERT INTO ceo_flags (org_id, flag, value, at) VALUES ($1,'start_failed','1',$2)`, [
      orgId,
      past,
    ]);
    const offline = (
      await notifyOwner(ctx(), orgId, {
        kind: 'urgent',
        title: 'Your CEO is offline',
        text: 'x',
        subject: 'offline',
      })
    ).deskItemId as string;
    const failed = (
      await notifyOwner(ctx(), orgId, {
        kind: 'urgent',
        title: 'Your CEO cannot start: busy',
        text: 'x',
        subject: 'start_failed',
      })
    ).deskItemId as string;
    // the CEO runs again: the next pass ends both episodes
    await wakeNow(w, 'desk_item', 'urgent');
    const start = await startCeoShift(w, r, r.received.length);
    r.ended(start.shiftId, 'reported');
    await r.barrier();
    await dispatcher().run();
    expect(await q(`SELECT flag FROM ceo_flags WHERE flag IN ('offline_notice','start_failed')`)).toEqual([]);
    expect((await noticeById(offline)).status).toBe('answered');
    expect((await noticeById(failed)).status).toBe('answered');
  });

  it('[T3e] stays open: about item closed by the system or the CEO; an urgent about a request that ended; a failure report after a retry; another kind; another org or a missing target', async () => {
    await clean();
    // the `about` item closed by the system, or by the CEO (an agent): not the owner, so the notice stays
    const sysItem = await escalation('Closed by the system');
    const bySys = await aboutNotice('urgent', sysItem, 'Urgent: closed by the system');
    await closedBy(sysItem, { kind: 'system' });
    const ceoAgent = (await loadCeo(ctx().pool, orgId))?.agentId as string;
    const ceoItem = await escalation('Closed by the CEO');
    const byCeo = await aboutNotice('needs_you', ceoItem, 'Needs you: closed by the CEO');
    await closedBy(ceoItem, { kind: 'agent', agentId: ceoAgent });

    // an urgent about a running request ("X is deleting prod data, check now") after the request ended
    const running = await devopsRequest('running');
    const urgentRunning = await requestNotice('urgent', running, 'Urgent: X is deleting data, check now');
    await q(`UPDATE devops_requests SET status='done' WHERE id=$1`, [running]);

    // a failure report about X, then a retry B (`--again X`) and a notice about B that ends
    const x = await devopsRequest('failed');
    const report = await requestNotice('needs_you', x, 'X failed: restore by hand');
    const b = await devopsRequest('running');
    const aboutB = await requestNotice('needs_you', b, 'B is retrying X');
    await q(`UPDATE devops_requests SET status='done' WHERE id=$1`, [b]);

    // a needs_you about card K after an urgent about K: another kind, so both stay
    const k = randomUUID();
    const urgentK = (
      await notifyOwner(ctx(), orgId, {
        kind: 'urgent',
        title: 'K leaks secrets in logs',
        text: 'x',
        once: { key: `card:${k}:notify:urgent`, state: 'build/active' },
      })
    ).deskItemId as string;
    const needsK = (
      await notifyOwner(ctx(), orgId, {
        kind: 'needs_you',
        title: 'K moved to review',
        text: 'x',
        once: { key: `card:${k}:notify:needs_you`, state: 'review/active' },
      })
    ).deskItemId as string;

    // S4: the `about` item resolved by a user but in another org; a missing `about`; a request in another org; a missing one
    const foreign = await escalation('Another org item');
    await ownerDismiss(foreign);
    await q(`UPDATE desk_items SET org_id=$2 WHERE id=$1`, [foreign, otherOrg]);
    const foreignAbout = await aboutNotice('urgent', foreign, 'Urgent: other org item');
    const missingAbout = await aboutNotice('needs_you', randomUUID(), 'Needs you: missing item');
    const foreignReq = await devopsRequest('running', otherOrg);
    const foreignReqNotice = await requestNotice('needs_you', foreignReq, 'Needs you: other org request');
    // stored as `queued`: the request lookup is org-scoped, so finishing it there must not close this notice
    await q(`UPDATE desk_items SET data = data || '{"state":"queued"}'::jsonb WHERE id=$1`, [
      foreignReqNotice,
    ]);
    await q(`UPDATE devops_requests SET status='done' WHERE id=$1`, [foreignReq]);
    const missingReq = (
      await notifyOwner(ctx(), orgId, {
        kind: 'needs_you',
        title: 'Needs you: missing request',
        text: 'x',
        once: { key: `devops:${randomUUID()}:notify:needs_you`, state: 'running' },
        requestId: randomUUID(),
      })
    ).deskItemId as string;

    await sweep();
    await dispatcher().run();
    for (const [name, id] of Object.entries({
      bySys,
      byCeo,
      urgentRunning,
      report,
      urgentK,
      needsK,
      foreignAbout,
      missingAbout,
      foreignReqNotice,
      missingReq,
    }))
      expect((await noticeById(id)).status, name).toBe('open');
    // the control: the pending notice about B itself did close (rule 2), the failure report about X did not
    expect((await noticeById(aboutB)).status).toBe('answered');
  });

  it('[T3c] deploy 6: notice, the owner resolves, a new request: the snapshot and the owner context show no notice and name what closed', async () => {
    await clean();
    const ceoState = await loadCeo(ctx().pool, orgId);
    const esc = await escalation('Bun install needs a decision');
    const urgent = await aboutNotice('urgent', esc, 'Urgent: pending on your Desk, Bun install');
    // the CEO's earlier turn saw it
    const since = w.t.clock.now();
    w.t.clock.advance(5_000);
    await ownerDismiss(esc);
    // the owner asks for new work
    const fresh = await escalation('Set up the Bun toolchain for P4', true);
    // For your information only (non-blocking): counted, never listed as needing the owner
    await escalation('The nightly build got slower this week');

    const snap = await buildSnapshot(ctx(), orgId, 'desk');
    expect(snap).not.toContain('Urgent: pending on your Desk');
    expect(snap).not.toContain(urgent);
    expect(snap).toMatch(/## Your open notices \(information, never a blocker[^\n]*\nnone/);
    expect(snap).toContain(`item=${fresh}`);
    const desk = snap.slice(snap.indexOf('## Open desk items'), snap.indexOf('## Your open notices'));
    expect(desk).not.toContain('ceo_notice');

    const owner = (await buildOwnerContext(ctx(), ceoState as NonNullable<typeof ceoState>, { since })) ?? '';
    expect(owner).not.toContain('Urgent: pending on your Desk');
    expect(owner).toContain('Desk items that need the owner now (replaces the earlier list)');
    expect(owner).toContain('Closed since your last turn');
    expect(owner).not.toContain('The nightly build got slower this week');
    expect(owner).toMatch(/For your information: \d+ open Desk items? that do not need the owner/);
    expect(owner).toContain('Bun install needs a decision - dismissed');
    // the list equals what is open now (the items that need the owner)
    const openNow = (await q(
      `SELECT d.title FROM desk_items d WHERE d.org_id=$1 AND ${DESK_WAITING_SQL}
         AND COALESCE(d.subkind,'') NOT IN ('ceo_permission','ceo_notice','ceo_report','digest')`,
      [orgId],
    )) as { title: string }[];
    expect(openNow.map((x) => x.title)).toContain('Set up the Bun toolchain for P4');
    for (const t of openNow) expect(owner).toContain(t.title.slice(0, 140));
    expect(owner).not.toMatch(/escalation:tester_bottleneck Bun install needs a decision/);

    // nothing changed since: no list at all (the earlier one still holds)
    w.t.clock.advance(5_000);
    const later =
      (await buildOwnerContext(ctx(), ceoState as NonNullable<typeof ceoState>, {
        since: w.t.clock.now(),
      })) ?? '';
    expect(later).not.toContain('Desk items that need the owner');
  });
});
