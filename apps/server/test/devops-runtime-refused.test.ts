import {
  devopsRuntimeProblem,
  devopsWorkProblem,
  isKnownChoice,
  RUNTIME_GUARANTEES,
  streamId,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alignDevopsRuntime, runtimeReopenEvents } from '../src/commands/devops.ts';
import { refusedWorkKind, runtimeReopenText } from '../src/commands/devops-refusal.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A DevOps request the runner refuses for its DevOps runtime (`runtime_role_refused`) is closed as failed with the
 * reason on the request, its thread and the card thread, and is not offered again. Any other rejection is re-queued
 * and offered again as before.
 */
let w: World;
let r: FakeRunner;
let cardId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  cardId = (await w.card({ title: 'Needs a scan' })).id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  // one request at a time: earlier ones must not take the engineer's slot
  await q(`UPDATE devops_requests SET status='done', shift_id=NULL WHERE status IN ('queued','running')`);
  await q(`UPDATE shifts SET status='ended' WHERE kind='devops' AND status <> 'ended'`);
  w.t.app.ctx.services.dispatcher.cooldown.clear();
});

const WHY =
  "a read-only scan runs outside the runner's safety box, and opencode's own settings cannot hold them: use Claude Code for it";

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const row = async (id: string): Promise<any> =>
  (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0];
const offersOf = (requestId: string, from: number) =>
  r.received
    .slice(from)
    .filter((f: any) => f.type === 'shift.start' && f.kind === 'devops' && f.devops?.requestId === requestId);
const runtimeOf = async (shiftId: string) =>
  String((await q('SELECT runtime FROM shifts WHERE id=$1', [shiftId]))[0]?.runtime);

async function request(summary: string, withCard = true): Promise<string> {
  const res = await ok<any>(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary, ...(withCard ? { cardId } : {}) },
    }),
    201,
  );
  return res.request.id as string;
}

async function dispatched(requestId: string): Promise<string> {
  const from = r.received.length;
  await dispatcher().run();
  const start = await r.waitFor(
    'shift.start',
    (f) => f.kind === 'devops' && f.devops?.requestId === requestId,
    5000,
    from,
  );
  return start.shiftId as string;
}

async function reject(shiftId: string, extra: Record<string, unknown>) {
  r.rejected(shiftId, 'internal', extra);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'ended']))[0],
    5000,
    'shift ended',
  );
  await w.t.app.ctx.notifier.flush();
}

/** Two more dispatcher passes with the rejection cooldown out of the way (it alone would hide a second offer). */
async function twoPasses() {
  for (let i = 0; i < 2; i++) {
    dispatcher().cooldown.clear();
    w.t.clock.advance(31_000);
    // the fake runner sends no heartbeat while the test clock moves: keep the workstation online
    await q('UPDATE workstations SET last_seen_at=$2 WHERE id=$1', [w.workstationId, w.t.clock.now()]);
    await dispatcher().run();
    await new Promise((res) => setTimeout(res, 200));
  }
}

const eventTypes = async (requestId: string) =>
  (await q(`SELECT type FROM events WHERE stream_id=$1`, [streamId.thread(requestId)])).map((e) =>
    String(e.type),
  );

