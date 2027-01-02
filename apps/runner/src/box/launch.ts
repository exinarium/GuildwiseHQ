import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { HarnessLaunch } from '../adapters/harness-session.ts';
import { AwsCredentialError, type AwsCredentialSource } from '../direct/aws-credentials.ts';
import {
  CLOUD_PLATFORM_SCOPE,
  type FetchFn,
  GoogleTokenError,
  type GoogleTokenSource,
  googleTokenSource,
  parseServiceAccount,
} from '../direct/google-sa.ts';
import type { BackendConfig } from '../direct/store.ts';
import { folderRefFence } from '../git/harden.ts';
import { type EgressRoute, RouteCredentialError, type RouteObserver } from '../sandbox/egress-proxy.ts';
import { harnessMounts, systemRoBinds } from '../sandbox/harness-sandbox.ts';
import { registerSecret, unregisterSecret } from '../secrets/redact.ts';
import { signV4, uriEncode } from '../storage/s3-sign.ts';
import type { CodexLatch } from './codex-exec-gate.ts';
import type { BoxLevel } from './config-dir.ts';
import {
  anthropicRequestFilter,
  type ModelCapture,
  providerRequestFilter,
  type ServerTools,
} from './model-filter.ts';

/**
 * quiet-approvals phase B: the two DevOps boxes the runner builds itself (D7 (b)) around Claude Code, whose own sandbox is
 * then off (never nested). Built on the harness sandbox (bubblewrap, an empty root, `--unshare-net`, the egress proxy on
 * a Unix socket bridged to 127.0.0.1:3128 in the box) with the DevOps hardening (`--disable-userns`, no capabilities).
 *
 * Mount plan (an allowlist, round-6 condition: never the whole agent dir writable):
 * - writable: the request's own folder (its cwd and scratch root), its config dir `config/<level>/<request>` (with HOME
 *   inside it), its private tmp; the outer box also the DevOps tool prefix `<root>/devops-tools`;
 * - read-only: the system (`/usr`, `/etc` minus `ssh/`), the runner's bin and the `aom` script, Claude Code's install and
 *   the runner's Node, the toolchains, the project's clones; the outer box also the card worktrees, the main clones,
 *   `~/.ssh` and `~/.gitconfig` (git credentials, never writable);
 * - never there: the policy dir, `held/`, `window/`, `keys/`, every other agent's dir, `~/.claude*` and the account dirs,
 *   `/run/user/<uid>`, `~/.config/systemd`, the Docker socket and the host's `/proc`.
 *
 * No AI login in any box (S4, S10): Claude Code talks to the runner's model proxy (a route of the egress proxy) with a
 * per-session bearer; the proxy forwards only `/v1/messages` and `/v1/messages/count_tokens` and adds the real credential
 * outside the box. The bearer dies with the session (the proxy closes).
 */

export const MODEL_ROUTE = '/anthropic';
export const MODEL_PATHS: readonly string[] = ['/v1/messages', '/v1/messages/count_tokens'];
export const MODEL_UPSTREAM = 'https://api.anthropic.com';

/**
 * runner-bare-bin (S5): model services a box never reaches directly (a CONNECT or a plain request): Claude Code reaches its
 * model only through the route, whose filter and ledger apply. Each entry covers the host and its subdomains.
 */
export const MODEL_API_HOSTS: readonly string[] = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'openai.com',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',
  'openrouter.ai',
];

/** Is `host` (or an allow-list entry such as `*.anthropic.com`) a model service of `MODEL_API_HOSTS` or Bedrock? */
export function isModelApiHost(host: string): boolean {
  const h = host
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (/^bedrock-runtime(-fips)?\.[a-z0-9-]+\.amazonaws\.com$/.test(h)) return true;
  // GWP-522: Vertex AI's multi-region and regional hosts
  if (/^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/.test(h)) return true;
  if (/^[a-z0-9-]+-aiplatform\.googleapis\.com$/.test(h)) return true;
  return MODEL_API_HOSTS.some((m) => h === m || h.endsWith(`.${m}`));
}

/** The beta a Claude login or OAuth token needs upstream (S6: added after the filter, so a box cannot strip it). */
export const OAUTH_BETA = 'oauth-2025-04-20';

