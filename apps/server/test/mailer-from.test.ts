import { describe, expect, it } from 'vitest';
import { configWarnings, loadConfig } from '../src/config.ts';
import { createMailer, MailNotSentError, mailErrorLogged } from '../src/mail/mailer.ts';
import { senderOf } from '../src/mail/sender.ts';
import { captureLog, captureTransport, rejectingTransport } from './helpers/mail-transport.ts';

/**
 * Mail went out without a From header (relay: 550 "MIME message is missing 'From' header"): nodemailer leaves the header
 * out when `from` is missing, empty or has no address. The mailer now always sends From the configured AOM_MAIL_FROM,
 * refuses to send without one, and logs each refusal or rejection once with the mail kind.
 */
const URL = 'smtp://127.0.0.1:1025';
const FROM = 'Guildwise HQ <noreply@guildwise.test>';
const FROM_HEADER = 'Guildwise HQ <noreply@guildwise.test>';
const msg = { to: 'ana@acme.test', subject: 'Secret subject', text: 'secret body', kind: 'test.kind' };

function mailer(...args: [from?: string | undefined, supportFrom?: string]) {
  const from = args.length ? args[0] : FROM;
  const transport = captureTransport();
  const log = captureLog();
  return { transport, log, mailer: createMailer(URL, from, { transport, log, supportFrom: args[1] }) };
}

describe('From is always AOM_MAIL_FROM', () => {
  it.each([
    ['no from', {}],
    ['an explicit undefined from', { from: undefined }],
    ['an empty from', { from: '' }],
    ['a blank from', { from: '   ' }],
    ['a from without an address', { from: 'Guildwise HQ' }],
  ])('%s', async (_label, extra) => {
    const m = mailer();
    await m.mailer.send({ ...msg, ...extra });
    expect(m.transport.fromHeader()).toBe(FROM_HEADER);
    expect(m.transport.sent[0]?.envelopeFrom).toBe('noreply@guildwise.test');
    expect(m.log.error).not.toHaveBeenCalled();
  });

  it('ignores a different address, with one warn line naming the kind', async () => {
    const m = mailer();
    await m.mailer.send({ ...msg, from: 'Evil <evil@other.test>' });
    expect(m.transport.fromHeader()).toBe(FROM_HEADER);
    expect(m.log.warn).toHaveBeenCalledTimes(1);
    expect(m.log.warn.mock.calls[0]?.[0]).toEqual({ mailKind: 'test.kind' });
  });

  it('keeps an address-only AOM_MAIL_FROM as it is', async () => {
    const m = mailer('noreply@guildwise.test');
    await m.mailer.send(msg);
    expect(m.transport.fromHeader()).toBe('noreply@guildwise.test');
  });

  it('accepts a whole value kept in literal quotes', async () => {
    const m = mailer('"Guildwise HQ <noreply@guildwise.test>"');
    await m.mailer.send(msg);
    expect(m.transport.fromHeader()).toBe(FROM_HEADER);
  });

  it('drops the kind before the transport and keeps the other headers', async () => {
    const m = mailer();
    await m.mailer.send({ ...msg, sensitive: true, headers: { 'List-Unsubscribe': '<https://x.test/u>' } });
    const opts = m.transport.sent[0]?.options ?? {};
    expect(opts).not.toHaveProperty('kind');
    expect(m.transport.sent[0]?.raw).toMatch(/^X-SMTPAPI: /m);
    expect(m.transport.sent[0]?.raw).toMatch(/^List-Unsubscribe: <https:\/\/x\.test\/u>/m);
  });
});

describe('the senders a message may choose', () => {
  it('the support sender (AOM_SUPPORT_FROM)', async () => {
    const support = 'Guildwise Support <support@guildwise.test>';
    const m = mailer(FROM, support);
    await m.mailer.send({ ...msg, from: support });
    expect(m.transport.fromHeader()).toBe('Guildwise Support <support@guildwise.test>');
    expect(m.log.warn).not.toHaveBeenCalled();
  });

  it('an address-less AOM_SUPPORT_FROM falls back to AOM_MAIL_FROM', async () => {
    const m = mailer(FROM, 'Guildwise Support');
    await m.mailer.send({ ...msg, from: 'Guildwise Support' });
    expect(m.transport.fromHeader()).toBe(FROM_HEADER);
  });

  it("a display name on AOM_MAIL_FROM's own address, escaped correctly", async () => {
    const m = mailer();
    await m.mailer.send({ ...msg, from: '"Acme\\" <noreply@guildwise.test>' });
    expect(m.transport.fromHeader()).toBe('"Acme\\\\" <noreply@guildwise.test>');
  });

  it('a mail reply: Reply-To as given, From on the configured address', async () => {
    const m = mailer();
    await m.mailer.send({
      ...msg,
      kind: 'mail.reply',
      from: '"Acme Ltd" <noreply@guildwise.test>',
      replyTo: 'inbox+tok@in.guildwise.test',
    });
    expect(m.transport.fromHeader()).toBe('Acme Ltd <noreply@guildwise.test>');
    expect(m.transport.replyToHeader()).toBe('inbox+tok@in.guildwise.test');
  });
});

