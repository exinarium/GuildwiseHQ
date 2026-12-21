import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isRetryableStatus } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { badRequest } from '../errors.ts';

/** Loopback, private, link-local and unique-local addresses (an outgoing webhook must not reach the inside by default). */
export function isPrivateAddress(ip: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivateAddress(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

/** 400 for a URL a webhook may not post to. The same check runs again, on the resolved address, at delivery. */
export function assertWebhookUrl(ctx: Ctx, url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw badRequest('invalid_url', 'the webhook URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw badRequest('invalid_url', 'the webhook URL must start with https:// or http://');
  if (u.username || u.password)
    throw badRequest('invalid_url', 'put no user name or password in the URL: use the signature instead');
  if (!ctx.config.webhookAllowPrivate) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    )
      throw badRequest('private_url', 'the webhook URL points at this machine or a private network');
    if (isIP(host) && isPrivateAddress(host))
      throw badRequest('private_url', 'the webhook URL points at this machine or a private network');
  }
  return u;
}

export async function assertResolvesPublic(ctx: Ctx, u: URL): Promise<void> {
  if (ctx.config.webhookAllowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return;
  const all = await lookup(host, { all: true });
  if (all.some((a) => isPrivateAddress(a.address)))
    throw badRequest('private_url', 'the webhook host resolves to a private address');
}

/** `X-Guildwise-Signature` (and the legacy `X-AOM-Signature`, sent until 27 Oct 2027): `sha256=` + hex HMAC of `<timestamp>.<body>` with the webhook's secret. */
export const signWebhook = (secret: string, timestamp: string, body: string): string =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

export interface AttemptResult {
  ok: boolean;
  httpStatus?: number;
  error?: string;
  retryable: boolean;
  durationMs: number;
}


/** Seconds or an HTTP date of a `Retry-After` header, in ms (0 when absent or unreadable). */
function retryAfterMs(v: string | null, now: number): number {
  if (!v) return 0;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : Math.max(0, t - now);
}

/**
 * One signed JSON POST: the URL is checked again (and its host resolved) on every call, a redirect is a failure and is
 * never followed, the response body is discarded. `secrets` sign the body (two during a rotation).
 */
export async function postSignedJson(
  ctx: Ctx,
  url: string,
  o: {
    headers: Record<string, string>;
    body: string;
    secrets: string[];
    timeoutMs?: number;
    httpsOnly?: boolean;
  },
): Promise<AttemptResult & { retryAfterMs?: number; urlRefused?: boolean }> {
  const started = Date.now();
  try {
    const u = assertWebhookUrl(ctx, url);
    if (o.httpsOnly && u.protocol !== 'https:' && !ctx.config.webhookAllowPrivate)
      throw badRequest('invalid_url', 'the webhook URL must start with https://');
    await assertResolvesPublic(ctx, u);
    const timestamp = String(Math.floor(ctx.clock.now().getTime() / 1000));
    const res = await fetch(u, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      headers: {
        ...o.headers,
        'x-guildwise-timestamp': timestamp,
        'x-guildwise-signature': o.secrets.map((s) => signWebhook(s, timestamp, o.body)).join(', '),
      },
      body: o.body,
    });
    await res.arrayBuffer().catch(() => undefined);
    const durationMs = Date.now() - started;
    if (res.status >= 200 && res.status < 300)
      return { ok: true, httpStatus: res.status, retryable: false, durationMs };
    return {
      ok: false,
      httpStatus: res.status,
      error: `the endpoint answered ${res.status}${res.status >= 300 && res.status < 400 ? ' (redirects are not followed)' : ''}`,
      retryable: isRetryableStatus(res.status),
      durationMs,
      retryAfterMs: retryAfterMs(res.headers.get('retry-after'), Date.now()),
    };
  } catch (err) {
    const final = err instanceof Error && 'status' in err && (err as { status?: number }).status === 400;
    return {
      ok: false,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      retryable: !final,
      durationMs: Date.now() - started,
      ...(final ? { urlRefused: true } : {}),
    };
  }
}
