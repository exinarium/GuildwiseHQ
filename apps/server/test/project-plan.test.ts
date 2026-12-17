import {
  completePlan,
  BOOTSTRAP_CAPABILITY,
  PROJECT_PLAN_CAPABILITY,
  type ProjectPlan,
  type ProjectPlanPayload,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The project plan draft (2.0 B4): the server sends `project.plan` to the user's computer and keeps the result as a
 * draft. Nothing is created until "Start the project"; throwing the draft away leaves nothing behind.
 */

let w: World;
let r: FakeRunner;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const SENTENCE = 'A booking site for my dog-grooming salon, with text reminders and a deposit at booking.';
let orgId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [PROJECT_PLAN_CAPABILITY, BOOTSTRAP_CAPABILITY] });
  await appoint(w);
  orgId = (await qa('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await owner('DELETE', '/api/project-plan');
});

const nextPlanCommand = (from: number) =>
  r.waitFor('command', (c) => c.command === 'project.plan', 5000, from) as unknown as Promise<{
    commandId: string;
    payload: ProjectPlanPayload;
  }>;

function planFor(p: ProjectPlanPayload, key = 'PAW'): ProjectPlan {
  const res = completePlan(
    {
      kind: 'plan',
      name: 'Pawsome Booking',
      key,
      builtWith: {
        pick: { id: 'nextjs', reason: 'Bookings need pages, sign-in, payments and a database.' },
        alternatives: [
          { id: 'astro', reason: 'Best when the site is mostly pages.' },
          { id: 'django', reason: 'A good fit if you know Python.' },
        ],
      },
      repository: 'new',
      crew: { preset: 'product', reason: 'Accounts and payments.' },
      firstCards: [{ title: 'Book a slot', description: 'Service, groomer, time.' }],
    },
    p.facts,
  );
  if (!res.ok) throw new Error(res.reason);
  return res.plan;
}

async function answer(cmd: { commandId: string; payload: ProjectPlanPayload }, result: unknown) {
  r.send('command.result', { commandId: cmd.commandId, ok: true, result });
  await r.barrier();
}

async function counts() {
  const [p] = await qa('SELECT count(*)::int AS n FROM projects WHERE org_id=$1', [orgId]);
  const [a] = await qa('SELECT count(*)::int AS n FROM agents WHERE org_id=$1', [orgId]);
  const [c] = await qa(
    'SELECT count(*)::int AS n FROM cards c JOIN projects p ON p.id=c.project_id WHERE p.org_id=$1',
    [orgId],
  );
  const [rp] = await qa(
    'SELECT count(*)::int AS n FROM repos x JOIN projects p ON p.id=x.project_id WHERE p.org_id=$1',
    [orgId],
  ).catch(() => [{ n: -1 }]);
  return { projects: p.n, agents: a.n, cards: c.n, repos: rp.n };
}

