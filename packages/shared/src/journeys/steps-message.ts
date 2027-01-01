import { z } from 'zod';
import { Position, StepIdSchema } from './step-base.ts';
import { JourneyApproverSchema } from './steps-wait.ts';

// A "Send a message" step: one e-mail to the person who filled in the form that started the run. The recipient is
// never part of the step: it is the answer of one e-mail field of that form, kept encrypted on the run.

/** The forms FieldId. */
const FieldIdSchema = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);

export const SEND_MESSAGE_LIMITS = {
  subject: 200,
  body: 5000,
  fields: 10,
  linkLabel: 80,
  link: 2000,
  /** An answer used in a placeholder is cut to this many characters. */
  value: 200,
} as const;

/** `{answer.<fieldId>}` and `{org.name}` only. */
export const MESSAGE_TOKEN = /\{([a-z]+(?:\.[a-z][a-z0-9_]{0,39})?)\}/g;
const ANY_BRACE_TOKEN = /\{([^{}\s]{0,60})\}/g;

/** The tokens used in a text, in order, without the braces (`answer.name`, `org.name`, or anything else found). */
export function messageTokens(text: string): string[] {
  return [...text.matchAll(ANY_BRACE_TOKEN)].map((m) => m[1] ?? '');
}

const URL_IN_TEXT = /\bhttps?:\/\/|\bwww\./i;
/** Does a text carry a web address? Subject, body and link label may not: the link field is the only link. */
export const hasUrl = (text: string): boolean => URL_IN_TEXT.test(text);

const CONTROL_CLASS = '[\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F]';
const CONTROL = new RegExp(CONTROL_CLASS, 'u');
const CONTROL_ALL = new RegExp(CONTROL_CLASS, 'gu');

/**
 * Why a link is refused, or null when it is one absolute https address without user, password, IP literal,
 * localhost, braces or whitespace.
 */