/** The credential the runner holds for Claude Code on this computer (never put into a box). */
export type ModelCredential =
  | { kind: 'api_key'; apiKey: string }
  | { kind: 'oauth_token'; token: string }
  /** A Claude login (`.credentials.json`): the access token is read per request, so the runner's refresh outside applies. */
  | {
      kind: 'login';
      credentialsFile: string;
      /** Renews the login outside the box (under the account's lock); the route calls it when the token runs out. */
      renew?: () => Promise<void>;
    }
  /**
   * An Anthropic-compatible gateway (Claude Code's gateway backend, a local model behind one): its base URL and token stay
   * with the runner, the box gets a per-session bearer. A gateway of this workstation may be local or on the LAN; an
   * organization's needs https to a public address or an exact private-endpoint entry (`orgSourced`).
   */
  | {
      kind: 'gateway';
      baseUrl: string;
      token: string;
      authStyle: 'bearer' | 'x-api-key';
      source: 'org' | 'workstation';
    }
  /**
   * GWP-521: Amazon Bedrock. The region (it names the host and the signing scope) and an optional endpoint are fixed for the
   * session; the key material is read again for every request, so a key or session token saved during the shift is used at
   * once (temporary credentials). The route signs each request outside the box; the box gets a per-session bearer only.
   */
  | {
      kind: 'bedrock';
      region: string;
      /** A VPC endpoint or a Bedrock-compatible gateway; else `https://bedrock-runtime.<region>.amazonaws.com`. */
      baseUrl?: string;
      /** The plain model id (`bk.model`): it limits the route's paths. */
      model: string;
      source: 'org' | 'workstation';
      /** Re-read on every request; null: no credential here (the request gets 503). Not used when `renewing` is set. */
      keys: () => BedrockKeys | null;
      /**
       * GWP-561: an AWS profile or role source (fixed at session start): the route asks its cache for the keys on every request
       * (a failure is a 502 naming the source and the fix) and drops them when AWS says they expired.
       */
      renewing?: AwsCredentialSource;
    }
  /**
   * GWP-564: a key or endpoint of the direct-model store that opencode uses (never put into a box). An Anthropic key is the
   * `api_key` kind, the same as Claude Code's; this kind covers the providers with another wire format.
   */
  | {
      kind: 'provider';
      provider: ModelProvider;
      /** Absent: a keyless endpoint (a local model). */
      apiKey?: string;
      /** The vendor API (`https://api.openai.com`, `https://generativelanguage.googleapis.com`) or the owner's endpoint. */
      baseUrl: string;
      /** The plain model id (after `provider/`): it names Gemini's paths. */
      model: string;
      source: 'org' | 'workstation';
    }
  /**
   * GWP-522: Google Vertex AI. Project, region and an optional endpoint are fixed for the session; the runner mints the access
   * token from the service account outside the box and refreshes it before it expires. The box gets a per-session bearer only.
   */
  | {
      kind: 'vertex';
      projectId: string;
      /** `global`, a multi-region (`us`, `eu`) or a region (`us-east5`). */
      region: string;
      /** The backend's own endpoint URL, if set. */
      baseUrl?: string;
      /** The plain model id (`bk.model`): it limits the route's paths. */
      model: string;
      source: 'org' | 'workstation';
      /** Mints and refreshes the access token outside the box; never serialised, never in the box. */
      tokens: GoogleTokenSource;
    };

/** GWP-564: the opencode providers carried by the `provider` credential kind. */
export type ModelProvider = 'openai' | 'google' | 'openai-compatible';

/** GWP-564: the route prefix of each provider (apart from the Anthropic route). */
export const PROVIDER_MODEL_ROUTES: Readonly<Record<ModelProvider, string>> = {
  openai: '/openai',
  google: '/google',
  'openai-compatible': '/compat',
};

/** GWP-564: the vendor API of a provider with a fixed one. */
export const PROVIDER_UPSTREAMS: Readonly<Record<'openai' | 'google', string>> = {
  openai: 'https://api.openai.com',
  google: 'https://generativelanguage.googleapis.com',
};

