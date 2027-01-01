import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { classifyMailError, sendOne, settleStaleSending } from '../src/journeys/messages.ts';
import { journeyTick } from '../src/journeys/tick.ts';
import { createMailer } from '../src/mail/mailer.ts';
import { q } from './helpers/db.ts';
import { captureTransport } from './helpers/mail-transport.ts';
import { PNG, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok, until } from './helpers/world.ts';

/**
 * Send a message steps end to end on the server: automatic and review mode, at most one mail per step visit, the
 * limits with one Desk notice per window, and answers that try to add headers or links.
 */
const pf = usePublicFormsWorld({
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '1000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
  AOM_SMTP_URL: 'smtp://127.0.0.1:2525',
  AOM_MAIL_FROM: 'Server <noreply@example.test>',
});
const ctx = () => pf.w.t.app.ctx;
const ADDRESS = 'jane.marker@example.com';
const REPLY = 'hiring@firm.example';
const FILES = [{ field: 'id_copy', name: 'id.png', bytes: PNG }];
let transport: ReturnType<typeof captureTransport>;

const sendStep = (formId: string, extra: Record<string, unknown> = {}) => ({
  kind: 'send_message',
  id: 'thanks',
  label: 'Thanks',
  formId,
  emailField: 'email_addr',
  fields: ['full_name', 'notes'],
  subject: 'Thanks {answer.full_name}',
  body: 'Dear {answer.full_name},\n\nYou wrote: {answer.notes}',
  link: { url: 'https://cal.example.com/firm/interview', label: 'Book a time' },
  ...extra,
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

async function run(answers: Record<string, string>, extra: Record<string, unknown> = {}) {
  const { formId, publicId } = await pf.published(pf.definition('Application'));
  const j = (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: {
          name: 'Intake',
          recordType: 'client',
          firstStepId: 'thanks',
          steps: [sendStep(formId, extra)],
          handoffs: [],
        },
      }),
      201,
    )
  ).id as string;
  await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));
  const s = await pf.submit(publicId, { email_addr: ADDRESS, ...answers }, FILES);
  expect(s.complete?.status).toBe(200);
  expect((await settled(s.sid)).status).toBe('started');
  const inst = ((await q('SELECT * FROM journey_instances WHERE journey_id=$1', [j])) as any[])[0];
  await journeyTick(ctx());
  return { journeyId: j, inst, msg: () => msgOf(inst.id) };
}
const msgOf = async (instanceId: string) =>
  (
    (await q('SELECT * FROM journey_messages WHERE instance_id=$1 ORDER BY created_at', [
      instanceId,
    ])) as any[]
  )[0];
const instOf = async (id: string) =>
  ((await q('SELECT * FROM journey_instances WHERE id=$1', [id])) as any[])[0];
const header = (raw: string, name: string) =>
  raw
    .split('\n\n')[0]
    ?.replace(/\n[ \t]+/g, ' ')
    .split('\n')
    .filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));

beforeAll(async () => {
  await q('UPDATE organizations SET reply_address=$1, reply_address_verified_at=now() WHERE id=$2', [
    REPLY,
    pf.orgId,
  ]);
});
beforeEach(async () => {
  transport = captureTransport();
  ctx().mailer = createMailer('smtp://127.0.0.1:2525', ctx().config.mailFrom, { transport });
  Object.assign(ctx().config.journeyMail, {
    perRun: 5,
    perJourneyHour: 20,
    perOrgDay: 100,
    serverPerHour: 0,
  });
  // each test starts clean: runs of earlier tests no longer wait (their step would be entered again)
  await q(`UPDATE journey_instances SET status='cancelled' WHERE status='waiting'`);
  await q('DELETE FROM journey_messages');
  await q('DELETE FROM journey_message_limit_hits');
});

describe('automatic mode', () => {
  it('sends one mail when the step starts, names the organization, sets Reply-To and moves the run on', async () => {
    const r = await run({ full_name: 'Jane', notes: 'hello' }, { mode: 'automatic' });
    expect(transport.sent).toHaveLength(1);
    const raw = transport.sent[0]!.raw;
    expect(header(raw, 'To')).toEqual([`To: ${ADDRESS}`]);
    expect(header(raw, 'Subject')).toEqual(['Subject: Thanks Jane']);
    expect(transport.replyToHeader()).toBe(REPLY);
    expect(transport.fromHeader()).toContain('<noreply@example.test>');
    expect(header(raw, 'Auto-Submitted')).toEqual(['Auto-Submitted: auto-generated']);
    expect(header(raw, 'Message-ID')?.[0]).toMatch(/^Message-ID: <jm\.[a-f0-9]{32}@/);
    const m = await r.msg();
    expect(m.status).toBe('accepted');
    expect(m.masked_to).toBe('j***@e***.com');
    expect((await instOf(r.inst.id)).status).toBe('completed');
    // the run ended: its address is gone
    expect(await q('SELECT 1 FROM journey_run_contacts WHERE instance_id=$1', [r.inst.id])).toHaveLength(0);
    // a second tick and a second send call do nothing
    await journeyTick(ctx());
    expect(await sendOne(ctx(), m.id)).toBe(false);
    expect(transport.sent).toHaveLength(1);
  });
});

