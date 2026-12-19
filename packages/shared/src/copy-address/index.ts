import { z } from 'zod';
import type { RunEnvState } from '../runs/types.ts';

/**
 * Owner-only addresses for a running copy (the starter, or a card's test copy). One rule decides what the owner sees, so
 * the screens, the help and the tests share it. The words follow GW2-01-SPEC section 4 ("computer", "Guildwise app").
 */

/** Announced by a runner that can dial a copy's port back to the server (`copy.dial`). */
export const COPY_ADDRESS_CAPABILITY = 'copy-address:1';

export const COPY_ADDRESS_STATES = ['empty', 'waiting', 'running', 'failed'] as const;
export type CopyAddressState = (typeof COPY_ADDRESS_STATES)[number];

export const COPY_ADDRESS_FAILURES = [
  'copy_failed',
  'no_domain',
  'runner_too_old',
  'no_web_page',
  'computer_offline',
  'took_too_long',
] as const;
export const CopyAddressFailureSchema = z.enum(COPY_ADDRESS_FAILURES);
export type CopyAddressFailure = (typeof COPY_ADDRESS_FAILURES)[number];

/** A copy that is still starting after this long is shown as failed, so no screen waits forever. */
export const COPY_WAITING_CAP_MS = 20 * 60_000;

export const COPY_ADDRESS_KINDS = ['starter', 'card'] as const;

export const CopyAddressDtoSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  kind: z.enum(COPY_ADDRESS_KINDS),
  card: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  /** `https://<label>.<domain>`; empty when the feature is off. */
  url: z.string(),
  host: z.string(),
  computerName: z.string().nullable(),
  state: z.enum(COPY_ADDRESS_STATES),
  failure: z.object({ code: CopyAddressFailureSchema, detail: z.string().max(300).nullable() }).nullable(),
  canRetry: z.boolean(),
  updatedAt: z.iso.datetime(),
});
export type CopyAddressDto = z.infer<typeof CopyAddressDtoSchema>;

const WAITING_STATES: readonly RunEnvState[] = ['requested', 'preparing', 'queued', 'starting', 'stopping'];

export interface CopyAddressStateInput {
  featureOn: boolean;
  runnerCapable: boolean;
  computerOnline: boolean;
  env: { state: RunEnvState; createdAt: Date; lastError: string | null; hasWebPort: boolean } | null;
  now: Date;
}

/** The first line of an error, at most 300 characters; null when there is none. */
const firstLine = (s: string | null): string | null => {
  const l = (s ?? '').split('\n')[0]?.trim() ?? '';
  return l ? l.slice(0, 300) : null;
};

/** What the owner sees for one address, in this order of rules (docs/investigations/GWP-237 5.5). */
export function copyAddressState(i: CopyAddressStateInput): {
  state: CopyAddressState;
  failure: { code: CopyAddressFailure; detail: string | null } | null;
} {
  const fail = (code: CopyAddressFailure, detail: string | null = null) => ({
    state: 'failed' as const,
    failure: { code, detail },
  });
  const e = i.env;
  if (!e || e.state === 'stopped') return { state: 'empty', failure: null };
  if (e.state === 'failed') return fail('copy_failed', firstLine(e.lastError));
  if (!i.featureOn) return fail('no_domain');
  if (!i.runnerCapable) return fail('runner_too_old');
  if (!i.computerOnline) return fail('computer_offline');
  if (WAITING_STATES.includes(e.state)) {
    if (i.now.getTime() - e.createdAt.getTime() > COPY_WAITING_CAP_MS) return fail('took_too_long');
    return { state: 'waiting', failure: null };
  }
  if (!e.hasWebPort) return fail('no_web_page');
  return { state: 'running', failure: null };
}

const slug = (s: string, max: number): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');

export const COPY_LABEL_MAX = 63;
const TAG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
/** Four random base32 characters that keep labels unique across organizations. */
export function copyTag(random: () => number = Math.random): string {
  let t = '';
  for (let i = 0; i < 4; i++) t += TAG_ALPHABET[Math.floor(random() * TAG_ALPHABET.length)];
  return t;
}

/**
 * One DNS label: `<projectkey>-test-<computer>-<tag>` for the starter, `<card-ref>-<computer>-<tag>` for a card. Cut to 63
 * characters, keeping the tag.
 */
export function copyLabel(i: {
  kind: 'starter' | 'card';
  projectKey: string;
  cardRef?: string | null;
  computerName: string;
  tag: string;
}): string {
  const head = i.kind === 'starter' ? `${slug(i.projectKey, 20)}-test` : slug(i.cardRef ?? 'card', 30);
  const computer = slug(i.computerName, 20) || 'computer';
  const tag = slug(i.tag, 8);
  const room = COPY_LABEL_MAX - tag.length - 1;
  const body = `${head}-${computer}`.slice(0, room).replace(/-+$/g, '');
  return `${body}-${tag}`;
}

/** The label of `<label>.<domain>`, or null when the host is not exactly one label under the domain. */
export function labelOfHost(host: string, domain: string): string | null {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  const suffix = `.${domain.toLowerCase()}`;
  if (!h.endsWith(suffix)) return null;
  const label = h.slice(0, -suffix.length);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ? label : null;
}

/** The plain sentence for a failed address (s4 words). */
export function copyFailureText(
  code: CopyAddressFailure,
  o: { computer?: string | null; detail?: string | null } = {},
) {
  const computer = o.computer?.trim() || 'The computer';
  switch (code) {
    case 'copy_failed':
      return o.detail ? `The test copy did not start. ${o.detail}` : 'The test copy did not start.';
    case 'no_domain':
      return 'This Guildwise server has no address for test copies yet. The person who runs it can switch it on.';
    case 'runner_too_old':
      return `The Guildwise app on ${computer} is too old to give the test copy an address. Update it.`;
    case 'computer_offline':
      return `${computer} is offline, so the address cannot reach the test copy.`;
    case 'took_too_long':
      return 'The test copy did not start within 20 minutes.';
    case 'no_web_page':
      return 'The test copy runs, but has no web page to open.';
  }
}

/** Words of the copy address on the screens and the two pages the copy host serves (s4; the undrawn ones are listed for the owner). */
export const COPY_ADDRESS_WORDS = {
  tileTitle: 'Test copy',
  open: 'Open it',
  tryChange: 'Try the change',
  copy: 'Copy',
  copied: 'Copied',
  tryAgain: 'Try again',
  startStep: 'Start a test copy',
  running: 'Your starter app is running. The team builds from here.',
  waitingSub: (computer: string) => `Runs on ${computer}, only you can open it`,
  refused: 'Only the owner of this organization can open this test copy.',
  signIn: 'Sign in to Guildwise',
  notRunning: 'This test copy is not running.',
  starting: 'This test copy is starting.',
  openProject: 'Open the project',
} as const;

/** The path a copy host may land on after sign-in: relative, one slash, no scheme, no backslash. */
export function safeCopyPath(p: string | null | undefined): string {
  const v = (p ?? '').trim();
  if (
    !v.startsWith('/') ||
    v.startsWith('//') ||
    v.includes('\\') ||
    [...v].some((c) => c.charCodeAt(0) < 32)
  )
    return '/';
  if (v.startsWith('/__guildwise')) return '/';
  return v.slice(0, 2000);
}
