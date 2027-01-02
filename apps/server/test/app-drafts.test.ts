import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_DRAFT_CAPABILITY,
  type AppDraftPayload,
  type AppDraftQuestion,
  LEAVE_REQUEST_EXAMPLE,
  sampleAppDraft,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockingQuestions } from '../src/commands/app-drafts.ts';
import { uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let orgId: string;
let connectionId: string;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [APP_DRAFT_CAPABILITY, 'storage:1'] });
  await appoint(w);
  orgId = (await qa('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
  const c = await owner('POST', '/api/org/storage/connections', {
    kind: 'local',
    label: 'Firm folder',
    workstationId: w.workstationId,
  });
  connectionId = c.body.connection.id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const nextCommand = (from: number) =>
  r.waitFor('command', (c) => c.command === 'app.draft', 5000, from) as unknown as Promise<{
    commandId: string;
    payload: AppDraftPayload;
  }>;

async function startDraft(description = LEAVE_REQUEST_EXAMPLE) {
  const from = r.received.length;
  const res = await owner('POST', '/api/app-drafts', { description, projectId: w.projectId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body).toMatchObject({ state: 'drafting', phase: 'sent' });
  return { id: res.body.id as string, cmd: await nextCommand(from) };
}

async function answerRun(cmd: { commandId: string; payload: AppDraftPayload }, result: unknown) {
  r.send('command.result', { commandId: cmd.commandId, ok: true, result });
  await r.barrier();
}

async function readyDraft(description = LEAVE_REQUEST_EXAMPLE) {
  const { id, cmd } = await startDraft(description);
  await answerRun(cmd, {
    outcome: 'draft',
    requestId: cmd.payload.requestId,
    draft: sampleAppDraft(description, cmd.payload.facts),
  });
  const got = await owner('GET', `/api/app-drafts/${id}`);
  expect(got.body.state).toBe('ready');
  return { id, cmd, dto: got.body };
}

async function answerAll(id: string, dto: any) {
  let version = dto.version;
  for (const q of dto.open) {
    const answer =
      q.kind === 'storage'
        ? { kind: 'storage', connectionId }
        : q.kind === 'approver'
          ? { kind: 'approver', approver: { kind: 'project_owner' } }
          : { kind: 'workflow', workflowKey: 'unknown' };
    const res = await owner('POST', `/api/app-drafts/${id}/answer`, { version, key: q.key, answer });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    version = res.body.version;
  }
  return (await owner('GET', `/api/app-drafts/${id}`)).body;
}

const rowsFor = async (d: { form_id: string; journey_id: string }) => ({
  forms: (await qa('SELECT count(*)::int AS n FROM forms WHERE id=$1', [d.form_id]))[0].n,
  pubs: (await qa('SELECT count(*)::int AS n FROM form_publications WHERE form_id=$1', [d.form_id]))[0].n,
  journeys: (await qa('SELECT count(*)::int AS n FROM journeys WHERE id=$1', [d.journey_id]))[0].n,
});
const reserved = async (id: string) =>
  (await qa('SELECT form_id, journey_id FROM app_drafts WHERE id=$1', [id]))[0];

describe('describe an app: who may', () => {
  it('refuses a member, and a secret in the description', async () => {
    const m = await w.t.userSession(uniqueEmail('member'));
    await w.t.addOrgMember(orgId, m.id, 'member');
    const res = await w.t.req('POST', '/api/app-drafts', {
      cookie: m.cookie,
      headers: { 'x-aom-org': orgId },
      body: { description: LEAVE_REQUEST_EXAMPLE, projectId: w.projectId },
    });
    expect(res.status).toBe(403);
    expect(
      (await w.t.req('GET', '/api/app-drafts', { cookie: m.cookie, headers: { 'x-aom-org': orgId } })).status,
    ).toBe(403);
    const s = await owner('POST', '/api/app-drafts', {
      description: 'Use the password: hunter2hunter2 and key sk-abcdefghijklmnopqrstuvwxyz123456',
      projectId: w.projectId,
    });
    expect(s.status).toBe(422);
    expect(s.body.error.code).toBe('plan_secret');
  });

  it('refuses an Admin who is not the owner of the project', async () => {
    await q(`UPDATE project_members SET role='manager' WHERE project_id=$1 AND user_id=$2`, [
      w.projectId,
      w.owner.id,
    ]);
    try {
      const res = await owner('POST', '/api/app-drafts', {
        description: LEAVE_REQUEST_EXAMPLE,
        projectId: w.projectId,
      });
      expect(res.status).toBe(403);
    } finally {
      await q(`UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2`, [
        w.projectId,
        w.owner.id,
      ]);
    }
  });
});

describe('describe an app: the draft', () => {
  it('sends the request to the computer and creates no form or journey', async () => {
    const { id, cmd } = await startDraft();
    expect(cmd.payload.description).toBe(LEAVE_REQUEST_EXAMPLE);
    expect(cmd.payload.facts.workstationId).toBe(w.workstationId);
    expect(cmd.payload.previous).toBeNull();
    expect(await rowsFor(await reserved(id))).toEqual({ forms: 0, pubs: 0, journeys: 0 });
  });

  it('refuses an answer that is not text to the drafting question, in neutral words', async () => {
    const { id, cmd } = await startDraft();
    await answerRun(cmd, {
      outcome: 'question',
      requestId: cmd.payload.requestId,
      question: 'I need to know how many days.',
    });
    const dto = (await owner('GET', `/api/app-drafts/${id}`)).body;
    expect(dto.state).toBe('question');
    const res = await owner('POST', `/api/app-drafts/${id}/answer`, {
      version: dto.version,
      key: 'question',
      answer: { kind: 'storage', connectionId },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('draft_not_question');
    expect(res.body.error.message).toBe('there is no question to answer');
  });

  it('keeps the draft with its open questions, and refuses Make it live while they are open', async () => {
    const { id, dto } = await readyDraft();
    expect(dto.open.map((q: any) => q.key)).toEqual(
      expect.arrayContaining(['approver:s2', 'approver:s3', 'storage']),
    );
    expect(dto.draft.cannotDo.map((c: any) => c.limit)).toContain('calendar');
    const res = await owner('POST', `/api/app-drafts/${id}/live`, { version: dto.version });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('questions_open');
    expect(await rowsFor(await reserved(id))).toEqual({ forms: 0, pubs: 0, journeys: 0 });
  });

  it('turns an answer that cannot be used into a failure, and Try again asks the computer again', async () => {
    const { id, cmd } = await startDraft();
    await answerRun(cmd, { outcome: 'draft', requestId: cmd.payload.requestId, draft: { hello: 'world' } });
    expect((await owner('GET', `/api/app-drafts/${id}`)).body).toMatchObject({
      state: 'failed',
      failure: 'bad_output',
    });
    const from = r.received.length;
    const retry = await owner('POST', `/api/app-drafts/${id}/retry`, {});
    expect(retry.body.state).toBe('drafting');
    const again = await nextCommand(from);
    expect(again.payload.requestId).not.toBe(cmd.payload.requestId);
  });

  it('ignores a late result and fails a draft whose computer went away', async () => {
    const { id, cmd } = await startDraft();
    await q(`UPDATE app_drafts SET request_id=gen_random_uuid() WHERE id=$1`, [id]);
    await answerRun(cmd, {
      outcome: 'draft',
      requestId: cmd.payload.requestId,
      draft: sampleAppDraft(LEAVE_REQUEST_EXAMPLE, cmd.payload.facts),
    });
    expect((await owner('GET', `/api/app-drafts/${id}`)).body.state).toBe('drafting');
    w.t.clock.advance(10 * 60_000);
    expect((await owner('GET', `/api/app-drafts/${id}`)).body).toMatchObject({
      state: 'failed',
      failure: 'timeout',
    });
  });

  it('a Tweak redrafts with the current draft and keeps the answers that still apply', async () => {
    const { id, dto } = await readyDraft();
    const res = await owner('POST', `/api/app-drafts/${id}/answer`, {
      version: dto.version,
      key: 'storage',
      answer: { kind: 'storage', connectionId },
    });
    expect(res.status).toBe(200);
    const from = r.received.length;
    const tw = await owner('POST', `/api/app-drafts/${id}/tweak`, {
      version: res.body.version,
      text: 'Add a phone number',
    });
    expect(tw.body.state).toBe('drafting');
    const cmd = await nextCommand(from);
    expect(cmd.payload.tweaks).toEqual(['Add a phone number']);
    expect(cmd.payload.previous?.name).toBe(dto.draft.name);
    await answerRun(cmd, {
      outcome: 'draft',
      requestId: cmd.payload.requestId,
      draft: sampleAppDraft(LEAVE_REQUEST_EXAMPLE, cmd.payload.facts),
    });
    const after = (await owner('GET', `/api/app-drafts/${id}`)).body;
    expect(after.state).toBe('ready');
    expect(after.answers.storage).toMatchObject({ kind: 'storage', connectionId });
    const secret = await owner('POST', `/api/app-drafts/${id}/tweak`, {
      version: after.version,
      text: 'password: hunter2hunter2 key sk-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(secret.status).toBe(422);
  });
});

describe('describe an app: open in designer and make it live', () => {
  it('opens each part as a normal unpublished draft, once', async () => {
    const { id, dto } = await readyDraft();
    const full = await answerAll(id, dto);
    const f = await owner('POST', `/api/app-drafts/${id}/open`, { part: 'form' });
    const f2 = await owner('POST', `/api/app-drafts/${id}/open`, { part: 'form' });
    expect(f.status).toBe(200);
    expect(f2.body.id).toBe(f.body.id);
    expect((await owner('GET', `/api/forms/${f.body.id}`)).status).toBe(200);
    const j = await owner('POST', `/api/app-drafts/${id}/open`, { part: 'journey' });
    expect((await owner('GET', `/api/journeys/${j.body.id}`)).status).toBe(200);
    const d = await reserved(id);
    expect(await rowsFor(d)).toEqual({ forms: 1, pubs: 0, journeys: 1 });
    expect(full.opened).toEqual({ formId: null, journeyId: null });
  });

  it('makes the form, its publication and the journey, and a second press returns the same set', async () => {
    const { id, dto } = await readyDraft();
    const full = await answerAll(id, dto);
    expect(full.open).toEqual([]);
    const live = await owner('POST', `/api/app-drafts/${id}/live`, { version: full.version });
    expect(live.status, JSON.stringify(live.body)).toBe(201);
    const d = await reserved(id);
    expect(live.body).toMatchObject({ formId: d.form_id, journeyId: d.journey_id });
    expect(live.body.publicUrl).toContain('/f/');
    expect(await rowsFor(d)).toEqual({ forms: 1, pubs: 1, journeys: 1 });
    // the form starts the journey exactly when the journey's first step waits for this form (set in the same go-live)
    const jv = await owner('GET', `/api/journeys/${d.journey_id}`);
    const def = jv.body.definition;
    const first = def.steps.find((s: any) => s.id === def.firstStepId);
    const waitsForForm =
      first?.kind === 'wait' && first.waitFor?.kind === 'form' && first.waitFor.formId === d.form_id;
    const link = await qa('SELECT kind, journey_id, set_by FROM form_start_targets WHERE form_id=$1', [
      d.form_id,
    ]);
    expect(live.body.startsJourney ?? false).toBe(waitsForForm);
    expect(link).toEqual(
      waitsForForm ? [{ kind: 'journey', journey_id: d.journey_id, set_by: w.owner.id }] : [],
    );
    if (waitsForForm) expect(jv.body.startedByForms.map((f: any) => f.formId)).toEqual([d.form_id]);
    const [j] = await qa('SELECT created_by FROM journey_versions WHERE journey_id=$1 LIMIT 1', [
      d.journey_id,
    ]).catch(() => [null]);
    void j;
    const before = (await qa('SELECT count(*)::int AS n FROM forms'))[0].n;
    const again = await owner('POST', `/api/app-drafts/${id}/live`, { version: full.version });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(live.body);
    expect((await qa('SELECT count(*)::int AS n FROM forms'))[0].n).toBe(before);
    expect((await owner('GET', `/api/app-drafts/${id}`)).body.state).toBe('live');
    expect((await owner('DELETE', `/api/app-drafts/${id}`)).status).toBe(409);
  });

  it('rolls everything back when the journey cannot be made', async () => {
    const { id, dto } = await readyDraft();
    const full = await answerAll(id, dto);
    await q(`UPDATE project_members SET role='manager' WHERE project_id=$1 AND user_id=$2`, [
      w.projectId,
      w.owner.id,
    ]);
    try {
      const res = await owner('POST', `/api/app-drafts/${id}/live`, { version: full.version });
      expect(res.status).toBeGreaterThanOrEqual(400);
      const d = await reserved(id);
      expect(await rowsFor(d)).toEqual({ forms: 0, pubs: 0, journeys: 0 });
      // no form-to-journey link is left behind
      expect(await qa('SELECT 1 FROM form_start_targets WHERE form_id=$1', [d.form_id])).toEqual([]);
      expect((await owner('GET', `/api/app-drafts/${id}`)).body.state).toBe('ready');
    } finally {
      await q(`UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2`, [
        w.projectId,
        w.owner.id,
      ]);
    }
  });
});

describe('describe an app: the server makes no model call', () => {
  it.each(['commands/app-drafts.ts', 'routes/app-drafts.ts'])(
    '%s imports no model or provider code',
    (file) => {
      const text = readFileSync(join(import.meta.dirname, '..', 'src', file), 'utf8');
      for (const re of [
        /assistant\//,
        /provider-keys\//,
        /@anthropic-ai\//,
        /\bopenai\b/,
        /@google\/genai/,
        /\bfetch\(/,
      ])
        expect(text, `${file} matches ${re}`).not.toMatch(re);
    },
  );
});

describe('describe an app: what still blocks Make it live', () => {
  const qs = [
    { kind: 'storage', key: 'storage', text: 's' },
    { kind: 'approver', key: 'a', stepId: 's2', text: 'a' },
    { kind: 'workflow', key: 'w', stepId: 's3', text: 'w' },
    { kind: 'text', key: 'text:x', text: 't' },
  ] as AppDraftQuestion[];
  it('blocks on every question while nothing is opened in a designer', () => {
    expect(blockingQuestions({}, qs).map((x) => x.key)).toEqual(['storage', 'a', 'w', 'text:x']);
  });
  it('drops the storage question once the form is in its designer', () => {
    expect(blockingQuestions({ form_opened_at: new Date() }, qs).map((x) => x.key)).toEqual([
      'a',
      'w',
      'text:x',
    ]);
  });
  it('drops the approver and workflow questions once the journey is in its designer', () => {
    expect(blockingQuestions({ journey_opened_at: new Date() }, qs).map((x) => x.key)).toEqual([
      'storage',
      'text:x',
    ]);
  });
});
