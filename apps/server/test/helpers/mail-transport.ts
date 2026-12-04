import nodemailer from 'nodemailer';
import { vi } from 'vitest';
import type { MailLog, MailTransport } from '../../src/mail/mailer.ts';

/** The header lines of a built message (unfolded), by lower-cased name. */
function headerOf(raw: string, name: string): string | undefined {
  const head = raw.split('\n\n')[0]?.replace(/\n[ \t]+/g, ' ') ?? '';
  const line = head.split('\n').find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(name.length + 1).trim();
}

/**
 * A real nodemailer transport that builds the MIME message without sending it, and keeps it: tests assert on what the
 * relay would receive, not on the options object.
 */
export function captureTransport() {
  const inner = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  const sent: { options: Record<string, unknown>; raw: string; envelopeFrom: string | false | undefined }[] =
    [];
  const transport: MailTransport & {
    sent: typeof sent;
    fromHeader(i?: number): string | undefined;
    replyToHeader(i?: number): string | undefined;
  } = {
    sent,
    async sendMail(options) {
      const info = (await inner.sendMail(options as never)) as unknown as {
        message: Buffer;
        envelope: { from: string | false };
      };
      sent.push({ options, raw: info.message.toString('utf8'), envelopeFrom: info.envelope.from });
      return info;
    },
    close() {
      inner.close();
    },
    fromHeader: (i = sent.length - 1) => (sent[i] ? headerOf(sent[i].raw, 'From') : undefined),
    replyToHeader: (i = sent.length - 1) => (sent[i] ? headerOf(sent[i].raw, 'Reply-To') : undefined),
  };
  return transport;
}

/** A transport whose relay rejects every message (nodemailer's error shape), counting the attempts. */
export function rejectingTransport(
  responseCode = 550,
  response = "550 5.7.1 MIME message is missing 'From' header",
) {
  const t = {
    calls: 0,
    async sendMail(): Promise<unknown> {
      t.calls++;
      throw Object.assign(new Error(`Message failed: ${response}`), {
        code: 'EMESSAGE',
        responseCode,
        response,
      });
    },
    close() {},
  };
  return t;
}

export function captureLog() {
  return { error: vi.fn<MailLog['error']>(), warn: vi.fn<MailLog['warn']>() };
}
