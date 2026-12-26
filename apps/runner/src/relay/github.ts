import { readFileSync } from 'node:fs';
import type { RunnerToServerOf } from '@aom/shared';
import type { RelayEvent, RelayHandler } from './dispatch.ts';
import { verifySignature } from './whatsapp/verify.ts';

/**
 * The `github_webhook` kind: a GitHub repository webhook delivery becomes a hint for the server ("something happened
 * on owner/name"). Only the event name, the delivery id, the repository name and, for a push, the branch are read; the
 * body is never logged or stored. The server lists the repository's pull requests itself and trusts nothing else.
 *
 * With a signing secret for the integration, `x-hub-signature-256` must match (missing: 401, bad: 403). Without one
 * the delivery is accepted and the log says it was unsigned.
 */

export type ForgeHint = Omit<RunnerToServerOf<'relay.forge_hint'>, 'type' | 'id' | 'v' | 'ts'>;

const EVENTS = new Set(['pull_request', 'push', 'ping']);
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

const header = (e: RelayEvent, name: string): string | undefined => {
  const all = e.headers.filter(([k]) => k === name);
  return all.length === 1 ? all[0]?.[1] : undefined;
};

/** Reads the hint out of a delivery; null when it carries nothing to act on. Never throws. */
export function hintOf(e: RelayEvent): ForgeHint | null {
  const event = header(e, 'x-github-event');
  if (!event || !EVENTS.has(event)) return null;
  let body: unknown;
  try {
    body = JSON.parse(e.body.toString('utf8'));
  } catch {
    return null;
  }
  const repo = (body as { repository?: { full_name?: unknown } } | null)?.repository?.full_name;
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.split('/').some((x) => /^\.+$/.test(x)))
    return null;
  const delivery = header(e, 'x-github-delivery');
  const hint: ForgeHint = {
    integrationId: e.integrationId,
    provider: 'github',
    event: event as ForgeHint['event'],
    repo,
    ...(delivery && delivery.length <= 80 ? { deliveryId: delivery } : {}),
  };
  if (event === 'push') {
    const ref = (body as { ref?: unknown }).ref;
    if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) return null; // a tag push
    const branch = ref.slice('refs/heads/'.length);
    if (!branch || branch.length > 255) return null;
    hint.branch = branch;
  }
  return hint;
}

export const githubWebhookHandler =
  (opts: {
    /** The signing secret of an integration, when one is stored. */
    secretFor: (integrationId: string) => string | undefined;
    send: (hint: ForgeHint) => void;
  }): RelayHandler =>
  async (e, ctx) => {
    if (e.method !== 'POST') return { status: 405 };
    const secret = opts.secretFor(e.integrationId);
    if (secret) {
      const v = verifySignature(e.body, header(e, 'x-hub-signature-256'), secret);
      if (v === 'missing') return { status: 401 };
      if (v !== 'ok') return { status: 403 };
    } else
      ctx.log.info(`relay github ${e.integrationId}: unsigned delivery accepted (no signing secret stored)`);
    const hint = hintOf(e);
    // answered at once; the hint goes after the answer
    if (hint) setImmediate(() => opts.send(hint));
    return { status: 202 };
  };

/**
 * The signing secret of an integration from `secrets/relay-github.json` (`{ "<integration-id>": "<secret>" }`, mode
 * 0600, written by the owner on this workstation). Undefined when there is no file or no entry.
 */
export function readGithubWebhookSecret(file: string, integrationId: string): string | undefined {
  try {
    const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const v = all[integrationId.toLowerCase()] ?? all[integrationId];
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}
