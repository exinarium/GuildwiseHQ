import { describe, expect, it } from 'vitest';
import { configWarnings, loadConfig } from '../src/config.ts';
import { createMailer, parseSmtpReply, redactAddresses } from '../src/mail/mailer.ts';
import { captureLog, rejectingTransport } from './helpers/mail-transport.ts';

const URL = 'smtp://127.0.0.1:1025';
const FROM = 'Firm <noreply@firm.test>';

describe('mail receipts', () => {
  it('reads the code and the enhanced status of a relay reply, never the text', () => {
    expect(parseSmtpReply('250 2.0.0 Ok: queued as ABC')).toEqual({ smtpCode: 250, smtpStatus: '2.0.0' });
    expect(parseSmtpReply('550 5.1.1 <jane@x.com>: Recipient address rejected')).toEqual({
      smtpCode: 550,
      smtpStatus: '5.1.1',
    });
    expect(parseSmtpReply(undefined)).toEqual({ smtpCode: null, smtpStatus: null });
  });

  it('sendWithReceipt returns the accepted answer of the relay', async () => {
    const transport = {
      async sendMail() {
        return { response: '250 2.0.0 Ok', rejected: [] };
      },
      close() {},
    };
    const m = createMailer(URL, FROM, { transport, log: captureLog() });
    await expect(m.sendWithReceipt?.({ to: 'a@b.test', subject: 's', text: 't' })).resolves.toEqual({
      accepted: true,
      smtpCode: 250,
      smtpStatus: '2.0.0',
    });
    const refusing = { ...transport, sendMail: async () => ({ response: '250 ok', rejected: ['a@b.test'] }) };
    const r = await createMailer(URL, FROM, { transport: refusing, log: captureLog() }).sendWithReceipt?.({
      to: 'a@b.test',
      subject: 's',
      text: 't',
    });
    expect(r?.accepted).toBe(false);
  });

  it('the relay reply in the error log never holds an address', async () => {
    expect(redactAddresses('550 5.1.1 <jane.doe@example.com>: rejected')).toBe(
      '550 5.1.1 [address]: rejected',
    );
    const log = captureLog();
    const m = createMailer(URL, FROM, {
      transport: rejectingTransport(550, '550 5.1.1 <jane.doe@example.com>: Recipient address rejected'),
      log,
    });
    await expect(m.send({ to: 'jane.doe@example.com', subject: 's', text: 't' })).rejects.toThrow();
    const logged = JSON.stringify(log.error.mock.calls);
    expect(logged).not.toContain('jane.doe@example.com');
    expect(logged).toContain('[address]');
  });
});

describe('outbound journey mail settings', () => {
  it('is ready only when AOM_SMTP_URL is set and AOM_MAIL_FROM has an address, and the switch is on', () => {
    expect(loadConfig({ AOM_MAIL_FROM: FROM }).journeyMail.ready).toBe(false);
    const ready = loadConfig({ AOM_SMTP_URL: 'smtp://relay.test:587', AOM_MAIL_FROM: FROM });
    expect(ready.journeyMail).toMatchObject({
      ready: true,
      perRun: 5,
      perJourneyHour: 20,
      perOrgDay: 100,
      serverPerHour: 0,
    });
    expect(
      loadConfig({ AOM_SMTP_URL: 'smtp://relay.test:587', AOM_MAIL_FROM: FROM, AOM_JOURNEY_MAIL: 'false' })
        .journeyMail.ready,
    ).toBe(false);
    expect(configWarnings(loadConfig({ AOM_MAIL_FROM: FROM })).join(' ')).toContain('Send a message steps');
    expect(configWarnings(ready).join(' ')).not.toContain('Send a message steps');
  });
});