describe('a DevOps request refused for the runtime', () => {
  it.each([
    ['runtime_role_refused', `runtime_role_refused: ${WHY}`],
    ['the start-failure prefix', `Shift could not start: runtime_role_refused: ${WHY}`],
    ['codex_role_refused', `codex_role_refused: ${WHY}`],
  ])('%s: closed as failed with the reason, on the request and the card thread', async (_name, detail) => {
    const id = await request(`scan the app (${_name})`);
    const shiftId = await dispatched(id);
    const runtime = await runtimeOf(shiftId);
    await reject(shiftId, { detail });

    const rec = await row(id);
    expect(rec.status).toBe('failed');
    expect(rec.context.runtimeRefusal).toEqual({ runtime, what: 'this DevOps request', why: WHY });
    expect(rec.result_summary).toContain(WHY);
    expect(rec.result_summary).toContain(`DevOps on ${runtime} cannot do this DevOps request`);
    const types = await eventTypes(id);
    expect(types).not.toContain('DevOpsRequestRequeued');
    expect(types).toContain('DevOpsRequestCompleted');

    const reqLines = await q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      rec.thread_id,
    ]);
    expect(reqLines.filter((m) => String(m.body).includes(WHY))).toHaveLength(1);
    expect(reqLines.some((m) => /back in the queue/.test(String(m.body)))).toBe(false);
    const cardLines = await q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      cardId,
    ]);
    const line = cardLines.find((m) => String(m.body).includes(WHY) && m.data?.devopsRequestId === id);
    expect(line?.data?.runtimeRefusal).toMatchObject({ runtime, why: WHY });
  });

  // GWP-576: the differences that remain on the Gemini CLI and Codex (docs/RUNNER.md, "DevOps on every runtime and
  // backend"): each reaches the request and the card thread with its own reason, never re-queued
  it.each([
    [
      'codex',
      'codex_role_refused',
      devopsRuntimeProblem('codex', { harness: true, runtimeVersion: '0.170.0' }) as string,
    ],
    [
      'codex',
      'codex_role_refused',
      "DevOps needs its approval ceiling, which cannot be held here: Codex starts commands with this computer's login shell (/usr/bin/zsh), which the runner's guard shell does not cover: make bash the runner user's login shell",
    ],
    [
      'codex',
      'codex_role_refused',
      devopsRuntimeProblem('codex', { harness: true, runtimeVersion: null }) as string,
    ],
    [
      'gemini',
      'runtime_role_refused',
      'the runner could not set up the audited model route for google (no Google Gemini key on this workstation), and DevOps never runs without it',
    ],
    [
      'codex',
      'codex_role_refused',
      'the runner could not set up the audited model route for openai (the runner did not attach the model-call audit to this box), and DevOps never runs without it',
    ],
  ])('%s, %s: a remaining difference is closed with its own reason', async (name, prefix, why) => {
    const id = await request(`deploy the app (${name}: ${why.slice(0, 40)})`);
    const shiftId = await dispatched(id);
    const runtime = await runtimeOf(shiftId);
    await reject(shiftId, { detail: `${prefix}: ${why}` });
    const rec = await row(id);
    expect(rec.status).toBe('failed');
    expect(rec.context.runtimeRefusal).toEqual({ runtime, what: 'this DevOps request', why });
    expect(rec.result_summary).toContain(why);
    expect(await eventTypes(id)).not.toContain('DevOpsRequestRequeued');
  });

  it('is not offered again on the next two passes, until Retry', async () => {
    const id = await request('scan the app, then try again');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: `runtime_role_refused: ${WHY}` });
    expect((await row(id)).status).toBe('failed');

    const from = r.received.length;
    await twoPasses();
    expect(offersOf(id, from)).toHaveLength(0);
    expect((await row(id)).status).toBe('failed');

    // someone acts: Retry reopens it, clears the stale refusal, and the next pass offers it
    await ok<any>(
      w.t.req('POST', `/api/devops/requests/${id}/retry`, {
        cookie: w.owner.cookie,
        body: { source: 'list' },
      }),
    );
    const retried = await row(id);
    expect(retried.status).toBe('queued');
    expect(retried.context?.runtimeRefusal).toBeUndefined();
    dispatcher().cooldown.clear();
    await dispatched(id);
  });

  it('a request without a card: closed with the reason on its own thread only', async () => {
    const id = await request('scan without a card', false);
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: `runtime_role_refused: ${WHY}` });
    const rec = await row(id);
    expect(rec.status).toBe('failed');
    expect(rec.context.runtimeRefusal.why).toBe(WHY);
  });
});

describe('other rejections are unchanged', () => {
  it('a normal internal rejection is re-queued and offered again (the harness sees a second offer)', async () => {
    const id = await request('install jq');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: 'Shift could not start: spawn ENOENT' });
    const rec = await row(id);
    expect(rec.status).toBe('queued');
    expect(rec.context?.runtimeRefusal).toBeUndefined();
    expect(await eventTypes(id)).toContain('DevOpsRequestRequeued');

    const from = r.received.length;
    await twoPasses();
    expect(offersOf(id, from).length).toBeGreaterThanOrEqual(1);
  });

  it('a detail that only mentions the words is not a runtime refusal', async () => {
    const id = await request('install ripgrep');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: 'box failed: see runtime_role_refused: in the log' });
    expect((await row(id)).status).toBe('queued');
  });
});

