import { createHash } from 'node:crypto';
import {
  cleanAnswerValue,
  cleanHeaderText,
  fillMessageText,
  isPlainMailbox,
  type JourneySendMessageStep,
  SEND_MESSAGE_LIMITS,
} from '@aom/shared';
import { esc } from './layout.ts';
import type { MailMessage } from './mailer.ts';

/** What the renderer needs: the step, who sends, where replies go and the run's contact. */
export interface JourneyMessageInput {
  step: JourneySendMessageStep;
  orgName: string;
  orgId: string;
  replyTo: string;
  to: string;
  answers: Record<string, string>;
  /** The server's sender address (`AOM_MAIL_FROM`'s address): only the display name changes. */
  fromAddress: string;
  messageId: string;
}

export interface RenderedJourneyMessage {
  subject: string;
  text: string;
  html: string;
  fromName: string;
  link: { url: string; label: string } | null;
  /** sha256 over what the reviewer saw and the address: a send click carries it, a changed message is refused. */
  hash: string;
  mail: MailMessage;
}

export class JourneyMessageRenderError extends Error {
  constructor(readonly reason: 'no_address' | 'missing_answer') {
    super(reason);
    this.name = 'JourneyMessageRenderError';
  }
}

/** A display name for the From and the footer: one line, no quotes or angle brackets. */
const displayName = (s: string): string => cleanHeaderText(s.replace(/["<>\\,;]/g, ' '), 80) || 'Organization';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * The message a `send_message` step sends. Every answer is one clean line, links in it are defused and, in the HTML
 * part, escaped: the owner's link is the only anchor. The subject never holds a line break. Pure: no I/O.
 */
export function renderJourneyMessage(o: JourneyMessageInput): RenderedJourneyMessage {
  if (!isPlainMailbox(o.to)) throw new JourneyMessageRenderError('no_address');
  const answers: Record<string, string> = {};
  for (const f of o.step.fields) {
    const v = o.answers[f];
    if (v === undefined) throw new JourneyMessageRenderError('missing_answer');
    answers[f] = cleanAnswerValue(String(v));
  }
  const org = displayName(o.orgName);
  const values = { answers, orgName: org };
  const subject =
    cleanHeaderText(fillMessageText(o.step.subject, values), SEND_MESSAGE_LIMITS.subject) || org;
  const body = fillMessageText(o.step.body, values).replace(/\r\n?/g, '\n').trim();
  const link = o.step.link ? { url: o.step.link.url, label: o.step.link.label || 'Open the link' } : null;
  const footer = [`— ${org}`, `Replies to this e-mail go to ${org} (${o.replyTo}).`];
  const text = [body, ...(link ? [`${link.label}: ${link.url}`] : []), footer.join('\n')]
    .filter(Boolean)
    .join('\n\n');
  const paragraphs = body
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`);
  const button = link
    ? `<p><a href="${esc(link.url)}">${esc(link.label)}<br>${esc(link.url)}</a></p>`
    : '';
  const html = [
    '<!doctype html><html><body style="font-family:sans-serif;line-height:1.5;color:#222">',
    ...paragraphs,
    button,
    `<p>${footer.map(esc).join('<br>')}</p>`,
    '</body></html>',
  ].join('\n');
  const hash = sha([subject, text, html, sha(o.to.toLowerCase())].join('\u0000'));
  return {
    subject,
    text,
    html,
    fromName: org,
    link,
    hash,
    mail: {
      to: o.to.trim(),
      subject,
      text,
      html,
      from: `"${org}" <${o.fromAddress}>`,
      replyTo: o.replyTo,
      messageId: o.messageId,
      ...(o.step.mode === 'automatic' ? { headers: { 'Auto-Submitted': 'auto-generated' } } : {}),
      sensitive: true,
      kind: 'journey.message',
      orgId: o.orgId,
    },
  };
}