describe('review mode', () => {
  it('sends nothing before approval, previews the masked message, and a repeated approval sends once', async () => {
    const r = await run({ full_name: 'Jane', notes: 'hello' });
    expect(transport.sent).toHaveLength(0);
    const m = await r.msg();
    expect(m.status).toBe('review');
    const desk = (await q('SELECT * FROM desk_items WHERE id=$1', [m.desk_item_id])) as any[];
    expect(JSON.stringify(desk)).not.toContain(ADDRESS);
    expect(JSON.stringify(desk)).not.toContain('Jane');
    const p = await ok<any>(pf.api('GET', `/api/journey-messages/${m.id}`));
    expect(p.maskedTo).toBe('j***@e***.com');
    expect(JSON.stringify(p)).not.toContain(ADDRESS);
    expect(p.preview.subject).toBe('Thanks Jane');
    expect(p.preview.replyTo).toBe(REPLY);
    // a stale hash is refused
    const bad = await pf.api('POST', `/api/journey-messages/${m.id}/send`, { contentHash: 'a'.repeat(64) });
    expect(bad.status).toBe(409);
    const body = { contentHash: p.preview.contentHash };
    const [a, b] = await Promise.all([
      pf.api('POST', `/api/journey-messages/${m.id}/send`, body),
      pf.api('POST', `/api/journey-messages/${m.id}/send`, body),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    await ok(pf.api('POST', `/api/journey-messages/${m.id}/send`, body));
    await journeyTick(ctx());
    expect(transport.sent).toHaveLength(1);
    const done = await r.msg();
    expect(done.status).toBe('accepted');
    expect(done.approved_by).toBe(pf.w.owner.id);
    // the run history: sent, accepted with the relay's code, approved by the owner, the address masked only
    const h = await ok<any>(pf.api('GET', `/api/journey-instances/${r.inst.id}`));
    const line = h.history.find((x: any) => x.stepId === 'thanks').message;
    expect(line).toMatchObject({ mode: 'review', status: 'accepted', maskedTo: 'j***@e***.com' });
    expect(line.approvedBy).toEqual(expect.any(String));
    expect(line.approvedAt).toEqual(expect.any(String));
    expect(JSON.stringify(h.history)).not.toContain(ADDRESS);
    expect(JSON.stringify(h)).not.toContain(ADDRESS);
  });

  it('stopping sends nothing, records it, and the run moves on', async () => {
    const r = await run({ full_name: 'Jane', notes: 'x' });
    const m = await r.msg();
    await ok(pf.api('POST', `/api/journey-messages/${m.id}/stop`, {}));
    await journeyTick(ctx());
    expect(transport.sent).toHaveLength(0);
    const s = await r.msg();
    expect(s.status).toBe('stopped');
    expect(s.stopped_by).toBe(pf.w.owner.id);
    const h = await ok<any>(pf.api('GET', `/api/journey-instances/${r.inst.id}`));
    expect(h.history.find((x: any) => x.stepId === 'thanks').message).toMatchObject({
      status: 'stopped',
      stoppedBy: expect.any(String),
      smtpCode: null,
    });
    expect((await instOf(r.inst.id)).status).not.toBe('waiting');
  });

  it('cancelling the run stops the message', async () => {
    const r = await run({ full_name: 'Jane', notes: 'x' });
    await ok(pf.api('POST', `/api/journey-instances/${r.inst.id}/cancel`, {}));
    expect((await r.msg()).status).toBe('stopped');
    await journeyTick(ctx());
    expect(transport.sent).toHaveLength(0);
  });
});

describe('injection', () => {
  it('CR/LF in answers adds no header; URLs and HTML in answers are no links', async () => {
    await run(
      {
        full_name: 'x\r\nBcc: evil@x.com\r\nSubject: y',
        notes: '<a href="https://evil.com">x</a> javascript:alert(1) <script>1</script> https://evil.com',
      },
      { mode: 'automatic' },
    );
    expect(transport.sent).toHaveLength(1);
    const raw = transport.sent[0]!.raw;
    expect(header(raw, 'Bcc')).toEqual([]);
    expect(header(raw, 'Subject')).toHaveLength(1);
    expect(header(raw, 'To')).toEqual([`To: ${ADDRESS}`]);
    const html = String(transport.sent[0]!.options.html);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="https://cal.example.com/firm/interview"');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('https://evil.com');
    expect(String(transport.sent[0]!.options.text)).not.toContain('https://evil.com');
  });
});

describe('at most once', () => {
  it('a claim cut off by a restart is never sent again and raises one notice', async () => {
    // the server stopped after the claim was committed, before the relay answered
    const again = await run({ full_name: 'Jane', notes: 'x' });
    const m = await again.msg();
    await q(
      `UPDATE journey_messages SET status='sending', claimed_at=now(), updated_at=now() - interval '1 hour' WHERE id=$1`,
      [m.id],
    );
    const before = transport.sent.length;
    expect(await settleStaleSending(ctx())).toBe(1);
    expect(await settleStaleSending(ctx())).toBe(0);
    await journeyTick(ctx());
    expect(transport.sent.length).toBe(before);
    expect((await again.msg()).status).toBe('unknown');
  });

  it('sorts relay errors: only failures before the hand-over are retried', () => {
    expect(classifyMailError({ code: 'ECONNECTION' }, 1).kind).toBe('retry');
    expect(classifyMailError({ code: 'ECONNECTION' }, 4).kind).toBe('refused');
    expect(classifyMailError({ code: 'EENVELOPE', responseCode: 451 }, 1).kind).toBe('retry');
    expect(classifyMailError({ code: 'EENVELOPE', responseCode: 550 }, 1)).toEqual({
      kind: 'refused',
      smtpCode: 550,
    });
    expect(classifyMailError({ code: 'ESOCKET' }, 1).kind).toBe('unknown');
    expect(classifyMailError(new Error('x'), 1).kind).toBe('unknown');
  });
});

describe('limits', () => {
  const notices = async () =>
    (await q(`SELECT * FROM desk_items WHERE subkind='journey_message_limit'`)) as any[];

  it('per journey and hour: over it nothing is sent, the message waits, one notice per window', async () => {
    ctx().config.journeyMail.perJourneyHour = 0;
    const before = (await notices()).length;
    const r = await run({ full_name: 'Jane', notes: 'x' }, { mode: 'automatic' });
    for (let i = 0; i < 3; i++) {
      await q(
        `UPDATE journey_messages SET next_attempt_at=now() - interval '1 second' WHERE instance_id=$1`,
        [r.inst.id],
      );
      await journeyTick(ctx());
    }
    expect(transport.sent).toHaveLength(0);
    const m = await r.msg();
    expect(m.status).toBe('held');
    expect(m.hold_reason).toBe('journey_hour');
    const n = await notices();
    expect(n.length - before).toBe(1);
    expect(JSON.stringify(n)).not.toContain(ADDRESS);
  });

  it('per organization and day: held with one notice', async () => {
    ctx().config.journeyMail.perOrgDay = 0;
    const before = (await notices()).length;
    const r = await run({ full_name: 'Jane', notes: 'x' }, { mode: 'automatic' });
    await q(`UPDATE journey_messages SET next_attempt_at=now() - interval '1 second' WHERE instance_id=$1`, [
      r.inst.id,
    ]);
    await journeyTick(ctx());
    expect(transport.sent).toHaveLength(0);
    expect((await r.msg()).hold_reason).toBe('org_day');
    expect((await notices()).length - before).toBe(1);
  });

  it('per run: the step fails without sending, with one notice', async () => {
    ctx().config.journeyMail.perRun = 0;
    const before = (await notices()).length;
    const r = await run({ full_name: 'Jane', notes: 'x' }, { mode: 'automatic' });
    await journeyTick(ctx());
    expect(transport.sent).toHaveLength(0);
    const m = await r.msg();
    expect(m.status).toBe('failed');
    expect(m.fail_reason).toBe('run_limit');
    expect((await notices()).length - before).toBe(1);
  });
});

describe('privacy', () => {
  it('no log line holds the address or an answer', async () => {
    await run({ full_name: 'QUOKKA-LOG-7781', notes: 'x' }, { mode: 'automatic' });
    const logged = JSON.stringify(pf.logs);
    expect(logged).not.toContain(ADDRESS);
    expect(logged).not.toContain('QUOKKA-LOG-7781');
    const events = JSON.stringify(await q(`SELECT payload FROM events WHERE type LIKE 'JourneyMessage%'`));
    expect(events).not.toContain(ADDRESS);
    expect(events).not.toContain('QUOKKA-LOG-7781');
  });
});

describe('go-live gates', () => {
  const codes = async (journeyId: string) =>
    ((await ok<any>(pf.api('GET', `/api/journeys/${journeyId}`))).validation.errors as any[]).map(
      (e) => e.code,
    );

  it('needs outbound mail and a confirmed reply address, and the designer says why', async () => {
    const r = await run({ full_name: 'Jane', notes: 'x' });
    expect(await codes(r.journeyId)).not.toContain('no_reply_address');
    await q('UPDATE organizations SET reply_address_verified_at=NULL WHERE id=$1', [pf.orgId]);
    ctx().config.journeyMail.ready = false;
    try {
      const c = await codes(r.journeyId);
      expect(c).toContain('no_reply_address');
      expect(c).toContain('mail_not_configured');
    } finally {
      ctx().config.journeyMail.ready = true;
      await q('UPDATE organizations SET reply_address_verified_at=now() WHERE id=$1', [pf.orgId]);
    }
  });
});
