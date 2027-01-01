import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { JourneySendMessageStepSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { socialAlertMail, videoAlertMail, videoLockedMail } from '../src/mail/blog-mail.ts';
import { renderJourneyMessage } from '../src/mail/journey-message.ts';
import { createMailer, type MailMessage } from '../src/mail/mailer.ts';
import { securityNoticeMail } from '../src/mail/security-notices.ts';
import {
  accountLockedMail,
  memberResetNoticeMail,
  newSignInMail,
  passwordChangedMail,
  passwordResetMail,
  platformNoticeMail,
  secondFactorFailedMail,
} from '../src/mail/templates.ts';
import { runnerReinstallMail } from '../src/runner-gateway/signed-sweep.ts';
import { captureLog, captureTransport, rejectingTransport } from './helpers/mail-transport.ts';

/**
 * Every outgoing mail path names its kind and goes out From AOM_MAIL_FROM. The static guards keep it so: only the
 * mailer talks to nodemailer, and every send names a kind (listed below, one test each).
 */
const SERVER = join(import.meta.dirname, '..');
const FROM = 'Guildwise HQ <noreply@guildwise.test>';
const FROM_HEADER = 'Guildwise HQ <noreply@guildwise.test>';
const origin = 'https://hq.guildwise.test';
const to = 'ana@acme.test';
const when = new Date('2026-12-02T02:32:00Z');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'node_modules' ? [] : tsFiles(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

/** The text of a call's argument list, from just after its `(` to the matching `)`. */
function argsAt(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      if (depth === 0) return src.slice(open, i);
      depth--;
    }
  }
  return src.slice(open);
}

/** Every send call in the server source: `file:line` and the kind it names (null: none). */
function sendSites(): { at: string; kind: string | null }[] {
  const out: { at: string; kind: string | null }[] = [];
  for (const file of tsFiles(join(SERVER, 'src'))) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(
      /(mailer\s*\.send(?:WithReceipt)?|sendForReceipt|sendQuietly|sendSecurityMail|sendMemberMail)\(/g,
    )) {
      const start = m.index ?? 0;
      const lineStart = src.lastIndexOf('\n', start) + 1;
      // the helpers themselves (their definition, and the pass-through of the message they were given)
      if (/function\s*$/.test(src.slice(lineStart, start))) continue;
      const args = argsAt(src, start + m[0].length);
      if (/^\s*(msg|\{\s*\.\.\.msg,\s*orgId:\s*a\.orgId\s*\})\s*$/.test(args)) continue;
      const line = src.slice(0, start).split('\n').length;
      out.push({
        at: `${relative(SERVER, file)}:${line}`,
        kind: /\bkind:\s*'([^']+)'/.exec(args)?.[1] ?? null,
      });
    }
  }
  return out;
}

/** One entry per send site: its kind and the message as the site builds it (builder output, or the site's own fields). */
const PATHS: Record<string, () => MailMessage> = {
  'security.second-factor-failed': () =>
    secondFactorFailedMail({ to, name: 'Ana', when, ip: '10.0.0.1', origin }),
  'security.account-locked': () => accountLockedMail({ to, name: 'Ana', until: when, failures: 10, origin }),
  'security.new-sign-in': () =>
    newSignInMail({ to, name: 'Ana', when, ip: null, device: 'Firefox on Linux', origin }),
  'security.password-changed': () =>
    passwordChangedMail({ to, name: 'Ana', when, ip: null, how: 'cli', origin }),
  'security.notice-address-changed': () => notice(),
  'platform.transfer.approval-needed': () => notice(),
  'platform.transfer.requested-owner': () => notice(),
  'platform.transfer.requested-admin': () => notice(),
  'platform.transfer.decided': () => notice(),
  'platform.feature-notice': () => notice(),
  'security.2fa-recovery.owner-notice': () => notice(),
  'security.2fa-recovery.confirm': () => notice(),
  'security.2fa-recovery.scheduled': () => notice(),
  'security.2fa-recovery.removed': () => notice(),
  'security.2fa-reset.refused-member': () => notice(),
  'security.2fa-reset.refused-owner': () => notice(),
  'security.2fa-reset.scheduled': () => notice(),
  'security.new-workstation': () => site({ sensitive: true }),
  'platform.notify': () => platformNotice(),
  'platform.audit': () => platformNotice(),
  'account.password-reset-request': () =>
    passwordResetMail({ to, name: 'Ana', link: `${origin}/reset/t`, expiresAt: when, origin }),
  'account.password-reset': () =>
    passwordResetMail({ to, name: 'Ana', link: `${origin}/reset/t`, expiresAt: when, origin, byTeam: true }),
  'blog.digest': () => site({ headers: { 'List-Unsubscribe': `<${origin}/u>` } }),
  'blog.digest-test': () => site({ headers: { 'List-Unsubscribe': `<${origin}/u>` } }),
  'briefing.weekly': () => site({ orgId: 'org-1' }),
  'blog.social-alert': () => socialAlertMail({ to, network: 'linkedin', reason: 'token expired', origin }),
  'org.new-org-invitation': () => site({ simulation: true }),
  'org.member-reset-notice': () => ({
    ...memberResetNoticeMail({
      to,
      name: 'Ana',
      orgName: 'Acme',
      what: 'password',
      by: 'Bo',
      when,
      ip: null,
      origin,
    }),
    orgId: 'org-1',
  }),
  'org.member-password-reset': () => ({
    ...passwordResetMail({
      to,
      name: 'Ana',
      link: `${origin}/reset/t`,
      expiresAt: when,
      origin,
      byOrg: 'Acme',
    }),
    orgId: 'org-1',
  }),
  'org.invitation': () => site({ orgId: 'org-1' }),
  'workstation.notice': () => ({ to, subject: 'Your workstation needs you', text: 'text' }),
  'installer.virtualization-guide': () => ({ to, subject: 'Turn on virtualization', text: 'text' }),
  'schedule.report': () => site({ orgId: 'org-1' }),
  'forms.secure-link': () => site({ orgId: 'org-1' }),
  'forms.secure-link-resend': () => site({ orgId: 'org-1' }),
  'cloud.workstation-problem': () => site({ orgId: 'org-1' }),
  'video.locked': () => videoLockedMail({ to, title: 'Release 1.10.3', videoUrl: `${origin}/v/1`, origin }),
  'video.alert': () => videoAlertMail({ to, heading: 'Render failed', reason: 'no worker', origin }),
  'runner.reinstall': () => runnerReinstallMail({ to, displayName: 'Ana', workstations: ['ws-1'], origin }),
  'ceo.report': () => site({ orgId: 'org-1' }),
  'ceo.notify': () => site({ orgId: 'org-1' }),
  'mail.reply': () =>
    site({
      orgId: 'org-1',
      from: `"Acme" <noreply@guildwise.test>`,
      replyTo: 'inbox+tok@in.guildwise.test',
      messageId: '<m1@guildwise.test>',
      inReplyTo: '<m0@acme.test>',
      references: ['<m0@acme.test>'],
    }),
  'org.reply-address': () => site({ orgId: 'org-1', sensitive: true }),
  'journey.message': () =>
    renderJourneyMessage({
      step: JourneySendMessageStepSchema.parse({
        kind: 'send_message',
        id: 'thanks',
        label: 'Thanks',
        formId: '00000000-0000-4000-8000-000000000001',
        emailField: 'email_addr',
        fields: ['full_name'],
        subject: 'Thanks {answer.full_name}',
        body: 'We got your application.',
        mode: 'automatic',
      }),
      orgName: 'Acme',
      orgId: 'org-1',
      replyTo: 'hiring@acme.test',
      to,
      answers: { full_name: 'Ana' },
      fromAddress: 'noreply@guildwise.test',
      messageId: '<jm.1@guildwise.test>',
    }).mail,
};

