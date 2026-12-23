import { createSign } from 'node:crypto';

/**
 * A Google service-account key (the JSON file Google Cloud hands out, about 2.4 KB) as the credential of the Gemini provider: the
 * runner signs a JWT with its private key, exchanges it for a short-lived access token and sends that as a bearer token instead
 * of the `x-goog-api-key` header. The key itself never leaves this process.
 */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

export const GEMINI_SCOPE = 'https://www.googleapis.com/auth/generative-language';
/** GWP-522: the scope of a Vertex AI access token. */
export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const TOKEN_HOST = 'oauth2.googleapis.com';

export function parseServiceAccount(raw: string | undefined): ServiceAccount | undefined {
  const t = raw?.trim();
  if (!t || !t.startsWith('{')) return undefined;
  try {
    const j = JSON.parse(t) as Record<string, unknown>;
    if (j.type !== 'service_account') return undefined;
    if (typeof j.client_email !== 'string' || typeof j.private_key !== 'string') return undefined;
    return {
      client_email: j.client_email,
      private_key: j.private_key,
      token_uri: typeof j.token_uri === 'string' ? j.token_uri : `https://${TOKEN_HOST}/token`,
    };
  } catch {
    return undefined;
  }
}

const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

/** The signed assertion for the JWT-bearer grant. */
export function signAssertion(sa: ServiceAccount, nowSec: number, scope: string = GEMINI_SCOPE): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope,
      aud: sa.token_uri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(sa.private_key);
  return `${head}.${claims}.${b64url(sig)}`;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** GWP-522: a token the runner could not mint. Its message is one of a few fixed texts: never a key, assertion or token. */
export class GoogleTokenError extends Error {}

/** GWP-522: a service account's access token, minted and refreshed in runner memory. */
export interface GoogleTokenSource {
  /** A valid access token; mints when none is cached or the cached one expires within the margin. One mint in flight. */
  token(): Promise<string>;
  /** Forget the cached token (an upstream 401): the next `token()` mints. */
  invalidate(): void;
}

/**
 * GWP-522: mints the service account's access token on demand and keeps it until `marginMs` (default 5 minutes) before it
 * expires, so a long job gets a fresh token without a timer (correct after the computer sleeps). Concurrent callers share one
 * mint; a failed mint is not cached, so the next call retries. The token endpoint must be Google's own, unless `allowTokenUri`
 * (tests) says otherwise: a key file cannot point the runner elsewhere. `onToken` sees each new token and the one it replaces
 * (for the redaction registry).
 */
export function googleTokenSource(
  sa: ServiceAccount,
  base: FetchFn,
  o: {
    scope: string;
    now?: () => number;
    marginMs?: number;
    allowTokenUri?: boolean;
    onToken?: (token: string, old?: string) => void;
  },
): GoogleTokenSource {
  const now = o.now ?? (() => Date.now());
  const margin = o.marginMs ?? 5 * 60_000;
  let cached: { value: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  const mint = async (): Promise<string> => {
    let u: URL;
    try {
      u = new URL(sa.token_uri);
    } catch {
      throw new GoogleTokenError('the token endpoint is not Google’s');
    }
    if (!o.allowTokenUri && (u.protocol !== 'https:' || u.hostname !== TOKEN_HOST))
      throw new GoogleTokenError('the token endpoint is not Google’s');
    const issued = now();
    let assertion: string;
    try {
      assertion = signAssertion(sa, Math.floor(issued / 1000), o.scope);
    } catch {
      throw new GoogleTokenError('the service account key could not sign the request');
    }
    let res: Response;
    try {
      res = await base(sa.token_uri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      });
    } catch {
      throw new GoogleTokenError('the token endpoint could not be reached');
    }
    if (!res.ok) throw new GoogleTokenError(`Google refused the service account (${res.status})`);
    let j: { access_token?: unknown; expires_in?: unknown };
    try {
      j = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    } catch {
      throw new GoogleTokenError('Google returned no access token');
    }
    if (typeof j.access_token !== 'string' || !j.access_token)
      throw new GoogleTokenError('Google returned no access token');
    const life = typeof j.expires_in === 'number' && j.expires_in > 0 ? j.expires_in : 3600;
    const old = cached?.value;
    cached = { value: j.access_token, until: issued + life * 1000 };
    if (o.onToken && old !== cached.value) o.onToken(cached.value, old);
    return cached.value;
  };
  return {
    token: () => {
      if (cached && now() < cached.until - margin) return Promise.resolve(cached.value);
      if (!pending)
        pending = mint().finally(() => {
          pending = undefined;
        });
      return pending;
    },
    invalidate: () => {
      cached = undefined;
    },
  };
}

/**
 * Wraps `fetch` so every call carries the service account's access token (cached until a minute before it expires). The token
 * endpoint must be Google's own, unless `allowTokenUri` (tests) says otherwise: a key file cannot point the runner elsewhere.
 */
export function serviceAccountFetch(
  sa: ServiceAccount,
  base: FetchFn,
  opts: { allowTokenUri?: boolean; now?: () => number } = {},
): FetchFn {
  const tokens = googleTokenSource(sa, base, {
    scope: GEMINI_SCOPE,
    marginMs: 60_000,
    ...(opts.allowTokenUri ? { allowTokenUri: true } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return async (url, init = {}) => {
    const access = await tokens.token();
    const headers = new Headers(init.headers);
    headers.delete('x-goog-api-key');
    headers.set('authorization', `Bearer ${access}`);
    return base(url, { ...init, headers });
  };
}