/** AWS key material for Bedrock, read by the runner per request (never put into a box). */
export type BedrockKeys =
  | { bearerToken: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

/** The route of a Bedrock model. */
export const BEDROCK_MODEL_ROUTE = '/bedrock';

/** The key material of a stored Bedrock credential: the Bedrock API key, else the access key pair; null when neither is set. */
export function bedrockKeysOf(cfg: BackendConfig | undefined): BedrockKeys | null {
  if (!cfg) return null;
  const f = (k: string): string => (cfg.fields[k] ?? '').trim();
  if (f('bearerToken')) return { bearerToken: f('bearerToken') };
  if (!f('accessKeyId') || !f('secretAccessKey')) return null;
  return {
    accessKeyId: f('accessKeyId'),
    secretAccessKey: f('secretAccessKey'),
    ...(f('sessionToken') ? { sessionToken: f('sessionToken') } : {}),
  };
}

/**
 * GWP-521: the model credential of a Bedrock backend session. Region and endpoint come from the credential at session start
 * (a change needs a new shift); `keys` calls `reread` (the credential store) on every request. GWP-561: with a renewing source
 * (an AWS profile or a role, fixed at session start), `keys` asks its cache instead, and a failure names the source.
 */
export function bedrockModelCredential(
  cfg: BackendConfig,
  model: string,
  reread: () => BackendConfig | undefined,
  source?: AwsCredentialSource | null,
): Extract<ModelCredential, { kind: 'bedrock' }> {
  const baseUrl = (cfg.fields.baseUrl ?? '').trim();
  return {
    kind: 'bedrock',
    region: (cfg.fields.region ?? '').trim(),
    ...(baseUrl ? { baseUrl } : {}),
    model,
    source: cfg.source === 'org' ? 'org' : 'workstation',
    keys: source ? () => null : () => bedrockKeysOf(reread()),
    ...(source ? { renewing: source } : {}),
  };
}

/**
 * GWP-561: the keys of a Bedrock credential for one request: the renewing source's (cached, fetched again before they expire;
 * a failure is a `RouteCredentialError` that names the source and the fix), else the stored keys as `keys` reads them.
 */
export async function bedrockRequestKeys(
  cred: Extract<ModelCredential, { kind: 'bedrock' }>,
): Promise<BedrockKeys | null> {
  const source = cred.renewing;
  if (!source) return cred.keys();
  try {
    return await source.credentials();
  } catch (err) {
    throw new RouteCredentialError(bedrockSourceFailure(source, err));
  }
}

/** GWP-561: the safe text of a renewing source that failed: its label and, for its own errors, the fixed reason. */
export function bedrockSourceFailure(source: AwsCredentialSource, err: unknown): string {
  return `Bedrock credentials (${source.label}): ${
    err instanceof AwsCredentialError ? err.message : 'the credentials could not be fetched'
  }`;
}

/**
 * GWP-521: the signer of the Bedrock route, over the exact request sent (after the filter). A Bedrock API key goes in as a
 * bearer; an access key pair signs with AWS SigV4 (service `bedrock`), signing only `host` and the `x-amz-*` headers so the
 * client's other headers cannot break it. The canonical URI encodes the wire path once more (`%3A` -> `%253A`), as every AWS
 * service but S3 wants.
 */
export function bedrockSigner(
  cred: Extract<ModelCredential, { kind: 'bedrock' }>,
  now: () => Date = () => new Date(),
): (r: BedrockSignInput) => Record<string, string> | null {
  return (r) => signBedrockRequest(cred.keys(), cred.region, r, now);
}

/** GWP-561: the request the Bedrock signer signs (the egress route's `signRequest` input). */
export type BedrockSignInput = Parameters<NonNullable<EgressRoute['signRequest']>>[0];

/**
 * GWP-561: the signer of the Bedrock route: `bedrockSigner` for stored keys (synchronous, re-read per request), and for a
 * renewing source an async signer over its current keys.
 */
export function bedrockRouteSigner(
  cred: Extract<ModelCredential, { kind: 'bedrock' }>,
  now: () => Date = () => new Date(),
): NonNullable<EgressRoute['signRequest']> {
  if (!cred.renewing) return bedrockSigner(cred, now);
  return async (r) => signBedrockRequest(await bedrockRequestKeys(cred), cred.region, r, now);
}

function signBedrockRequest(
  k: BedrockKeys | null,
  region: string,
  r: BedrockSignInput,
  now: () => Date,
): Record<string, string> | null {
  if (!k) return null;
  if ('bearerToken' in k) return { authorization: `Bearer ${k.bearerToken}` };
  const signed = signV4({
    method: r.method,
    host: r.url.host,
    path: uriEncode(r.url.pathname, true),
    query: Object.fromEntries(r.url.searchParams),
    payloadHash: createHash('sha256').update(r.body).digest('hex'),
    region,
    service: 'bedrock',
    accessKeyId: k.accessKeyId,
    secretAccessKey: k.secretAccessKey,
    ...(k.sessionToken ? { sessionToken: k.sessionToken } : {}),
    now: now(),
  });
  const out: Record<string, string> = {};
  for (const h of ['authorization', 'x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token'])
    if (signed[h] !== undefined) out[h] = signed[h];
  return out;
}

/** GWP-522: the route of a Vertex AI model. */
export const VERTEX_MODEL_ROUTE = '/vertex';

/** GWP-522: the Vertex AI endpoint of a region, as Claude Code picks it, or the backend's own endpoint. */
export function vertexUpstream(region: string, baseUrl?: string): string {
  if (baseUrl?.trim()) return baseUrl.trim().replace(/\/+$/, '');
  const r = region || 'global';
  if (r === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (r === 'us' || r === 'eu') return `https://aiplatform.${r}.rep.googleapis.com/v1`;
  return `https://${r}-aiplatform.googleapis.com/v1`;
}

/**
 * GWP-522: the model credential of a Vertex AI backend session, built from the credential at session start. The service account
 * key stays in runner memory, inside the token source; every token it mints is registered for redaction (and the one it
 * replaces unregistered). Throws, without any key text, when the key is not a service account key or the project or region
 * is not a plain name.
 */
export function vertexModelCredential(
  cfg: BackendConfig,
  model: string,
  fetch: FetchFn,
  o: { now?: () => number; allowTokenUri?: boolean } = {},
): Extract<ModelCredential, { kind: 'vertex' }> {
  const sa = parseServiceAccount(cfg.fields.serviceAccountJson);
  if (!sa)
    throw new Error('the Vertex AI service account key cannot be used (it is not a service account key)');
  const projectId = (cfg.fields.projectId ?? '').trim();
  const region = (cfg.fields.region ?? '').trim() || 'global';
  if (!/^[a-z0-9-]+$/.test(projectId)) throw new Error('the Vertex AI credential has no valid project');
  if (!/^[a-z0-9-]+$/.test(region)) throw new Error('the Vertex AI credential has no valid region');
  const baseUrl = (cfg.fields.baseUrl ?? '').trim();
  return {
    kind: 'vertex',
    projectId,
    region,
    ...(baseUrl ? { baseUrl } : {}),
    model,
    source: cfg.source === 'org' ? 'org' : 'workstation',
    tokens: googleTokenSource(sa, fetch, {
      scope: CLOUD_PLATFORM_SCOPE,
      ...(o.now ? { now: o.now } : {}),
      ...(o.allowTokenUri ? { allowTokenUri: true } : {}),
      onToken: (t, old) => {
        registerSecret(t);
        if (old) unregisterSecret(old);
      },
    }),
  };
}

/** The route of a gateway model (a separate prefix from the Anthropic route, as the path-limited box uses). */
export const GATEWAY_MODEL_ROUTE = '/gateway';

/**
 * The backend variables a boxed Claude Code may see: the model pins and the switches that only remove traffic. Never a
 * credential, a key file or the gateway's own address (the box reaches the model through the route only).
 */
export const BOXED_BACKEND_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'DISABLE_TELEMETRY',
];

/** The part of a backend session's environment (`backendProcessEnv`) a box may carry: `BOXED_BACKEND_ENV_KEYS` only. */
export function boxedBackendEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of BOXED_BACKEND_ENV_KEYS) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/**
 * The model credential of a gateway backend session, read from its process environment (`backendProcessEnv`), or null when
 * the environment is not a gateway's.
 */
