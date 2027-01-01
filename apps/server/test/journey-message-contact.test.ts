import { beforeAll, describe, expect, it } from 'vitest';
import { decryptFor } from '../src/auth/secrets.ts';
import { FORM_START_CONTACT_PURPOSE } from '../src/commands/form-starts.ts';
import { JOURNEY_CONTACT_PURPOSE, sweepJourneyContacts } from '../src/journeys/messages.ts';
import { q } from './helpers/db.ts';
import { PNG, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok, until } from './helpers/world.ts';

/**
 * A run started by a form keeps the address of the e-mail field its Send a message steps use, and the answers they
 * picked, encrypted; it is gone when the run ends. Nothing is kept for a journey without such a step.
 */
const pf = usePublicFormsWorld({
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '1000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
  AOM_SMTP_URL: 'smtp://127.0.0.1:2525',
  AOM_MAIL_FROM: 'Server <noreply@example.test>',
});
// a journey with a Send a message step goes live only with outbound mail and a confirmed reply address
beforeAll(async () => {
  await q('UPDATE organizations SET reply_address=$1, reply_address_verified_at=now() WHERE id=$2', [
    'hiring@firm.example',
    pf.orgId,
  ]);
});
const ctx = () => pf.w.t.app.ctx;
const MARKER = 'QUOKKA-MARKER-5521';
const ADDRESS = 'jane.marker@example.com';
const FILES = [{ field: 'id_copy', name: 'id.png', bytes: PNG }];

const createJourney = async (steps: unknown[], handoffs: unknown[], first: string) =>
  (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: { name: 'Intake', recordType: 'client', firstStepId: first, steps, handoffs },
      }),
      201,
    )
  ).id as string;
const manual = (id: string) => ({ kind: 'wait', id, label: id });
const sendStep = (formId: string) => ({
  kind: 'send_message',
  id: 'thanks',
  label: 'Thanks',
  formId,
  emailField: 'email_addr',
  fields: ['full_name'],
  subject: 'Thanks {answer.full_name}',
  body: 'We got your application.',
});
const settled = (sid: string) =>
  until(
    async () => {
      const r = (await q('SELECT status FROM form_starts WHERE submission_id=$1', [sid]))[0] as any;
      return !r || r.status !== 'pending' ? (r ?? { status: 'none' }) : false;
    },
    5000,
    'form start',
  );

async function startedRun(withSendStep: boolean) {
  const { formId, publicId } = await pf.published(pf.definition('Application'));
  const j = await createJourney(
    withSendStep ? [manual('first'), sendStep(formId)] : [manual('first')],
    withSendStep ? [{ id: 'h1', from: 'first', to: 'thanks' }] : [],
    'first',
  );
  await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));
  const s = await pf.submit(publicId, { full_name: MARKER, email_addr: ADDRESS }, FILES);
  expect(s.complete?.status).toBe(200);
  expect((await settled(s.sid)).status).toBe('started');
  const run = ((await q('SELECT * FROM journey_instances WHERE journey_id=$1', [j])) as any[])[0];
  return { formId, sid: s.sid, run };
}

describe('the contact of a run started by a form', () => {
  it('is moved to the run, encrypted with the run id, and the start keeps nothing', async () => {
    const { formId, sid, run } = await startedRun(true);
    const start = (await q('SELECT * FROM form_starts WHERE submission_id=$1', [sid]))[0] as any;
    expect(start.contact_enc).toBeNull();
    const rows = (await q('SELECT * FROM journey_run_contacts WHERE instance_id=$1', [run.id])) as any[];
    expect(rows).toHaveLength(1);
    const raw = JSON.stringify(rows[0]);
    expect(raw).not.toContain(ADDRESS);
    expect(raw).not.toContain(MARKER);
    const plain = JSON.parse(await decryptFor(ctx(), JOURNEY_CONTACT_PURPOSE, run.id, rows[0].data_enc));
    expect(plain).toEqual({ formId, emails: { email_addr: ADDRESS }, answers: { full_name: MARKER } });
    // the copy does not open for another run, nor with the form start purpose
    await expect(decryptFor(ctx(), JOURNEY_CONTACT_PURPOSE, sid, rows[0].data_enc)).rejects.toThrow();
    await expect(decryptFor(ctx(), FORM_START_CONTACT_PURPOSE, run.id, rows[0].data_enc)).rejects.toThrow();
  });

  it('is deleted when the run is cancelled', async () => {
    const { run } = await startedRun(true);
    expect(await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [run.id])).toHaveLength(1);
    await ok(pf.api('POST', `/api/journey-instances/${run.id}/cancel`, {}));
    expect(await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [run.id])).toHaveLength(0);
  });

  it('the sweep removes the contact of a long-stuck run, of an ended or missing run, and stale form start copies', async () => {
    const stuck = (await startedRun(true)).run;
    const fresh = (await startedRun(true)).run;
    const ended = (await startedRun(true)).run;
    const days = ctx().config.journeyMail.contactStuckDays;
    const old = new Date(ctx().clock.now().getTime() - (days + 1) * 86_400_000);
    await q(`UPDATE journey_instances SET status='stuck', updated_at=$2 WHERE id=$1`, [stuck.id, old]);
    await q(`UPDATE journey_instances SET status='stuck', updated_at=now() WHERE id=$1`, [fresh.id]);
    // a projector that missed the end (belt and braces) and an orphan of an instance that is gone
    await q(`UPDATE journey_instances SET status='completed' WHERE id=$1`, [ended.id]);
    const orphan = '00000000-0000-4000-8000-000000000abc';
    const sample = (await q('SELECT * FROM journey_run_contacts WHERE instance_id=$1', [fresh.id]))[0] as any;
    await q(
      `INSERT INTO journey_run_contacts (instance_id, org_id, form_id, submission_id, data_enc, created_at)
       VALUES ($1,$2,$3,$4,$5,now())`,
      [orphan, sample.org_id, sample.form_id, sample.submission_id, sample.data_enc],
    );
    // a form start copy left on a started row, and one held for too long
    const held = await q(
      `UPDATE form_starts SET contact_enc='x', status='held', created_at=$1
        WHERE submission_id=(SELECT submission_id FROM journey_run_contacts WHERE instance_id=$2) RETURNING submission_id`,
      [old, stuck.id],
    );
    expect(held).toHaveLength(1);
    expect(await sweepJourneyContacts(ctx())).toBeGreaterThanOrEqual(4);
    const left = ((await q('SELECT instance_id FROM journey_run_contacts')) as any[]).map(
      (r) => r.instance_id,
    );
    expect(left).toContain(fresh.id);
    for (const gone of [stuck.id, ended.id, orphan]) expect(left).not.toContain(gone);
    expect(await q('SELECT 1 FROM form_starts WHERE contact_enc IS NOT NULL')).toHaveLength(0);
    // a second sweep has nothing to do
    expect(await sweepJourneyContacts(ctx())).toBe(0);
  });

  it('is not kept for a journey without a Send a message step for this form', async () => {
    const { sid, run } = await startedRun(false);
    expect(
      ((await q('SELECT contact_enc FROM form_starts WHERE submission_id=$1', [sid]))[0] as any).contact_enc,
    ).toBeNull();
    expect(await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [run.id])).toHaveLength(0);
  });

  it('no log line holds the address or the answer', async () => {
    await startedRun(true);
    const logged = JSON.stringify(pf.logs);
    expect(logged).not.toContain(ADDRESS);
    expect(logged).not.toContain(MARKER);
  });
});