describe('no usable AOM_MAIL_FROM: nothing is handed to SMTP', () => {
  it.each([
    ['empty', ''],
    ['unset', undefined],
    ['without an address', 'Guildwise HQ'],
  ])('%s', async (_label, from) => {
    const m = mailer(from);
    const err = await m.mailer.send(msg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailNotSentError);
    expect(mailErrorLogged(err)).toBe(true);
    expect(m.transport.sent).toHaveLength(0);
    expect(m.log.error).toHaveBeenCalledTimes(1);
    expect(m.log.error.mock.calls[0]?.[0]).toEqual({ mailKind: 'test.kind', recipients: 1 });
    const logged = JSON.stringify(m.log.error.mock.calls[0]);
    for (const secret of ['ana@acme.test', 'Secret subject', 'secret body', URL])
      expect(logged).not.toContain(secret);
  });

  it('a send without a kind is logged as unspecified', async () => {
    const m = mailer('');
    await expect(m.mailer.send({ to: 'a@x.test, b@x.test', subject: 's', text: 't' })).rejects.toThrow();
    expect(m.log.error.mock.calls[0]?.[0]).toEqual({ mailKind: 'unspecified', recipients: 2 });
  });
});

describe('a relay that rejects the message', () => {
  it('logs one line with the SMTP reply and the kind, and does not retry', async () => {
    const transport = rejectingTransport();
    const log = captureLog();
    const m = createMailer('smtp://user:hunter2@smtp.relay.test:587', FROM, { transport, log });
    const err = await m.send(msg).catch((e: unknown) => e);
    expect((err as { responseCode?: number }).responseCode).toBe(550);
    expect(mailErrorLogged(err)).toBe(true);
    expect(transport.calls).toBe(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toEqual({
      mailKind: 'test.kind',
      recipients: 1,
      smtpCode: 550,
      smtpReply: "550 5.7.1 MIME message is missing 'From' header",
      code: 'EMESSAGE',
    });
    expect(log.error.mock.calls[0]?.[1]).toBe('mail rejected by the SMTP relay');
    const logged = JSON.stringify(log.error.mock.calls[0]);
    for (const secret of ['ana@acme.test', 'Secret subject', 'secret body', 'hunter2'])
      expect(logged).not.toContain(secret);
  });

  it('a connection error is logged once without its message', async () => {
    const log = captureLog();
    const transport = {
      calls: 0,
      async sendMail(): Promise<unknown> {
        transport.calls++;
        throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:587'), { code: 'ESOCKET' });
      },
      close() {},
    };
    const m = createMailer(URL, FROM, { transport, log });
    await expect(m.send(msg)).rejects.toThrow('ECONNREFUSED');
    expect(transport.calls).toBe(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[1]).toBe('mail not sent');
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain('10.0.0.1');
  });
});

describe('senderOf', () => {
  it.each([
    ['Guildwise HQ <noreply@x.test>', { name: 'Guildwise HQ', address: 'noreply@x.test' }],
    ['"Guildwise HQ" <noreply@x.test>', { name: 'Guildwise HQ', address: 'noreply@x.test' }],
    ['"Guildwise HQ <noreply@x.test>"', { name: 'Guildwise HQ', address: 'noreply@x.test' }],
    ['"Acme\\" <noreply@x.test>', { name: 'Acme\\', address: 'noreply@x.test' }],
    ['"Say \\"hi\\"" <noreply@x.test>', { name: 'Say "hi"', address: 'noreply@x.test' }],
    ['noreply@x.test', { name: '', address: 'noreply@x.test' }],
    ['<NoReply@X.test>', { name: '', address: 'NoReply@X.test' }],
    ['Guildwise HQ', null],
    ['', null],
    ['   ', null],
    [undefined, null],
    ['Name <not an address>', null],
  ])('%s', (raw, want) => {
    expect(senderOf(raw)).toEqual(want);
  });
});

describe('boot warnings', () => {
  const base = { DATABASE_URL: 'postgres://x', AOM_SECRET_KEY: 'k'.repeat(40) };

  it('warns about an AOM_MAIL_FROM without an address, never about a good one', () => {
    expect(configWarnings(loadConfig({ ...base, AOM_MAIL_FROM: '' })).join(' ')).toMatch(
      /AOM_MAIL_FROM has no/,
    );
    expect(configWarnings(loadConfig({ ...base, AOM_MAIL_FROM: 'Guildwise HQ' })).join(' ')).toMatch(
      /AOM_MAIL_FROM has no/,
    );
    expect(configWarnings(loadConfig({ ...base, AOM_MAIL_FROM: FROM })).join(' ')).not.toMatch(
      /AOM_MAIL_FROM/,
    );
  });

  it('warns about an AOM_SUPPORT_FROM without an address', () => {
    expect(configWarnings(loadConfig({ ...base, AOM_SUPPORT_FROM: 'Support' })).join(' ')).toMatch(
      /AOM_SUPPORT_FROM has no/,
    );
    expect(
      configWarnings(loadConfig({ ...base, AOM_SUPPORT_FROM: 'Support <support@x.test>' })).join(' '),
    ).not.toMatch(/AOM_SUPPORT_FROM/);
  });
});
