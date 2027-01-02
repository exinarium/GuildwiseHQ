import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnvelope, RelayForgeHintSchema } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/log.ts';
import type { LocalRelayIntegration, RelayEvent } from '../src/relay/dispatch.ts';
import {
  type ForgeHint,
  githubWebhookHandler,
  hintOf,
  readGithubWebhookSecret,
} from '../src/relay/github.ts';

const ID = '0198f2a0-0000-7000-8000-000000000001';
const lines: string[] = [];
const log: Logger = {
  info: (m) => lines.push(m),
  warn: (m) => lines.push(m),
  error: (m) => lines.push(m),
};
const integration: LocalRelayIntegration = { id: ID, kind: 'github_webhook' };

const delivery = (
  event: string,
  body: unknown,
  extra: [string, string][] = [],
  method: 'GET' | 'POST' = 'POST',
): RelayEvent => ({
  requestId: '0198f2a0-0000-7000-8000-0000000000aa',
  integrationId: ID,
  kind: 'github_webhook',
  method,
  query: '',
  headers: [['x-github-event', event], ['x-github-delivery', 'd-1'], ...extra],
  body: Buffer.from(JSON.stringify(body)),
  receivedAt: new Date(),
  deadline: Date.now() + 5000,
});
const sign = (e: RelayEvent, secret: string) =>
  `sha256=${createHmac('sha256', secret).update(e.body).digest('hex')}`;
const tick = () => new Promise((r) => setImmediate(r));

describe('hintOf', () => {
  it('reads only the event, the repository and, for a push, the branch', () => {
    const pr = hintOf(
      delivery('pull_request', { action: 'opened', number: 9, repository: { full_name: 'acme/toy' } }),
    );
    expect(pr).toEqual({
      integrationId: ID,
      provider: 'github',
      event: 'pull_request',
      repo: 'acme/toy',
      deliveryId: 'd-1',
    });
    // the server-side schema accepts it as is
    expect(RelayForgeHintSchema.safeParse(makeEnvelope('relay.forge_hint', pr as ForgeHint)).success).toBe(
      true,
    );
    expect(
      hintOf(delivery('push', { ref: 'refs/heads/main', repository: { full_name: 'acme/toy' } }))?.branch,
    ).toBe('main');
  });

  it('ignores other events, tag pushes, odd names and bodies that are not JSON', () => {
    expect(hintOf(delivery('issues', { repository: { full_name: 'acme/toy' } }))).toBeNull();
    expect(
      hintOf(delivery('push', { ref: 'refs/tags/v1', repository: { full_name: 'acme/toy' } })),
    ).toBeNull();
    expect(hintOf(delivery('pull_request', { repository: { full_name: '../etc' } }))).toBeNull();
    const bad = delivery('pull_request', {});
    bad.body = Buffer.from('{not json');
    expect(hintOf(bad)).toBeNull();
  });
});

describe('githubWebhookHandler', () => {
  let sent: ForgeHint[];
  beforeEach(() => {
    sent = [];
    lines.length = 0;
  });

  it('without a secret: answers 202 at once, sends the hint and notes the delivery was unsigned', async () => {
    const h = githubWebhookHandler({ secretFor: () => undefined, send: (x) => sent.push(x) });
    const e = delivery('pull_request', { repository: { full_name: 'acme/toy' }, secret_field: 'TOP-SECRET' });
    expect(await h(e, { integration, log })).toEqual({ status: 202 });
    await tick();
    expect(sent.map((s) => s.repo)).toEqual(['acme/toy']);
    expect(lines.some((l) => l.includes('unsigned'))).toBe(true);
    // the body is never logged
    expect(lines.join('\n')).not.toContain('TOP-SECRET');
  });

  it('with a secret: a good signature passes, a missing one is 401, a bad one 403', async () => {
    const h = githubWebhookHandler({ secretFor: () => 's3cret', send: (x) => sent.push(x) });
    const good = delivery('pull_request', { repository: { full_name: 'acme/toy' } });
    good.headers.push(['x-hub-signature-256', sign(good, 's3cret')]);
    expect(await h(good, { integration, log })).toEqual({ status: 202 });
    const missing = delivery('pull_request', { repository: { full_name: 'acme/toy' } });
    expect(await h(missing, { integration, log })).toEqual({ status: 401 });
    const bad = delivery('pull_request', { repository: { full_name: 'acme/toy' } });
    bad.headers.push(['x-hub-signature-256', sign(bad, 'other')]);
    expect(await h(bad, { integration, log })).toEqual({ status: 403 });
    await tick();
    expect(sent).toHaveLength(1);
  });

  it('ignored events still get 202 and send nothing; GET is refused', async () => {
    const h = githubWebhookHandler({ secretFor: () => undefined, send: (x) => sent.push(x) });
    expect(
      await h(delivery('issues', { repository: { full_name: 'acme/toy' } }), { integration, log }),
    ).toEqual({
      status: 202,
    });
    expect(await h(delivery('ping', {}, [], 'GET'), { integration, log })).toEqual({ status: 405 });
    await tick();
    expect(sent).toEqual([]);
  });
});

describe('readGithubWebhookSecret', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-gh-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the secret of an integration; none without a file or entry', () => {
    const file = join(dir, 'relay-github.json');
    expect(readGithubWebhookSecret(file, ID)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ [ID]: 'abc' }), { mode: 0o600 });
    expect(readGithubWebhookSecret(file, ID)).toBe('abc');
    expect(readGithubWebhookSecret(file, '0198f2a0-0000-7000-8000-000000000002')).toBeUndefined();
  });
});