export function gatewayModelCredential(
  env: Record<string, string>,
  source: 'org' | 'workstation',
): Extract<ModelCredential, { kind: 'gateway' }> | null {
  const baseUrl = env.ANTHROPIC_BASE_URL;
  if (!baseUrl) return null;
  if (env.ANTHROPIC_API_KEY)
    return { kind: 'gateway', baseUrl, token: env.ANTHROPIC_API_KEY, authStyle: 'x-api-key', source };
  return { kind: 'gateway', baseUrl, token: env.ANTHROPIC_AUTH_TOKEN ?? '', authStyle: 'bearer', source };
}

export interface ModelProxyPlan {
  route: EgressRoute;
  /** What the box's Claude Code gets instead of a credential. */
  env: Record<string, string>;
  bearer: string;
  /** The variables `boxedClaudeEnv` sets to the route's address (default `ANTHROPIC_BASE_URL` only). */
  baseUrlEnv?: readonly string[];
}

/** The access token of a Claude login file and its expiry (0: none stated), or null (missing, unreadable, expired). */
export function loginToken(
  file: string,
  now: number = Date.now(),
): { token: string; expiresAt: number } | null {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const t = j.claudeAiOauth?.accessToken;
    const exp = Number(j.claudeAiOauth?.expiresAt ?? 0);
    if (typeof t !== 'string' || !t) return null;
    if (exp && exp < now) return null;
    return { token: t, expiresAt: Number.isFinite(exp) ? exp : 0 };
  } catch {
    return null;
  }
}

/** The access token of a Claude login file, or null (missing, unreadable, expired by its own clock). */
export function loginAccessToken(file: string, now: number = Date.now()): string | null {
  return loginToken(file, now)?.token ?? null;
}

/** A login token that runs out within this is renewed before the request is sent. */
export const LOGIN_RENEW_AHEAD_MS = 60_000;
/** An upstream 401 renews the login at most this often. */
export const LOGIN_RENEW_ON_401_MS = 60_000;

/**
 * The login route's headers: the file's token; when it is missing, expired or about to run out and the credential can
 * be renewed, one renewal is awaited and the file read again (only then is the answer a promise). Nothing usable: null
 * (the route answers 503).
 */
export function loginHeaders(
  cred: Extract<ModelCredential, { kind: 'login' }>,
  now: () => number = Date.now,
): () => Record<string, string> | null | Promise<Record<string, string> | null> {
  const headers = (t: { token: string } | null) => (t ? { authorization: `Bearer ${t.token}` } : null);
  return () => {
    const t = loginToken(cred.credentialsFile, now());
    const stale = !t || (t.expiresAt > 0 && t.expiresAt - now() < LOGIN_RENEW_AHEAD_MS);
    const renew = cred.renew;
    if (!stale || !renew) return headers(t);
    return renew().then(
      () => headers(loginToken(cred.credentialsFile, now())),
      // a renewal that failed leaves what the file holds
      () => headers(loginToken(cred.credentialsFile, now())),
    );
  };
}

/** The login route's observer: an upstream 401 starts one renewal (not awaited), at most once a minute. */
function loginObserver(
  cred: Extract<ModelCredential, { kind: 'login' }>,
  inner: RouteObserver | undefined,
  now: () => number = Date.now,
): RouteObserver | undefined {
  const renew = cred.renew;
  if (!renew) return inner;
  let last = Number.NEGATIVE_INFINITY;
  return {
    request: (body, path) => inner?.request?.(body, path),
    response: (status, headers) => {
      if (status === 401 && now() - last >= LOGIN_RENEW_ON_401_MS) {
        last = now();
        renew().catch(() => undefined);
      }
      return inner?.response?.(status, headers);
    },
  };
}

export interface ModelRouteOptions {
  /** B1: which server tools the session's requests may use (`web_search` only where its settings allow WebSearch). */
  serverTools?: ServerTools;
  /** B2: the session's ledger (usage, login and limits, the audit), fed outside the box. */
  observe?: RouteObserver;
  /** B6: a constructor test hook only; it reports and never changes what is refused or stripped. */
  capture?: ModelCapture;
  /** GWP-622: the Codex DevOps route's profile of the Responses filter (provider `openai` routes only). */
  profile?: 'codex';
  /** GWP-622: the latch the Codex profile filter and the response gate share. */
  latch?: CodexLatch;
  /** GWP-622: checks the model's answer before the box gets it (provider routes only; absent everywhere else). */
  responseGate?: EgressRoute['responseGate'];
  /** GWP-560 test hook: the Bedrock bearer header (default `BEDROCK_BOX_AUTH`). Never set by production callers. */
  bedrockAuth?: BedrockBoxAuth;
}

/** GWP-560: which header the boxed Claude Code puts its Bedrock route bearer in (settled on devbox; see docs/RUNNER.md). */
export type BedrockBoxAuth = 'x-api-key' | 'bearer';
export const BEDROCK_BOX_AUTH: BedrockBoxAuth = 'x-api-key';

/**
 * S10: the model proxy route and the box's placeholder environment, per auth mode. runner-bare-bin (B1, B4, S6, S9): every
 * request is rebuilt from a checked value (`anthropicRequestFilter`), with only allowlisted headers, and the auth mode's
 * required beta added last.
 */
