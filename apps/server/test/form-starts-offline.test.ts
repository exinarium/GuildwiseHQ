import { describe, expect, it } from 'vitest';
import { sweepFormStarts } from '../src/commands/form-starts.ts';
import { sweepFormsOffline } from '../src/commands/forms-offline.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { q } from './helpers/db.ts';
import { messageText, waitForMessages } from './helpers/mailpit.ts';
import { PNG, serveStorage, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok, until } from './helpers/world.ts';

/**
 * "When someone fills in this form" with the firm's computer offline: the answers that arrive later through the secure
 * link start exactly one run, also when the same page session is sent online as well. The setting and the start rows
 * survive a projection rebuild unchanged.
 */
const pf = usePublicFormsWorld({
  AOM_FORMS_IP_BURST: '100000',
  AOM_FORMS_IP_PER_MIN: '100000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '100000',
  AOM_FORMS_OFFLINE_IP_BURST: '1000',
  AOM_FORMS_OFFLINE_IP_PER_HOUR: '100000',
  AOM_FORMS_OFFLINE_FORM_PER_HOUR: '100000',
  AOM_FORMS_OFFLINE_SETTLE_SEC: '0',
});
const ctx = () => pf.w.t.app.ctx;
const FILES = [{ field: 'id_copy', name: 'id.png', bytes: PNG }];

async function goOffline() {
  pf.stub.stop();
  pf.r.ws.close();
  await new Promise((r) => setTimeout(r, 300));
}
async function goOnline() {
  pf.r = await pf.w.connectRunner({ capabilities: ['storage:1'] });
  pf.stub = serveStorage(pf.r, pf.dir, pf.connectionId);
}
const journeyOf = async (name: string) =>
  (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: {
          name,
          recordType: 'client',
          firstStepId: 'a',
          steps: [{ kind: 'wait', id: 'a', label: 'a' }],
          handoffs: [],
        },
      }),
      201,
    )
  ).id as string;
const startsOf = async (formId: string) =>
  (await q('SELECT * FROM form_starts WHERE form_id=$1 ORDER BY created_at', [formId])) as any[];
const runsOf = async (journeyId: string) =>
  (await q('SELECT id FROM journey_instances WHERE journey_id=$1', [journeyId])) as any[];
const settledAll = (formId: string) =>
  until(
    async () => {
      const r = await startsOf(formId);
      return r.length > 0 && r.every((x) => x.status !== 'pending') ? r : false;
    },
    5000,
    'form starts',
  );

describe('offline: a late submission', () => {
  it('starts exactly one run, and the same page session sent online as well starts no second one', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Late'));
    const j = await journeyOf('Late journey');
    await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));

    await goOffline();
    const dto = (await pf.load(publicId)).json;
    expect(dto.availability).toBe('offline');
    const email = `late-${crypto.randomUUID().slice(0, 8)}@client.example`;
    const asked = await pf.post(`/api/public/forms/${publicId}/offline-requests`, {
      session: dto.session,
      nonce: '0',
      website: '',
      email,
    });
    expect(asked.status).toBe(202);

    await goOnline();
    await sweepFormsOffline(ctx());
    const msgs = await waitForMessages(email, 1);
    const token = /#c=([A-Za-z0-9._-]+)/.exec(await messageText(msgs[0]!.ID))?.[1] as string;
    const late = await pf.submit(publicId, { full_name: 'Late' }, FILES, token);
    expect(late.complete?.status).toBe(200);
    const first = await settledAll(formId);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ submission_id: late.sid, status: 'started' });
    expect(await runsOf(j)).toHaveLength(1);

    // the page that asked for the link also gets its answers through online (same page session): no second start
    const start = await pf.start(publicId, dto, { full_name: 'Late' }, FILES);
    expect(start.status).toBe(201);
    const sid = start.json.submissionId as string;
    expect(sid).not.toBe(late.sid);
    const put = await pf.put(`/api/public/forms/${publicId}/submissions/${sid}/parts/0`, PNG, {
      'x-upload-token': start.json.uploadToken,
      'x-file-name': 'id.png',
    });
    expect(put.status).toBe(200);
    const done = await pf.post(
      `/api/public/forms/${publicId}/submissions/${sid}/complete`,
      { answers: { full_name: 'Late' } },
      { 'x-upload-token': start.json.uploadToken },
    );
    expect(done.status).toBe(200);
    await sweepFormStarts(ctx());
    expect(await startsOf(formId)).toHaveLength(1);
    expect(await runsOf(j)).toHaveLength(1);
  });

  it('an offline case that came from a personal link never queues a start', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Personal offline'));
    const j = await journeyOf('Personal journey');
    await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));
    const link = await ok<any>(
      pf.api('POST', `/api/forms/${formId}/client-links`, { reference: 'CL-1' }),
      201,
    );
    const personal = /#c=(.+)$/.exec(link.url)?.[1] as string;
    await goOffline();
    const dto = (await pf.load(publicId, personal)).json;
    const email = `pers-${crypto.randomUUID().slice(0, 8)}@client.example`;
    expect(
      (
        await pf.post(`/api/public/forms/${publicId}/offline-requests`, {
          session: dto.session,
          nonce: '0',
          website: '',
          email,
          link: personal,
        })
      ).status,
    ).toBe(202);
    await goOnline();
    await sweepFormsOffline(ctx());
    const msgs = await waitForMessages(email, 1);
    const token = /#c=([A-Za-z0-9._-]+)/.exec(await messageText(msgs[0]!.ID))?.[1] as string;
    const s = await pf.submit(publicId, { full_name: 'Pers' }, FILES, token);
    expect(s.complete?.status).toBe(200);
    await sweepFormStarts(ctx());
    expect(await startsOf(formId)).toHaveLength(0);
    expect(await runsOf(j)).toHaveLength(0);
  });
});

describe('projections:rebuild', () => {
  it('keeps form_starts (operational) and replays form_start_targets unchanged', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Rebuild starts'));
    const j = await journeyOf('Rebuild journey');
    await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));
    const s = await pf.submit(publicId, { full_name: 'R' }, FILES);
    expect(s.complete?.status).toBe(200);
    await settledAll(formId);
    const targets = () => q('SELECT * FROM form_start_targets WHERE form_id=$1', [formId]);
    const starts = () => startsOf(formId);
    const before = { targets: await targets(), starts: await starts() };
    expect(before.targets).toHaveLength(1);
    expect(before.starts).toHaveLength(1);

    await rebuildProjections(ctx().pool, ctx().store);

    expect(await targets()).toEqual(before.targets);
    expect(await starts()).toEqual(before.starts);
    const journey = await ok<any>(pf.api('GET', `/api/journeys/${j}`));
    expect(journey.startedByForms).toEqual([{ formId, title: 'Rebuild starts' }]);
  });
});