/** Paths whose own From is a display name on AOM_MAIL_FROM's address: kept as they build it. */
const OWN_NAME: Record<string, string> = {
  'mail.reply': 'Acme <noreply@guildwise.test>',
  'journey.message': 'Acme <noreply@guildwise.test>',
};

function notice(): MailMessage {
  return securityNoticeMail({
    to,
    subject: 'Notice',
    heading: 'Heading',
    paragraphs: ['Hello Ana,', 'Something changed.'],
    origin,
  });
}
function platformNotice(): MailMessage {
  return platformNoticeMail({
    to,
    subject: 'New organization',
    heading: 'Heading',
    facts: [['Name', 'Acme']],
    link: `${origin}/platform`,
    linkLabel: 'Open',
    origin,
  });
}
function site(extra: Partial<MailMessage> = {}): MailMessage {
  return { to, subject: 'Subject', text: 'text', html: '<p>html</p>', ...extra };
}

describe('static guards', () => {
  it('only the mailer imports nodemailer', () => {
    const offenders = [...tsFiles(join(SERVER, 'src')), ...tsFiles(join(SERVER, 'scripts'))]
      .filter((f) => !f.endsWith(join('src', 'mail', 'mailer.ts')))
      .filter((f) => /from\s+['"]nodemailer['"]|require\(['"]nodemailer['"]\)/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SERVER, f));
    expect(offenders).toEqual([]);
  });

  it('every send names its kind, and every kind is one of the paths tested here', () => {
    const sites = sendSites();
    expect(sites.filter((s) => !s.kind).map((s) => s.at)).toEqual([]);
    expect(sites.length).toBeGreaterThanOrEqual(40);
    const kinds = sites.map((s) => s.kind as string);
    expect(new Set(kinds).size).toBe(kinds.length);
    expect([...kinds].sort()).toEqual(Object.keys(PATHS).sort());
  });
});

describe('each mail path goes out From AOM_MAIL_FROM', () => {
  it.each(Object.keys(PATHS))('%s', async (kind) => {
    const message = { ...PATHS[kind]?.(), kind } as MailMessage;
    // with no from, an empty from and a foreign from: always the configured From
    for (const from of [message.from, '', 'Someone Else <someone@else.test>']) {
      const transport = captureTransport();
      const log = captureLog();
      await createMailer('smtp://127.0.0.1:1025', FROM, { transport, log }).send({ ...message, from });
      const header = transport.fromHeader();
      if (OWN_NAME[kind] && from === message.from) expect(header).toBe(OWN_NAME[kind]);
      else expect(header).toBe(FROM_HEADER);
      if (message.replyTo) expect(transport.replyToHeader()).toBe(message.replyTo);
    }
    // a rejection names this path
    const log = captureLog();
    const rejecting = rejectingTransport();
    await expect(
      createMailer('smtp://127.0.0.1:1025', FROM, { transport: rejecting, log }).send(message),
    ).rejects.toThrow();
    expect(rejecting.calls).toBe(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ mailKind: kind, smtpCode: 550 });
  });
});