export function modelProxyPlan(
  cred: ModelCredential,
  upstream: string = MODEL_UPSTREAM,
  o: ModelRouteOptions = {},
): ModelProxyPlan {
  const nonce = randomBytes(24).toString('base64url');
  if (cred.kind === 'gateway') return gatewayProxyPlan(cred, nonce, o);
  if (cred.kind === 'bedrock') return bedrockProxyPlan(cred, nonce, o);
  if (cred.kind === 'provider') return providerProxyPlan(cred, nonce, o);
  if (cred.kind === 'vertex') return vertexProxyPlan(cred, nonce, o);
  const base = {
    prefix: MODEL_ROUTE,
    upstream,
    allowPaths: [...MODEL_PATHS],
    requestFilter: anthropicRequestFilter({
      serverTools: o.serverTools ?? 'none',
      ...(o.capture ? { capture: o.capture } : {}),
    }),
    ...(o.observe ? { observe: o.observe } : {}),
  };
  if (cred.kind === 'api_key') {
    const bearer = `sk-ant-api03-box-${nonce}`;
    return {
      bearer,
      route: { ...base, headers: { 'x-api-key': cred.apiKey }, bearer },
      env: { ANTHROPIC_API_KEY: bearer },
    };
  }
  const bearer = `sk-ant-oat01-box-${nonce}`;
  if (cred.kind === 'oauth_token')
    return {
      bearer,
      route: {
        ...base,
        headers: { authorization: `Bearer ${cred.token}` },
        requiredHeaders: { 'anthropic-beta': OAUTH_BETA },
        bearer,
      },
      env: { CLAUDE_CODE_OAUTH_TOKEN: bearer },
    };
  const observe = loginObserver(cred, o.observe);
  return {
    bearer,
    route: {
      ...base,
      ...(observe ? { observe } : {}),
      headers: {},
      requiredHeaders: { 'anthropic-beta': OAUTH_BETA },
      bearer,
      dynamicHeaders: loginHeaders(cred),
    },
    env: { CLAUDE_CODE_OAUTH_TOKEN: bearer },
  };
}

/**
 * The gateway's route: its base URL (with any path prefix) as the upstream, only the two model paths under that prefix, the
 * token added outside the box by the gateway's own header style, and the same request filter as the Anthropic route.
 */
