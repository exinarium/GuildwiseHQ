import nodemailer from 'nodemailer';
import { type Sender, sameAddress, senderOf } from './sender.ts';
import { smtpTransportUrl } from './smtp-url.ts';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Where a reply from the recipient's mail program goes (support mail: the person who wrote in). */
  replyTo?: string;
  /**
   * A sender choice, never a free From. Honoured only when its address is the support sender's (`AOM_SUPPORT_FROM`,
   * support mails to customers) or `AOM_MAIL_FROM`'s own (the caller changes only the display name). Anything else
   * (no address, empty, another address) is ignored and the mail goes out From `AOM_MAIL_FROM`.
   */
  from?: string;
  /** Stable id of the path that sends this (`'security.password-changed'`, `'mail.reply'`). Used in logs only. */
  kind?: string;
  /** Extra headers (`List-Unsubscribe` on the digest). */
  headers?: Record<string, string>;
  /** `Message-ID` (with angle brackets). Absent: the mail library makes one. Set it when replies should thread. */
  messageId?: string;
  /** The message this one answers, and the earlier messages of the conversation (`mail/threading.ts`). */
  inReplyTo?: string;
  references?: string[];
  /**
   * The organization this mail is about. When it is a simulation organization the subject gets "[Simulation] ",
   * whoever the recipient is. Mails not tied to an organization leave it out and are never prefixed.
   */
  orgId?: string;
  /** Force the "[Simulation] " prefix when the sender knows the subject organization is a simulation but it has no id yet. */
  simulation?: boolean;
  /**
   * A security mail (password changed, new sign-in, lock, reset link): sent with SendGrid click and open tracking off
   * (`X-SMTPAPI`), so the link is never rewritten through a tracking host (R3).
   */
  sensitive?: boolean;
}

/** SendGrid's per-message filter header that turns click and open tracking off. Other SMTP relays ignore it. */
export const SENSITIVE_MAIL_HEADER = JSON.stringify({
  filters: {
    clicktrack: { settings: { enable: 0, enable_text: false } },
    opentrack: { settings: { enable: 0 } },
  },
});

/**
 * The message as handed to the transport: `sensitive` becomes the `X-SMTPAPI` header, passed `prepared` so the JSON is
 * not MIME-encoded (SendGrid reads it raw). `kind` is for logs only and is dropped.
 */
export function transportMessage(msg: MailMessage): Omit<MailMessage, 'sensitive' | 'headers' | 'kind'> & {
  headers?: Record<string, string | { prepared: true; value: string }>;
} {
  const { sensitive, kind: _kind, ...rest } = msg;
  if (!sensitive) return rest;
  return {
    ...rest,
    headers: { ...(rest.headers ?? {}), 'X-SMTPAPI': { prepared: true, value: SENSITIVE_MAIL_HEADER } },
  };
}

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
  close(): void;
}

/** The logger the mailer reports refusals and rejections to (pino/Fastify shape). */
export interface MailLog {
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** The part of a nodemailer transport the mailer uses (a test can pass a capturing or rejecting one). */
export interface MailTransport {
  sendMail(options: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export interface MailerOptions {
  /** `AOM_SUPPORT_FROM`: the one named sender a message may choose with `from`. */
  supportFrom?: string | undefined;
  /** Where refusals and rejections are logged (the server: `app.log`). Default: the console. */
  log?: MailLog;
  /** A nodemailer-compatible transport in place of the one built from the SMTP URL (tests). */
  transport?: MailTransport;
}

/** Thrown when the mailer refuses to hand a message to SMTP (no usable `AOM_MAIL_FROM`). */
export class MailNotSentError extends Error {
  readonly code = 'EMAILFROM';
  readonly mailLogged = true;
  constructor(message: string) {
    super(message);
    this.name = 'MailNotSentError';
  }
}

/** Set on an error the mailer has already logged (with the mail kind), so callers can skip their own line. */
export function mailErrorLogged(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { mailLogged?: unknown }).mailLogged === true;
}

export { smtpTransportUrl };

const consoleLog: MailLog = {
  error: (obj, msg) => console.error(msg, JSON.stringify(obj)),
  warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
};

const clip = (s: unknown, n: number): string | undefined =>
  typeof s === 'string' ? (s.length > n ? `${s.slice(0, n)}…` : s) : undefined;

const recipientCount = (to: string | undefined): number =>
  (to ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean).length;

/**
 * The From header of a message: always the configured address. `msg.from` may pick the support sender or a display
 * name on `AOM_MAIL_FROM`'s address; anything else is ignored (logged once with the kind).
 */
function resolveFrom(
  base: Sender,
  support: Sender | null,
  msg: MailMessage,
  kind: string,
  log: MailLog,
): Sender {
  const asked = senderOf(msg.from);
  if (asked && support && sameAddress(asked, support))
    return { name: asked.name || support.name, address: support.address };
  if (asked && sameAddress(asked, base)) return { name: asked.name || base.name, address: base.address };
  if (msg.from?.trim()) log.warn({ mailKind: kind }, 'mail from override ignored: not a configured sender');
  return base;
}

/** `smtp://...:465` is sent as `smtps://` (card 20, `smtp-url.ts`); `configWarnings` says so at boot. */
export function createMailer(smtpUrl: string, from: string | undefined, opts: MailerOptions = {}): Mailer {
  const transport: MailTransport =
    opts.transport ?? nodemailer.createTransport(smtpTransportUrl(smtpUrl).url);
  const log = opts.log ?? consoleLog;
  const base = senderOf(from);
  const support = senderOf(opts.supportFrom);
  return {
    async send(msg) {
      const kind = msg.kind?.trim() || 'unspecified';
      const recipients = recipientCount(msg.to);
      // An API key's operator user has no mailbox: nothing is ever sent to its synthetic address.
      if (
        recipients > 0 &&
        (msg.to ?? '').split(',').every((a) => a.trim().toLowerCase().endsWith('@operators.invalid'))
      )
        return;
      if (!base) {
        log.error({ mailKind: kind, recipients }, 'mail not sent: AOM_MAIL_FROM is empty or has no address');
        throw new MailNotSentError('mail not sent: AOM_MAIL_FROM is empty or has no address');
      }
      const header = resolveFrom(base, support, msg, kind, log);
      const { from: _from, ...rest } = transportMessage(msg);
      try {
        // `from` last: nothing in the message can overwrite it
        await transport.sendMail({ ...rest, from: header.name ? header : header.address });
      } catch (err) {
        const e = (err ?? {}) as { responseCode?: unknown; response?: unknown; code?: unknown };
        const smtpCode = typeof e.responseCode === 'number' ? e.responseCode : undefined;
        // never the error message (a connection error can name the host), the body, the subject or the addresses
        log.error(
          {
            mailKind: kind,
            recipients,
            smtpCode,
            smtpReply: clip(e.response, 300),
            code: typeof e.code === 'string' ? e.code : undefined,
          },
          smtpCode !== undefined ? 'mail rejected by the SMTP relay' : 'mail not sent',
        );
        if (typeof err === 'object' && err !== null) {
          try {
            (err as { mailLogged?: boolean }).mailLogged = true;
          } catch {
            /* frozen error: callers just log it again */
          }
        }
        throw err;
      }
    },
    close() {
      transport.close();
    },
  };
}
