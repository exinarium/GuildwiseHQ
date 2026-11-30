import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configWarnings, loadConfig } from '../src/config.ts';
import { createMailer, smtpTransportUrl } from '../src/mail/mailer.ts';

/**
 * Card 20: `AOM_SMTP_URL=smtp://...:465` connected but never sent ("Greeting never received"), because nodemailer's
 * `smtp:` scheme sets `secure: false`. It is now sent as `smtps://` (implicit TLS) with one boot warning that never holds
 * the URL; port 587 (STARTTLS) and every other port are unchanged.
 */
const SENDGRID = 'smtp://apikey:p%40ss%2Fw0rd@smtp.sendgrid.net:465';

afterEach(() => vi.restoreAllMocks());

describe('smtpTransportUrl', () => {
  it('sends smtp:// on 465 as smtps://, every byte after the scheme unchanged', () => {
    expect(smtpTransportUrl(SENDGRID)).toEqual({
      url: `smtps:${SENDGRID.slice('smtp:'.length)}`,
      upgraded: true,
    });
    expect(smtpTransportUrl('SMTP://u:p@h:465').url).toBe('smtps://u:p@h:465');
    // nodemailer ignores ?secure=true on smtp: (the scheme already set secure=false), so that URL is upgraded too
    expect(smtpTransportUrl('smtp://u:p@h:465?secure=true')).toEqual({
      url: 'smtps://u:p@h:465?secure=true',
      upgraded: true,
    });
  });

  it('leaves 587, smtps://, an explicit ?secure=false, the dev mail catcher and garbage alone', () => {
    for (const raw of [
      'smtp://apikey:secret@smtp.sendgrid.net:587',
      'smtps://apikey:secret@smtp.sendgrid.net:465',
      'smtp://u:p@h:465?secure=false',
      'smtp://u:p@h:465?secure=FALSE',
      'smtp://u:p@h:465?secure=False',
      'smtp://127.0.0.1:1025',
      'smtp://h',
      'not a url',
      '',
    ])
      expect(smtpTransportUrl(raw)).toEqual({ url: raw, upgraded: false });
  });

  it('gives nodemailer a secure (implicit TLS) transport for smtp:// on 465, and STARTTLS for 587', () => {
    expect(nodemailer.createTransport(SENDGRID).options.secure).toBe(false); // the bug: why the upgrade exists
    expect(nodemailer.createTransport(smtpTransportUrl(SENDGRID).url).options.secure).toBe(true);
    const spy = vi.spyOn(nodemailer, 'createTransport');
    createMailer(SENDGRID, 'Guildwise <no-reply@example.com>').close();
    createMailer('smtp://u:p@h:587', 'Guildwise <no-reply@example.com>').close();
    expect(
      spy.mock.results.map((r) => (r.value as { options: { secure?: boolean } }).options.secure),
    ).toEqual([true, false]);
  });
});

describe('configWarnings: AOM_SMTP_URL', () => {
  it('warns once for smtp:// on 465 without the URL or the password, and not for 587 or smtps://', () => {
    const warnings = configWarnings(loadConfig({ AOM_SMTP_URL: SENDGRID }));
    const smtp = warnings.filter((w) => w.includes('AOM_SMTP_URL'));
    expect(smtp).toHaveLength(1);
    expect(smtp[0]).toMatch(/smtps:\/\//);
    const all = warnings.join('\n');
    for (const secret of ['apikey', 'p%40ss', 'p@ss', 'w0rd', 'sendgrid']) expect(all).not.toContain(secret);
    for (const ok of [
      'smtp://apikey:secret@smtp.sendgrid.net:587',
      'smtps://apikey:secret@smtp.sendgrid.net:465',
    ])
      expect(configWarnings(loadConfig({ AOM_SMTP_URL: ok })).join('\n')).not.toMatch(/AOM_SMTP_URL/);
  });
});