function gatewayProxyPlan(
  cred: Extract<ModelCredential, { kind: 'gateway' }>,
  nonce: string,
  o: ModelRouteOptions,
): ModelProxyPlan {
  let base: URL;
  try {
    base = new URL(cred.baseUrl);
  } catch {
    throw new Error('the gateway has no valid address');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new Error('the gateway address must be http or https');
  const basePath = base.pathname.replace(/\/+$/, '');
  const bearer = `sk-ant-gw-box-${nonce}`;
  const headers: Record<string, string> = !cred.token
    ? {}
    : cred.authStyle === 'x-api-key'
      ? { 'x-api-key': cred.token }
      : { authorization: `Bearer ${cred.token}` };
  return {
    bearer,
    route: {
      prefix: GATEWAY_MODEL_ROUTE,
      upstream: cred.baseUrl.replace(/\/+$/, ''),
      allowPaths: MODEL_PATHS.map((p) => `${basePath}${p}`),
      requestFilter: anthropicRequestFilter({
        serverTools: o.serverTools ?? 'none',
        ...(o.capture ? { capture: o.capture } : {}),
      }),
      ...(o.observe ? { observe: o.observe } : {}),
      headers,
      bearer,
      // a gateway of this workstation (a local model) may be loopback or private; an organization's never is by default
      ...(cred.source === 'org' ? { orgSourced: true } : { allowPrivateUpstream: true }),
    },
    env: { ANTHROPIC_AUTH_TOKEN: bearer },
  };
}

/**
 * GWP-564: the route of an opencode provider that does not speak the Anthropic format: the same shape as the gateway's (a
 * per-session bearer, only the model paths under the upstream's base path, a checked request filter, the ledger, the key
 * added outside the box). OpenAI: `/v1/responses`; Google: the session model's two generate paths (`?alt=sse` allowed);
 * an OpenAI-compatible endpoint: `<base path>/chat/completions`, with the gateway's private and org rules.
 */
function providerProxyPlan(
  cred: Extract<ModelCredential, { kind: 'provider' }>,
  nonce: string,
  o: ModelRouteOptions,
): ModelProxyPlan {
  const what = cred.provider === 'openai-compatible' ? 'the endpoint' : `the ${cred.provider} API`;
  let base: URL;
  try {
    base = new URL(cred.baseUrl);
  } catch {
    throw new Error(`${what} has no valid address`);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new Error(`${what} must be http or https`);
  const upstream = cred.baseUrl.replace(/\/+$/, '');
  const basePath = base.pathname.replace(/\/+$/, '');
  const capture = o.capture ? { capture: o.capture } : {};
  let allowPaths: string[];
  let headers: Record<string, string> = {};
  let dialect: 'openai-responses' | 'openai-chat' | 'gemini';
  let allowQuery: readonly string[] | undefined;
  if (cred.provider === 'google') {
    if (!cred.model || /[/?#]|\.\./.test(cred.model))
      throw new Error('the Gemini model id is not a plain id');
    const id = encodeURIComponent(cred.model);
    allowPaths = [
      `${basePath}/v1beta/models/${id}:streamGenerateContent`,
      `${basePath}/v1beta/models/${id}:generateContent`,
    ];
    if (cred.apiKey) headers = { 'x-goog-api-key': cred.apiKey };
    dialect = 'gemini';
    allowQuery = ['', '?alt=sse'];
  } else {
    allowPaths = [cred.provider === 'openai' ? `${basePath}/v1/responses` : `${basePath}/chat/completions`];
    if (cred.apiKey) headers = { authorization: `Bearer ${cred.apiKey}` };
    dialect = cred.provider === 'openai' ? 'openai-responses' : 'openai-chat';
  }
  if (cred.provider !== 'openai-compatible' && !cred.apiKey) throw new Error(`${what} has no key here`);
  const bearer = `sk-box-${cred.provider}-${nonce}`;
  return {
    bearer,
    route: {
      prefix: PROVIDER_MODEL_ROUTES[cred.provider],
      upstream,
      allowPaths,
      ...(allowQuery ? { allowQuery } : {}),
      requestFilter: providerRequestFilter({
        dialect,
        ...capture,
        ...(o.profile ? { profile: o.profile } : {}),
        ...(o.latch ? { latch: o.latch } : {}),
      }),
      ...(o.responseGate ? { responseGate: o.responseGate } : {}),
      ...(o.observe ? { observe: o.observe } : {}),
      headers,
      bearer,
      // an endpoint of this workstation (a local model) may be loopback or private; an organization's never is by default
      ...(cred.provider !== 'openai-compatible'
        ? {}
        : cred.source === 'org'
          ? { orgSourced: true }
          : { allowPrivateUpstream: true }),
    },
    // opencode takes the bearer as its provider key in its inline config, never from the environment
    env: {},
  };
}

/**
 * GWP-521: the Bedrock route. Only the two invoke paths of the session's model (its id as is and %-encoded) under the
 * endpoint (count-tokens is not
 * forwarded: its body wraps the request in a string the filter would have to unwrap, and Claude Code estimates locally), the
 * Bedrock dialect of the request filter, and the signer added last. The box skips its own Bedrock auth (in both modes) and
 * sends the session's bearer in the one header `BEDROCK_BOX_AUTH` names (GWP-560: `x-api-key` through
 * `ANTHROPIC_CUSTOM_HEADERS`, or `authorization: Bearer` through `ANTHROPIC_AUTH_TOKEN`); the route admits only that header.
 * The box gets the region and no credential.
 */
function bedrockProxyPlan(
  cred: Extract<ModelCredential, { kind: 'bedrock' }>,
  nonce: string,
  o: ModelRouteOptions,
): ModelProxyPlan {
  if (!/^[a-z0-9-]+$/.test(cred.region)) throw new Error('the Bedrock credential has no valid region');
  const upstream = (cred.baseUrl?.trim() || `https://bedrock-runtime.${cred.region}.amazonaws.com`).replace(
    /\/+$/,
    '',
  );
  let base: URL;
  try {
    base = new URL(upstream);
  } catch {
    throw new Error('the Bedrock endpoint has no valid address');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new Error('the Bedrock endpoint must be http or https');
  const basePath = base.pathname.replace(/\/+$/, '');
  // the session's model id as is and %-encoded (':' -> %3A): Claude Code 2.1.332 sends the colon as is (seen on devbox,
  // GWP-560); the signer encodes whichever form goes upstream, so both sign right
  const ids = [...new Set([cred.model, encodeURIComponent(cred.model)])];
  const bearer = `sk-ant-br-box-${nonce}`;
  const auth = o.bedrockAuth ?? BEDROCK_BOX_AUTH;
  // GWP-561: a renewing source drops its keys when AWS says they expired (a 401, or a 403 ExpiredToken*), so the next request
  // fetches; the session's observer is called as before (a ledger instance: its methods are called on it, never copied off it)
  const renewing = cred.renewing;
  const inner = o.observe;
  const observe: RouteObserver | undefined = renewing
    ? {
        request: (body, path) => inner?.request?.(body, path),
        response: (status, headers) => {
          const kind = headers['x-amzn-errortype'];
          const errType = Array.isArray(kind) ? (kind[0] ?? '') : (kind ?? '');
          if (status === 401 || (status === 403 && /^ExpiredToken/i.test(errType))) renewing.invalidate();
          return inner?.response?.(status, headers);
        },
      }
    : inner;
  return {
    bearer,
    route: {
      prefix: BEDROCK_MODEL_ROUTE,
      upstream,
      allowPaths: ids.flatMap((m) => [
        `${basePath}/model/${m}/invoke`,
        `${basePath}/model/${m}/invoke-with-response-stream`,
      ]),
      requestFilter: anthropicRequestFilter({
        serverTools: o.serverTools ?? 'none',
        dialect: 'bedrock',
        ...(o.capture ? { capture: o.capture } : {}),
      }),
      ...(observe ? { observe } : {}),
      headers: {},
      bearer,
      bearerHeader: auth === 'bearer' ? 'authorization' : 'x-api-key',
      signRequest: bedrockRouteSigner(cred),
      // the AWS host is public https; a workstation's own endpoint may be private, an organization's may not
      ...(cred.source === 'org' ? { orgSourced: true } : cred.baseUrl ? { allowPrivateUpstream: true } : {}),
    },
    env: {
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      AWS_REGION: cred.region,
      AWS_EC2_METADATA_DISABLED: 'true',
      // the route admits only this session's bearer, in one header; skip-auth stays set in both modes (without it Claude
      // Code removes an Authorization header), and no AWS_* credential name is ever used for it
      ...(auth === 'bearer'
        ? { ANTHROPIC_AUTH_TOKEN: bearer }
        : { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${bearer}` }),
    },
    baseUrlEnv: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL'],
  };
}

/**
 * GWP-522: the Vertex AI route. Only the two generate paths of the session's model (its id as is and %-encoded, as `@` may
 * come either way) and the count-tokens path, in the session's project and region, under the endpoint; the Vertex dialect of
 * the request filter; the access token added per request outside the box, minted again before it expires (an upstream 401
 * drops it, so the next request mints). The box skips its own Google auth and gets the project, the region and its bearer.
 */
function vertexProxyPlan(
  cred: Extract<ModelCredential, { kind: 'vertex' }>,
  nonce: string,
  o: ModelRouteOptions,
): ModelProxyPlan {
  if (!/^[a-z0-9-]+$/.test(cred.projectId)) throw new Error('the Vertex AI credential has no valid project');
  if (!/^[a-z0-9-]+$/.test(cred.region)) throw new Error('the Vertex AI credential has no valid region');
  const upstream = vertexUpstream(cred.region, cred.baseUrl);
  let base: URL;
  try {
    base = new URL(upstream);
  } catch {
    throw new Error('the Vertex AI endpoint has no valid address');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new Error('the Vertex AI endpoint must be http or https');
  const basePath = base.pathname.replace(/\/+$/, '');
  const models = `${basePath}/projects/${cred.projectId}/locations/${cred.region}/publishers/anthropic/models`;
  const ids = [...new Set([cred.model, encodeURIComponent(cred.model)])];
  const bearer = `sk-ant-vx-box-${nonce}`;
  // the session's observer (a ledger instance: its methods are called on it, never copied off it)
  const inner = o.observe;
  const observe: RouteObserver = {
    request: (body, path) => inner?.request?.(body, path),
    response: (status, headers) => {
      if (status === 401) cred.tokens.invalidate();
      return inner?.response?.(status, headers);
    },
  };
  return {
    bearer,
    route: {
      prefix: VERTEX_MODEL_ROUTE,
      upstream,
      allowPaths: [
        ...ids.flatMap((m) => [`${models}/${m}:rawPredict`, `${models}/${m}:streamRawPredict`]),
        `${models}/count-tokens:rawPredict`,
      ],
      requestFilter: anthropicRequestFilter({
        serverTools: o.serverTools ?? 'none',
        dialect: 'vertex',
        ...(o.capture ? { capture: o.capture } : {}),
      }),
      observe,
      headers: {},
      bearer,
      dynamicHeaders: async () => {
        try {
          return { authorization: `Bearer ${await cred.tokens.token()}` };
        } catch (err) {
          throw new RouteCredentialError(
            err instanceof GoogleTokenError
              ? `Vertex AI access token: ${err.message}`
              : 'Vertex AI access token could not be minted',
          );
        }
      },
      // the Google host is public https; a workstation's own endpoint may be private, an organization's may not
      ...(cred.source === 'org' ? { orgSourced: true } : cred.baseUrl ? { allowPrivateUpstream: true } : {}),
    },
    env: {
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: cred.projectId,
      CLOUD_ML_REGION: cred.region,
      // the route admits only this session's bearer; Google auth is skipped, so the box sends it as a custom header (the way
      // proven on Bedrock) and as the gateway token
      ANTHROPIC_AUTH_TOKEN: bearer,
      ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${bearer}`,
      // stay on the pinned model: another model's path is not allowed
      CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
    },
    baseUrlEnv: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL'],
  };
}

/** The environment every boxed Claude Code gets on top of its session's: the model through the proxy, nothing else. */
export function boxedClaudeEnv(plan: ModelProxyPlan, bridgePort: number): Record<string, string> {
  const url = `http://127.0.0.1:${bridgePort}${plan.route.prefix}`;
  const urls: Record<string, string> = {};
  for (const k of plan.baseUrlEnv ?? ['ANTHROPIC_BASE_URL']) urls[k] = url;
  return {
    ...plan.env,
    ...urls,
    // spike (day 1, Claude Code 2.1.331): with this set it calls only the base URL; otherwise api.anthropic.com too
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // runner-bare-bin (B1): features switched off so every request fits the route's fixed allowlist; both only remove betas and
    // fields (tool search with `defer_loading`, per-turn and mid-conversation controls), never add any
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
  };
}

export interface BoxPlanInput {
  level: BoxLevel;
  /** The request's own folder (cwd, scratch root): writable. */
  requestDir: string;
  /** `config/<level>/<request>`: writable; HOME is inside it. */
  configDir: string;
  /** The request's private tmp: writable. */
  tmp: string;
  /** The runner's `bin/` and the `aom` script's folder. */
  aomReadPaths: string[];
  /**
   * devops-box-access: the runner's own read-only plumbing (the guard's folder, the Docker gatekeeper's folder, a scratch
   * clone's protected git files), bound right after `aomReadPaths`; never one of the session's working directories.
   */
  plumbingReadPaths?: string[];
  /** The CLI's binary, Claude Code's or another runtime's (its install is read-only in the box). */
  claudeBin: string;
  /** Another runtime's install folders beside its binary's (read-only), e.g. opencode's npm package. */
  cliInstallDirs?: string[];
  /** Toolchain folders agents may read. */
  toolchainReadDirs: string[];
  /** The project's clones (read-only, secret files masked). */
  cloneDirs: string[];
  /** The runner's IPC socket (`aom`). */
  ipcSocket?: string;
  /** Outer box only. */
  outer?: {
    devopsTools: string;
    cardWorktrees: string;
    realHome: string;
    /** GWP-566: release prep: no devops-tools write, no ~/.ssh or ~/.gitconfig (no git credentials in the box). */
    releasePrep?: true;
    /**
     * GWP-600: a woken CEO shift's read box: no git credentials, no devops-tools write and no card worktrees folder (it holds
     * every organization's worktrees); only the batch's project clones (`cloneDirs`, read-only, secrets masked).
     */
    ceoRead?: true;
  };
  fdBinds?: Array<{ fdIndex: number; real: string; writable: boolean }>;
}

const realDir = (p: string): string | null => {
  try {
    return dirname(realpathSync(p));
  } catch {
    return null;
  }
};

/**
 * The mount plan of a box (the harness sandbox input without the proxy socket and bridge). runner-bare-bin: `claudeBin` is the
 * checked real path from `lookupBin`; a bare or relative name throws (it used to resolve against the cwd, so a file named
 * `claude` there would have had its folder bound).
 */
export function boxSandbox(i: BoxPlanInput): HarnessLaunch['sandbox'] {
  if (!isAbsolute(i.claudeBin))
    throw new Error(`the box needs the checked absolute path of Claude Code, not "${i.claudeBin}"`);
  const node = realDir(process.execPath);
  const claude = realDir(i.claudeBin);
  const ro = [
    ...i.aomReadPaths,
    ...(i.plumbingReadPaths ?? []),
    ...(claude ? [claude] : []),
    ...(i.cliInstallDirs ?? []),
    ...(node && !node.startsWith('/usr/') ? [node] : []),
    ...i.toolchainReadDirs,
  ];
  const fence = [
    ...new Set((i.fdBinds ?? []).filter((f) => f.writable).flatMap((f) => folderRefFence(f.real))),
  ];
  if (i.outer) {
    if (!i.outer.ceoRead) ro.push(i.outer.cardWorktrees);
    for (const f of outerCredentials(i.outer)) if (existsSync(f)) ro.push(f);
  }
  return {
    cwd: i.requestDir,
    readOnlyCwd: false,
    home: join(i.configDir, 'home'),
    scratch: i.requestDir,
    tmp: i.tmp,
    writable: [i.configDir, ...outerToolsWrite(i.outer)],
    readonly: [...new Set(ro)],
    readDirs: i.cloneDirs,
    gitDirs: [],
    mayCommit: false,
    ...(i.ipcSocket ? { ipcSocket: i.ipcSocket } : {}),
    devopsBox: true,
    ...(i.fdBinds?.length ? { fdBinds: i.fdBinds } : {}),
    // gate-fixes-2 Rework 1 (S7 for S13): a clone inside a writable folder keeps its refs fenced like a card worktree's
    ...(fence.length ? { fdFence: fence } : {}),
  };
}

type BoxPlan = HarnessLaunch['sandbox'];

/** The outer box's git credentials (`~/.ssh`, `~/.gitconfig`), bound read-only for git itself; none for release prep. */
const outerCredentials = (o: BoxPlanInput['outer']): string[] =>
  o && !o.releasePrep && !o.ceoRead ? ['.ssh', '.gitconfig'].map((f) => join(o.realHome, f)) : [];

/** The outer box's writable devops-tools folder; none for release prep or the CEO read box. */
const outerToolsWrite = (o: BoxPlanInput['outer']): string[] =>
  o && !o.releasePrep && !o.ceoRead ? [o.devopsTools] : [];

const insideDir = (parent: string, child: string): boolean => {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(`${p}/`);
};

/**
 * devops-box-access: every folder the built plan really shows in the box (Linux): the `bind` and `ro-bind` destinations of its
 * mounts (masks are not folders it shows), the system binds, and the folders bound by fd. The same source as the argv.
 */
export function boundDirsOf(plan: BoxPlan): string[] {
  const out = new Set<string>();
  for (const m of harnessMounts(plan))
    if (m.kind === 'bind' || m.kind === 'ro-bind') out.add(resolve(m.dest));
  for (const d of systemRoBinds()) out.add(d);
  for (const f of plan.fdBinds ?? []) out.add(resolve(f.real));
  return [...out];
}

export interface BoxWorkDirs {
  /** Claude Code's `additionalDirectories`: the folders the box shows, the request folder (its cwd) aside. */
  dirs: string[];
  /** The read-only ones that hold no writable folder: they get `Edit` denies. */
  readOnly: string[];
  /** Git credentials the outer box binds for git itself: Claude's own tools are denied on them. */
  credentials: string[];
}

/**
 * devops-box-access (blocker 4): the working directories of a boxed DevOps session, read from the same plan input the box is
 * built from and kept only where `isBound` says the built plan really shows them. Claude Code (2.1.332) asks before a checked
 * shell command reads a path outside its working directories, and `dontAsk` turns that into a denial; the box is the boundary,
 * so the session gets exactly what the box shows it.
 * - writable: the config dir's home, the tmp, the outer box's devops-tools, writable fd binds;
 * - read-only: `system` (Linux `systemRoBinds()`, macOS `MAC_SYSTEM_READ`), the toolchains, the clones, the outer box's card
 *   worktrees, read-only fd binds;
 * - dropped: anything inside the request folder (the cwd), anything not bound, duplicates;
 * - never listed: the config dir itself, the runner's bin and `aom`, the plumbing, Claude's and Node's installs, sockets.
 */
export function boxWorkDirs(
  i: BoxPlanInput,
  isBound: (p: string) => boolean,
  system: readonly string[],
): BoxWorkDirs {
  const writableIn = [
    join(i.configDir, 'home'),
    i.tmp,
    ...outerToolsWrite(i.outer),
    ...(i.fdBinds ?? []).filter((f) => f.writable).map((f) => f.real),
  ];
  const readOnlyIn = [
    ...system,
    ...i.toolchainReadDirs,
    ...i.cloneDirs,
    ...(i.outer && !i.outer.ceoRead ? [i.outer.cardWorktrees] : []),
    ...(i.fdBinds ?? []).filter((f) => !f.writable).map((f) => f.real),
  ];
  const keep = (list: string[]): string[] => [
    ...new Set(list.map((p) => resolve(p)).filter((p) => !insideDir(i.requestDir, p) && isBound(p))),
  ];
  const writable = keep(writableIn);
  const readOnly = keep(readOnlyIn).filter((p) => !writable.includes(p));
  // every folder any box process may write: an Edit deny must never cover one of them
  const allWritable = [i.requestDir, i.configDir, ...writable];
  return {
    dirs: [...new Set([...writable, ...readOnly])],
    readOnly: readOnly.filter((p) => !allWritable.some((w) => insideDir(p, w))),
    credentials: outerCredentials(i.outer),
  };
}