/** Starts a draft and returns the command the computer got. */
async function startDraft(text = SENTENCE) {
  const from = r.received.length;
  const res = await owner('POST', '/api/project-plan', { source: { kind: 'sentence', text } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body).toMatchObject({ state: 'drafting', phase: 'sent' });
  return nextPlanCommand(from);
}

describe('project plan draft', () => {
  it('has no draft to begin with', async () => {
    const res = await owner('GET', '/api/project-plan');
    expect(res.status).toBe(204);
  });

  it('keeps a new draft waiting when the server clock is ahead of the database clock', async () => {
    w.t.clock.advance(3 * 24 * 3600_000);
    const cmd = await startDraft();
    const res = await owner('GET', '/api/project-plan');
    expect(res.body).toMatchObject({ state: 'drafting' });
    expect(res.body.failure ?? null).toBeNull();
    await answer(cmd, { outcome: 'plan', requestId: cmd.payload.requestId, plan: planFor(cmd.payload) });
    expect((await owner('GET', '/api/project-plan')).body).toMatchObject({ state: 'ready' });
  });

  it('sends the request to the computer, keeps the plan, saves edits, and creates nothing', async () => {
    const before = await counts();
    const cmd = await startDraft();
    expect(cmd.payload.source).toEqual({ kind: 'sentence', text: SENTENCE });
    expect(cmd.payload.facts.workstationId).toBe(w.workstationId);
    expect(cmd.payload.facts.takenKeys.length).toBeGreaterThan(0);
    // the computer has the request: the waiting view moves on
    expect((await owner('GET', '/api/project-plan')).body.phase).toBe('received');

    await answer(cmd, { outcome: 'plan', requestId: cmd.payload.requestId, plan: planFor(cmd.payload) });
    const ready = (await owner('GET', '/api/project-plan')).body;
    expect(ready.state).toBe('ready');
    expect(ready.plan.name).toBe('Pawsome Booking');
    // the sentence does not stay in the queue table
    const [row] = await qa('SELECT payload FROM runner_commands WHERE id=$1', [cmd.commandId]);
    expect(JSON.stringify(row.payload)).not.toContain('dog-grooming');

    const edited = { ...ready.plan, name: 'Happy Paws', key: 'HAPPY' };
    const put = await owner('PUT', '/api/project-plan', { version: ready.version, plan: edited });
    expect(put.status).toBe(200);
    expect(put.body.version).toBe(ready.version + 1);
    // read back (a reload, or a new browser session)
    const again = (await owner('GET', '/api/project-plan')).body;
    expect(again.plan).toMatchObject({ name: 'Happy Paws', key: 'HAPPY' });

    // a stale version is refused
    const stale = await owner('PUT', '/api/project-plan', { version: ready.version, plan: edited });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('plan_changed');

    // a key another project uses is refused
    const [taken] = await qa('SELECT key FROM projects WHERE id=$1', [w.projectId]);
    const dup = await owner('PUT', '/api/project-plan', {
      version: again.version,
      plan: { ...edited, key: taken.key },
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('project_key_taken');

    // an invalid plan (one alternative) is refused
    const bad = await owner('PUT', '/api/project-plan', {
      version: again.version,
      plan: {
        ...edited,
        builtWith: { ...edited.builtWith, alternatives: [edited.builtWith.alternatives[0]] },
      },
    });
    expect(bad.status).toBe(400);

    expect(await counts()).toEqual(before);

    // nothing in the draft looks like a sign-in
    const [d] = await qa('SELECT * FROM project_plan_drafts WHERE org_id=$1', [orgId]);
    expect(JSON.stringify(d)).not.toMatch(/token|password|secret|sk-|ghp_|postgres:\/\//i);
  });

  it('keeps the draft and its edits over a projection rebuild', async () => {
    const cmd = await startDraft();
    await answer(cmd, { outcome: 'plan', requestId: cmd.payload.requestId, plan: planFor(cmd.payload) });
    const ready = (await owner('GET', '/api/project-plan')).body;
    const saved = await owner('PUT', '/api/project-plan', {
      version: ready.version,
      plan: { ...ready.plan, name: 'Pawsome Rebuilt' },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store, w.t.clock.now());
    const after = await owner('GET', '/api/project-plan');
    expect(after.body).toMatchObject({ state: 'ready', plan: { name: 'Pawsome Rebuilt' } });
  });

  it('throws the draft away: the row is deleted and the request cancelled', async () => {
    const before = await counts();
    const cmd = await startDraft();
    const from = r.received.length;
    const del = await owner('DELETE', '/api/project-plan');
    expect(del.status).toBe(204);
    const cancel = await r.waitFor('command', (c) => c.command === 'project.plan.cancel', 5000, from);
    expect(cancel.payload).toEqual({ requestId: cmd.payload.requestId });
    expect(await qa('SELECT 1 FROM project_plan_drafts WHERE org_id=$1', [orgId])).toHaveLength(0);
    // a late answer for the thrown-away draft changes nothing
    await answer(cmd, { outcome: 'plan', requestId: cmd.payload.requestId, plan: planFor(cmd.payload) });
    expect((await owner('GET', '/api/project-plan')).status).toBe(204);
    expect(await counts()).toEqual(before);
  });

  it('ignores a late result after the sentence was changed', async () => {
    const first = await startDraft();
    const d = (await owner('GET', '/api/project-plan')).body;
    const from = r.received.length;
    const re = await owner('POST', '/api/project-plan/redraft', {
      version: d.version,
      source: { kind: 'sentence', text: 'A phone app for dog owners to book a groomer' },
    });
    expect(re.status).toBe(200);
    const second = await nextPlanCommand(from);
    expect(second.payload.requestId).not.toBe(first.payload.requestId);
    await answer(first, {
      outcome: 'plan',
      requestId: first.payload.requestId,
      plan: planFor(first.payload),
    });
    expect((await owner('GET', '/api/project-plan')).body.state).toBe('drafting');
    await answer(second, {
      outcome: 'plan',
      requestId: second.payload.requestId,
      plan: planFor(second.payload),
    });
    expect((await owner('GET', '/api/project-plan')).body.state).toBe('ready');
  });

  it('asks the question, then plans with the answer', async () => {
    const cmd = await startDraft('an app');
    await answer(cmd, {
      outcome: 'question',
      requestId: cmd.payload.requestId,
      question: 'I need to know who will use it and what they should be able to do.',
    });
    const q1 = (await owner('GET', '/api/project-plan')).body;
    expect(q1.state).toBe('question');
    expect(q1.question).toMatch(/^I need to know/);
    const from = r.received.length;
    const ans = await owner('POST', '/api/project-plan/answer', {
      version: q1.version,
      answer: 'Dog owners booking a grooming slot',
    });
    expect(ans.status).toBe(200);
    const cmd2 = await nextPlanCommand(from);
    expect(cmd2.payload.exchanges).toEqual([
      {
        question: 'I need to know who will use it and what they should be able to do.',
        answer: 'Dog owners booking a grooming slot',
      },
    ]);
    await answer(cmd2, { outcome: 'plan', requestId: cmd2.payload.requestId, plan: planFor(cmd2.payload) });
    expect((await owner('GET', '/api/project-plan')).body.state).toBe('ready');
  });

  it('shows a result that is not a plan as a failure, never a part of a plan', async () => {
    const cmd = await startDraft();
    await answer(cmd, {
      outcome: 'plan',
      requestId: cmd.payload.requestId,
      plan: { ...planFor(cmd.payload), builtWith: undefined },
    });
    const d = (await owner('GET', '/api/project-plan')).body;
    expect(d).toMatchObject({ state: 'failed', failure: 'bad_output', plan: null });
  });

  it('refuses a sentence with a password in it', async () => {
    const res = await owner('POST', '/api/project-plan', {
      source: {
        kind: 'sentence',
        text: 'A site; use the key ghp_abcdefghijklmnopqrstuvwxyz0123456789 for it',
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('plan_secret');
  });

  it('creates exactly one project on Start the project', async () => {
    const before = await counts();
    const cmd = await startDraft();
    await answer(cmd, {
      outcome: 'plan',
      requestId: cmd.payload.requestId,
      plan: planFor(cmd.payload, 'STARTED'),
    });
    const d = (await owner('GET', '/api/project-plan')).body;
    expect(await counts()).toEqual(before);
    const res = await owner('POST', '/api/project-plan/start', { version: d.version });
    expect(res.status).toBe(201);
    const [p] = await qa('SELECT key, name FROM projects WHERE id=$1', [res.body.projectId]);
    expect(p).toMatchObject({ key: 'STARTED', name: 'Pawsome Booking' });
    expect((await counts()).projects).toBe(before.projects + 1);
    // the open draft is gone; the started one is kept as the hand-over record
    expect((await owner('GET', '/api/project-plan')).status).toBe(204);
    // the start made one job with eight steps: the project is done, the repository waits for the computer
    expect(res.body.jobId).toMatch(/^[0-9a-f-]{36}$/);
    const steps = await qa('SELECT step, state FROM bootstrap_steps WHERE job_id=$1 ORDER BY position', [
      res.body.jobId,
    ]);
    expect(steps.map((x) => x.step)).toEqual([
      'project',
      'repository',
      'tools',
      'starter',
      'commit',
      'testcopy',
      'crew',
      'handover',
    ]);
    expect(steps[0]?.state).toBe('done');
    expect(steps[1]?.state).toBe('running');
    // a second click on the same version answers with the same job and makes nothing more
    const again = await owner('POST', '/api/project-plan/start', { version: d.version });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(res.body);
    expect((await counts()).projects).toBe(before.projects + 1);
    const [{ n }] = (await qa('SELECT count(*)::int AS n FROM bootstrap_jobs WHERE project_id=$1', [
      res.body.projectId,
    ])) as { n: number }[];
    expect(n).toBe(1);
  });
});
