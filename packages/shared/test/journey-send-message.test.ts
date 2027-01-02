import { describe, expect, it } from 'vitest';
import { DomainEventSchema } from '../src/events/index.ts';
import {
  cleanAnswerValue,
  cleanHeaderText,
  defuseLinks,
  fillMessageText,
  httpsLinkProblem,
  isPlainMailbox,
  JourneyDefinitionSchema,
  JourneySendMessageStepSchema,
  maskAddress,
  messageTokens,
  serverStepCycle,
  validateJourney,
} from '../src/journeys/index.ts';

const FORM = '0190c1a2-0000-7000-8000-000000000001';
const base = (steps: unknown[], handoffs: unknown[] = [], first = 'a') =>
  JourneyDefinitionSchema.parse({ name: 'J', recordType: 'client', firstStepId: first, steps, handoffs });
const send = (extra: Record<string, unknown> = {}) => ({
  kind: 'send_message',
  id: 'm',
  label: 'Thank you',
  formId: FORM,
  emailField: 'email',
  fields: ['name'],
  subject: 'Thanks {answer.name}',
  body: 'Dear {answer.name}, thanks from {org.name}.',
  link: { url: 'https://cal.com/firm/intro', label: 'Book a call' },
  ...extra,
});
const stepOk = (extra: Record<string, unknown> = {}) => JourneySendMessageStepSchema.safeParse(send(extra));
const issues = (extra: Record<string, unknown>): string[] => {
  const r = stepOk(extra);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe('the Send a message step schema', () => {
  it('parses a full step and defaults the mode to review, the link to none and the fields to none', () => {
    const r = JourneySendMessageStepSchema.parse({ kind: 'send_message', id: 'm', label: 'M' });
    expect(r).toMatchObject({ mode: 'review', link: null, fields: [], formId: null, emailField: null });
    expect(stepOk().success).toBe(true);
    expect(stepOk({ mode: 'automatic' }).success).toBe(true);
  });

  it('has no recipient: a to, recipient, email or cc key is refused', () => {
    for (const k of ['to', 'recipient', 'email', 'cc', 'bcc'])
      expect(stepOk({ [k]: 'someone@example.com' }).success, k).toBe(false);
  });

  it('is part of a journey definition, and existing steps are unchanged (not strict)', () => {
    const d = base(
      [{ kind: 'workflow', id: 'a', label: 'A', workflowKey: 'w', extra: 1 }, send()],
      [{ id: 'h1', from: 'a', to: 'm' }],
    );
    expect(d.steps[1]?.kind).toBe('send_message');
    expect(() => base([{ ...send({ to: 'x@y.com' }), id: 'a' }])).toThrow();
  });

  it.each([
    ['http://cal.com/x', 'https://'],
    ['javascript:alert(1)', 'https://'],
    ['data:text/html,hi', 'https://'],
    ['ftp://x.com/a', 'https://'],
    ['https://user:pw@x.com/', 'user name'],
    ['https://10.0.0.1/a', 'IP'],
    ['https://[::1]/a', 'IP'],
    ['https://localhost/a', 'not this computer'],
    ['https://intranet/a', 'full host name'],
    ['https://x.com/{answer.name}', 'placeholder'],
    ['https://x.com/a https://y.com', 'spaces'],
    ['https://x.com/?u=https://evil.com', 'only one'],
  ])('refuses the link %s with a message naming the rule', (url, words) => {
    const msgs = issues({ link: { url, label: '' } });
    expect(msgs.join(' ')).toContain(words);
  });

  it('accepts a booking page link and refuses a label with a web address or placeholder', () => {
    expect(httpsLinkProblem('https://calendly.com/firm/30min?x=1')).toBeNull();
    expect(stepOk({ link: { url: 'https://x.com', label: 'see www.evil.com' } }).success).toBe(false);
    expect(stepOk({ link: { url: 'https://x.com', label: '{answer.name}' } }).success).toBe(false);
  });

  it('refuses a second link in the subject or text, unknown tokens and answers that were not picked', () => {
    expect(issues({ body: 'Go to https://evil.com' }).join(' ')).toContain('link field');
    expect(issues({ subject: 'see www.x.com' }).join(' ')).toContain('link field');
    expect(issues({ body: 'Hi {record.name}' }).join(' ')).toContain('not a known value');
    expect(issues({ body: 'Hi {answer.phone}' }).join(' ')).toContain('not one of the answers picked');
  });

  it('refuses control characters in the subject', () => {
    expect(issues({ subject: 'Hi\r\nBcc: x@y.com' }).join(' ')).toContain('one line');
    expect(issues({ subject: 'Hi there' }).join(' ')).toContain('one line');
  });
});

describe('helpers', () => {
  it('masks an address', () => {
    expect(maskAddress('jane.doe@example.com')).toBe('j***@e***.com');
    expect(maskAddress('a@mail.example.co.uk')).toBe('a***@m***.uk');
    expect(maskAddress('nonsense')).toBe('***');
  });

  it('accepts only one plain mailbox', () => {
    expect(isPlainMailbox('jane@example.com')).toBe(true);
    expect(isPlainMailbox(' jane@example.com ')).toBe(true);
    for (const bad of [
      '"j"@example.com',
      'a@b.com, c@d.com',
      'a@b.com;c@d.com',
      'Jane <jane@example.com>',
      'jane@example.com\r\nBcc: x@y.com',
      'a@@b.com',
      'a@b@c.com',
      'jané@example.com',
      'jane@localhost',
      `${'a'.repeat(250)}@b.com`,
      'a b@c.com',
      42,
    ])
      expect(isPlainMailbox(bad), String(bad)).toBe(false);
  });

  it('cleans header text: line breaks and direction characters become spaces, at most 200 characters', () => {
    expect(cleanHeaderText('Hi\r\nBcc: evil@x.com')).toBe('Hi Bcc: evil@x.com');
    expect(cleanHeaderText('a b‮c')).toBe('a b c');
    expect(cleanHeaderText('x'.repeat(300))).toHaveLength(200);
  });

  it('defuses link-shaped text so mail programs do not link it', () => {
    const d = defuseLinks('visit https://evil.com or evil.com or a@b.com, thanks.');
    expect(d).not.toContain('https://evil.com');
    expect(d).not.toContain('a@b.com');
    expect(d.replaceAll('⁠', '')).toBe('visit https://evil.com or evil.com or a@b.com, thanks.');
    expect(defuseLinks('javascript:alert(1)')).not.toContain('javascript:alert');
    expect(cleanAnswerValue('Jane\nSubject: x')).toBe('Jane Subject: x');
  });

  it('lists and fills tokens', () => {
    expect(messageTokens('{answer.name} at {org.name} {x}')).toEqual(['answer.name', 'org.name', 'x']);
    expect(
      fillMessageText('Hi {answer.name} from {org.name}', { answers: { name: 'Jane' }, orgName: 'Firm' }),
    ).toBe('Hi Jane from Firm');
  });
});

describe('validateJourney for a send step', () => {
  const def = (extra: Record<string, unknown> = {}, handoffs: unknown[] = []) =>
    base(
      [
        {
          kind: 'wait',
          id: 'a',
          label: 'A',
          waitFor: { kind: 'duration' },
          duration: { amount: 1, unit: 'days' },
        },
        send(extra),
      ],
      [{ id: 'h1', from: 'a', to: 'm' }, ...handoffs],
    );
  const codes = (d: ReturnType<typeof def>, opts = {}) => {
    const v = validateJourney(d, opts);
    return { errors: v.errors.map((e) => e.code), warnings: v.warnings.map((w) => w.code) };
  };

  it('needs a form, an e-mail field, a subject and a text', () => {
    const c = codes(def({ formId: null, emailField: null, subject: '', body: '' }));
    expect(c.errors).toEqual(expect.arrayContaining(['no_form', 'no_email_field', 'no_subject', 'no_body']));
    expect(c.warnings).toContain('no_failed_handoff');
  });

  it('checks the fields against the form', () => {
    const formFields = {
      [FORM]: [
        { id: 'email', type: 'short_text' },
        { id: 'name', type: 'file' },
      ],
    };
    expect(codes(def(), { formFields }).errors).toEqual(
      expect.arrayContaining(['email_field_invalid', 'field_invalid']),
    );
    const good = {
      [FORM]: [
        { id: 'email', type: 'email' },
        { id: 'name', type: 'short_text' },
      ],
    };
    expect(codes(def(), { formFields: good }).errors).toEqual([]);
  });

  it('blocks go-live when mail is not set up or the reply address is not confirmed; not checked when omitted', () => {
    expect(codes(def()).errors).toEqual([]);
    expect(codes(def(), { outboundMail: { ready: false, replyAddress: true } }).errors).toEqual([
      'mail_not_configured',
    ]);
    expect(codes(def(), { outboundMail: { ready: true, replyAddress: false } }).errors).toEqual([
      'no_reply_address',
    ]);
    expect(codes(def(), { outboundMail: { ready: true, replyAddress: true } }).errors).toEqual([]);
  });

  it('knows the handoffs a send step can end with', () => {
    const d = def({}, [
      { id: 'h2', from: 'm', to: 'end', on: 'failed' },
      { id: 'h3', from: 'm', to: 'end', on: 'rejected' },
    ]);
    const c = codes(d);
    expect(c.errors).toEqual(expect.arrayContaining(['handoff_on_invalid', 'no_done_handoff']));
  });

  it('a loop of server steps through a send step and no pause is a cycle', () => {
    const d = base(
      [{ kind: 'webhook_call', id: 'a', label: 'A', url: 'https://x.com', body: '' }, send()],
      [
        { id: 'h1', from: 'a', to: 'm' },
        { id: 'h2', from: 'm', to: 'a' },
      ],
    );
    expect(serverStepCycle(d)).not.toBeNull();
  });
});

describe('events', () => {
  it('the message events carry ids, codes and the masked address only', () => {
    const e = DomainEventSchema.parse({
      type: 'JourneyMessageSent',
      payload: {
        messageId: FORM,
        instanceId: FORM,
        visit: 1,
        stepId: 'm',
        mode: 'review',
        result: 'accepted',
        smtpCode: 250,
        maskedTo: 'j***@e***.com',
      },
    });
    expect(e.type).toBe('JourneyMessageSent');
    expect(
      DomainEventSchema.safeParse({
        type: 'JourneyStepEntered',
        payload: { instanceId: FORM, visit: 1, stepId: 'm', kind: 'send_message' },
      }).success,
    ).toBe(true);
  });
});