export function httpsLinkProblem(url: string): string | null {
  if (!url) return 'The link is empty.';
  if (url.length > SEND_MESSAGE_LIMITS.link) return 'The link is too long (at most 2,000 characters).';
  if (/[{}]/.test(url)) return 'The link cannot hold a placeholder: it is the same for everyone.';
  if (/\s/.test(url) || CONTROL.test(url)) return 'The link cannot hold spaces or line breaks.';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'The link must be a full web address that starts with https://.';
  }
  if (u.protocol !== 'https:') return 'The link must start with https://.';
  if (!/^https:\/\//i.test(url)) return 'The link must start with https://.';
  if (u.username || u.password) return 'The link cannot hold a user name or password.';
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost'))
    return 'The link must point to a public web address, not this computer.';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('['))
    return 'The link must use a host name, not an IP address.';
  if (!host.includes('.')) return 'The link must use a full host name, such as example.com.';
  if ((url.match(/https?:\/\//gi) ?? []).length > 1) return 'The link can hold only one web address.';
  return null;
}

/** One bare ASCII address: one `@`, no quotes, commas, semicolons, brackets, spaces or line breaks; a dotted domain. */
export function isPlainMailbox(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (s.length < 3 || s.length > 254) return false;
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(s)) return false;
  const [local, domain] = s.split('@') as [string, string];
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return domain
    .split('.')
    .every((l) => l.length > 0 && l.length <= 63 && !l.startsWith('-') && !l.endsWith('-'));
}

/** `jane.doe@example.com` → `j***@e***.com`. Anything else → `***`. */
export function maskAddress(address: string): string {
  const s = address.trim();
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  const local = s.slice(0, at);
  const labels = s.slice(at + 1).split('.');
  const last = labels.length > 1 ? labels[labels.length - 1] : '';
  const first = labels[0] ?? '';
  return `${local[0]}***@${first[0] ?? ''}***${last ? `.${last}` : ''}`;
}

/** Text for a mail header: control and direction characters become a space, whitespace collapses, cut to `max`. */
export function cleanHeaderText(text: string, max: number = SEND_MESSAGE_LIMITS.subject): string {
  const s = text.normalize('NFC').replace(CONTROL_ALL, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A value from a form answer for a placeholder: one clean line, at most 200 characters. */
export function cleanAnswerValue(value: string): string {
  return defuseLinks(cleanHeaderText(value, SEND_MESSAGE_LIMITS.value));
}

const WORD_JOINER = '\u2060';
/** Breaks address-, host- and URL-shaped text so mail programs do not turn it into a link. */
export function defuseLinks(text: string): string {
  return text.replace(/[^\s]*[.:/@][^\s]*/g, (w) =>
    /[A-Za-z0-9][.:/@]+[A-Za-z0-9/]/.test(w) || /^[a-z][a-z0-9+.-]*:[^\s]/i.test(w)
      ? w.replace(/([.:/@])/g, `$1${WORD_JOINER}`)
      : w,
  );
}

/** Fills `{answer.x}` and `{org.name}`; `values` holds the already cleaned answers. Unknown tokens stay as written. */
export function fillMessageText(
  text: string,
  values: { answers: Record<string, string>; orgName: string },
): string {
  return text.replace(MESSAGE_TOKEN, (whole, token: string) => {
    if (token === 'org.name') return values.orgName;
    if (token.startsWith('answer.')) {
      const v = values.answers[token.slice('answer.'.length)];
      return v ?? '';
    }
    return whole;
  });
}

export const MessageLinkSchema = z.strictObject({
  url: z.string().superRefine((url, c) => {
    const p = httpsLinkProblem(url);
    if (p) c.addIssue({ code: 'custom', message: p });
  }),
  label: z
    .string()
    .trim()
    .max(SEND_MESSAGE_LIMITS.linkLabel)
    .default('')
    .refine((l) => !/[{}]/.test(l) && !hasUrl(l) && !CONTROL.test(l), {
      message: 'The link text cannot hold a placeholder, a web address or a line break.',
    }),
});
export type MessageLink = z.infer<typeof MessageLinkSchema>;

export const SEND_MESSAGE_MODES = ['review', 'automatic'] as const;

/** Strict: a `to`, `recipient` or `email` key is refused, so no step can name a recipient. */
export const JourneySendMessageStepSchema = z
  .strictObject({
    kind: z.literal('send_message'),
    id: StepIdSchema,
    label: z.string().min(1).max(120),
    position: Position.optional(),
    /** The form whose submission starts the run. null in a template until the owner picks one. */
    formId: z.uuid().nullable().default(null),
    /** Its e-mail field: the only source of the recipient. */
    emailField: FieldIdSchema.nullable().default(null),
    /** Answers the owner picked for placeholders. */
    fields: z.array(FieldIdSchema).max(SEND_MESSAGE_LIMITS.fields).default([]),
    subject: z.string().max(SEND_MESSAGE_LIMITS.subject).default(''),
    body: z.string().max(SEND_MESSAGE_LIMITS.body).default(''),
    link: MessageLinkSchema.nullable().default(null),
    /** review: a person reads the finished text and sends it (default); automatic: it goes by itself. */
    mode: z.enum(SEND_MESSAGE_MODES).default('review'),
    /** Who reads it in review mode; default the project owner. */
    reviewer: JourneyApproverSchema.optional(),
  })
  .superRefine((s, c) => {
    for (const p of messageTextProblems(s))
      c.addIssue({ code: 'custom', message: p.message, path: [p.path] });
  });
export type JourneySendMessageStep = z.infer<typeof JourneySendMessageStepSchema>;

/** The hard rules of the subject and body, refused on save. */
export function messageTextProblems(s: {
  subject: string;
  body: string;
  fields: readonly string[];
}): Array<{ path: 'subject' | 'body'; message: string }> {
  const out: Array<{ path: 'subject' | 'body'; message: string }> = [];
  const picked = new Set(s.fields);
  for (const path of ['subject', 'body'] as const) {
    const text = s[path];
    const name = path === 'subject' ? 'The subject' : 'The text';
    if (hasUrl(text))
      out.push({ path, message: `${name} cannot hold a web address: put the one link in the link field.` });
    for (const t of messageTokens(text)) {
      if (t === 'org.name') continue;
      const m = /^answer\.([a-z][a-z0-9_]{1,39})$/.exec(t);
      if (!m) out.push({ path, message: `${name}: {${t}} is not a known value.` });
      else if (!picked.has(m[1] as string))
        out.push({ path, message: `${name}: {${t}} is not one of the answers picked for this step.` });
    }
  }
  if (CONTROL.test(s.subject)) out.push({ path: 'subject', message: 'The subject must be one line.' });
  return out;
}