// A runtime change of the DevOps engineer reopens the requests closed for the old runtime, once (GWP-562 follow-up).
describe('the DevOps engineer moves to a runtime that can do the work', () => {
  const ctx = () => w.t.app.ctx;
  const reopenedEvents = async (requestId: string) =>
    (await eventTypes(requestId)).filter((t) => t === 'DevOpsRequestReopened').length;
  const lines = async (threadId: string, requestId?: string) =>
    (
      await q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [threadId])
    ).filter(
      (m) =>
        m.data?.runtimeReopened === true &&
        (requestId === undefined || m.data?.devopsRequestId === requestId),
    );
  // A runtime that does work in the safety box but no read-only scan, and one that does both. Since GWP-576 every boxed
  // runtime runs scans and Codex is refused for its tool form, so the Codex row stands in for a box-only runtime here (its
  // tool-form refusal lifted and its scan flag off for this block only, both put back after it).
  const ids = Object.keys(RUNTIME_GUARANTEES);
  const codexRow = RUNTIME_GUARANTEES.codex as
    | { devopsScanInBox?: boolean; devopsBoxRefused?: string }
    | undefined;
  const savedCodex = codexRow ? { ...codexRow } : undefined;
  if (codexRow && !ids.some((id) => !devopsWorkProblem(id, '', 'box') && devopsWorkProblem(id, '', 'scan'))) {
    delete codexRow.devopsBoxRefused;
    codexRow.devopsScanInBox = false;
  }
  afterAll(() => {
    if (codexRow && savedCodex) {
      codexRow.devopsScanInBox = savedCodex.devopsScanInBox;
      if (savedCodex.devopsBoxRefused !== undefined) codexRow.devopsBoxRefused = savedCodex.devopsBoxRefused;
    }
  });
  const boxOnly = ids.find((id) => !devopsWorkProblem(id, '', 'box') && devopsWorkProblem(id, '', 'scan'));
  const both = ids.find(
    (id) => id !== 'mock' && !devopsWorkProblem(id, '', 'box') && !devopsWorkProblem(id, '', 'scan'),
  );

  const refused = async (summary: string, scan = false) => {
    const id = await request(summary);
    dispatcher().cooldown.clear(); // the engineer's pause after the previous refusal
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: `runtime_role_refused: ${WHY}` });
    if (scan)
      await q(
        `UPDATE devops_requests SET context = COALESCE(context, '{}'::jsonb) || '{"requestKind":"run_scan"}'::jsonb WHERE id=$1`,
        [id],
      );
    expect((await row(id)).status).toBe('failed');
    return id;
  };
  const engineer = async (requestId: string) => String((await row(requestId)).devops_agent_id);
  const moveTo = (agentId: string, runtime: string) =>
    withAppendTx(ctx().pool, async (tx) => {
      await q(`UPDATE agents SET runtime=$2 WHERE id=$1`, [agentId, runtime]);
      return runtimeReopenEvents(tx, agentId, runtime, '');
    });

  it('the text helpers name the work and the runtimes', () => {
    expect(refusedWorkKind({ context: { requestKind: 'run_scan' } })).toBe('scan');
    expect(refusedWorkKind({ context: { requestKind: 'deploy_scan' } })).toBe('scan');
    expect(refusedWorkKind({ context: {} })).toBe('box');
    expect(runtimeReopenText('opencode', 'claude-code', 'a read-only scan', 2)).toBe(
      'Reopened: the DevOps engineer now runs on claude-code instead of opencode, which can do a read-only scan. Attempt 2.',
    );
  });

  it('reopens every request refused for the old runtime once, with one line each, and nothing else', async () => {
    expect(boxOnly && both).toBeTruthy();
    const a = await refused('install jq after a refusal');
    const scan = await refused('scan after a refusal', true);
    // closed for another reason: no runtime refusal
    const other = await request('install ripgrep, crashed');
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [other]);
    const agentId = await engineer(a);
    const before = await row(a);

    // GWP-650: the workstation reports the box-only runtime (Codex on a proven version); set without a report frame, which
    // would realign the engineer
    await q(`UPDATE workstations SET runtimes = COALESCE(runtimes, '[]'::jsonb) || $2::jsonb WHERE id=$1`, [
      w.workstationId,
      JSON.stringify([{ id: boxOnly, version: '0.163.0', available: true, capabilities: [] }]),
    ]);
    // the owner's edit path: a runtime that does box work but no scan
    await ok<any>(
      w.t.req('PATCH', `/api/agents/${agentId}`, {
        cookie: w.owner.cookie,
        body: { runtime: boxOnly, acknowledgeUnsandboxed: true },
      }),
    );
    const reopened = await row(a);
    expect(reopened.status).toBe('queued');
    expect(reopened.attempt).toBe(Number(before.attempt ?? 1) + 1);
    expect(reopened.context.runtimeRefusal).toBeUndefined();
    expect(reopened.context.runtimeReopened).toMatchObject({
      from: before.context.runtimeRefusal.runtime,
      to: boxOnly,
    });
    expect(await reopenedEvents(a)).toBe(1);
    expect(await lines(reopened.thread_id)).toHaveLength(1);
    expect(await lines(cardId, a)).toHaveLength(1);
    // the scan: the new runtime still cannot do it, so it stays closed and keeps no marker
    const s1 = await row(scan);
    expect(s1.status).toBe('failed');
    expect(s1.context.runtimeReopened).toBeUndefined();
    expect((await row(other)).status).toBe('failed');

    // a change to a runtime that can scan: the scan reopens once, the first request is not touched again
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [a]);
    const evs = await moveTo(agentId, both as string);
    await withAppendTx(ctx().pool, (tx) => ctx().store.append(evs, { tx }));
    expect((await row(scan)).status).toBe('queued');
    expect(await reopenedEvents(scan)).toBe(1);
    expect(await reopenedEvents(a)).toBe(1);
    expect((await row(a)).status).toBe('failed');
    expect(await lines(cardId, scan)).toHaveLength(1);

    // the same change again, or another one: nothing more
    expect(await moveTo(agentId, both as string)).toHaveLength(0);
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [scan]);
    expect(await moveTo(agentId, boxOnly as string)).toHaveLength(0);
    expect(await reopenedEvents(scan)).toBe(1);
    expect(await lines(cardId, a)).toHaveLength(1);
    expect((await row(other)).status).toBe('failed');
    await q(`UPDATE agents SET runtime='mock', model='mock' WHERE id=$1`, [agentId]);
  });

  it('the system path: a hello without the engineer runtime moves it and reopens once', async () => {
    const id = await refused('install fd after a refusal');
    const agentId = await engineer(id);
    // the runtime reports its own model list (opencode has no built-in one)
    const models = [{ id: 'acme/coder-m', label: 'Coder M', tier: 'medium' as const }];
    await alignDevopsRuntime(ctx(), w.workstationId, [
      { id: 'mock', available: false },
      { id: both as string, available: true, models },
    ]);
    const moved = (await q('SELECT runtime, model FROM agents WHERE id=$1', [agentId]))[0];
    expect(moved?.runtime).toBe(both);
    // the mock's model name is not carried over to a runtime that does not know it
    expect(moved?.model).not.toBe('mock');
    const extras = { models: { [both as string]: models } };
    expect(isKnownChoice({ runtime: both as string, model: String(moved?.model) }, undefined, extras)).toBe(
      true,
    );
    expect((await row(id)).status).toBe('queued');
    expect(await reopenedEvents(id)).toBe(1);
    const actor = (
      await q(`SELECT actor_kind FROM events WHERE stream_id=$1 AND type='DevOpsRequestReopened'`, [
        streamId.thread(id),
      ])
    )[0];
    expect(actor?.actor_kind).toBe('system');
    // the same report again: the engineer's runtime is available, nothing happens
    await alignDevopsRuntime(ctx(), w.workstationId, [{ id: both as string, available: true }]);
    expect(await reopenedEvents(id)).toBe(1);
    await q(`UPDATE agents SET runtime='mock', model='mock' WHERE id=$1`, [agentId]);
  });
});
