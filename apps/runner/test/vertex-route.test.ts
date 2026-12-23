import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { backendProcessEnv } from '../src/adapters/claude-backend.ts';
import { boxedModelEnv, ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  boxedClaudeEnv,
  isModelApiHost,
  type ModelCredential,
  modelProxyPlan,
  VERTEX_MODEL_ROUTE,
  vertexModelCredential,
  vertexUpstream,
} from '../src/box/launch.ts';
import {
  anthropicRequestFilter,
  listsAgainstNever,
  VERTEX_ANTHROPIC_VERSION,
} from '../src/box/model-filter.ts';
import { ModelLedger } from '../src/box/model-ledger.ts';
import { strictParse } from '../src/box/strict-json.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import {
  CLOUD_PLATFORM_SCOPE,
  type FetchFn,
  GoogleTokenError,
  googleTokenSource,
  parseServiceAccount,
  serviceAccountFetch,
} from '../src/direct/google-sa.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';
import { redactSecrets } from '../src/secrets/redact.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-522: DevOps on Claude Code through Google Vertex AI. The box talks to the runner's Vertex route with a per-session
 * bearer; the runner mints the access token from the service account outside the box, refreshes it before it expires, and
 * adds it to each forwarded request. No Google credential is in the box's environment, arguments or files.
 */

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SENTINEL_KEY_ID = 'SENTINEL-KEY-ID-5e2a';
const SA_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'my-proj-1',
  private_key_id: SENTINEL_KEY_ID,
  private_key: PEM,
  client_email: 'sentinel-sa@my-proj-1.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
});
const SA = parseServiceAccount(SA_JSON);
if (!SA) throw new Error('test key');

const MODEL = 'claude-haiku-4-5@20251001';
const PROJECT = 'my-proj-1';
const REGION = 'us-east5';
const MODELS = `/projects/${PROJECT}/locations/${REGION}/publishers/anthropic/models`;
const BODY = `{"anthropic_version":"${VERTEX_ANTHROPIC_VERSION}","max_tokens":10,"stream":true,"messages":[{"role":"user","content":"hi"}]}`;
const parse = (s: string) => strictParse(Buffer.from(s), { maxDepth: 64, maxNodes: 100_000 });

const vertexConfig = (fields: Record<string, string>, source: 'org' | 'workstation' = 'workstation') =>
  ({ id: 'vertex', source, fields, models: [] }) as unknown as BackendConfig;

/** A fake Google token endpoint (as a fetch): each mint answers a new token; `fail` gives that status instead. */
function fakeTokens(o: { life?: number; fail?: () => number | undefined } = {}) {
  const minted: string[] = [];
  const bodies: string[] = [];
  const fetch: FetchFn = async (_url, init) => {
    bodies.push(String(init?.body ?? ''));
    const status = o.fail?.();
    if (status)
      return new Response('{"error":"invalid_grant","error_description":"SENTINEL-BODY"}', { status });
    const t = `SENTINEL-TOKEN-${minted.length + 1}`;
    minted.push(t);
    return Response.json({ access_token: t, expires_in: o.life ?? 3600, token_type: 'Bearer' });
  };
  return { fetch, minted, bodies };
}

describe('the Google token source (minted and refreshed in runner memory)', () => {
  it('mints with the cloud-platform scope and keeps the token until 5 minutes before it expires', async () => {
    let now = 1_000_000;
    const f = fakeTokens();
    const seen: Array<[string, string | undefined]> = [];
    const src = googleTokenSource(SA, f.fetch, {
      scope: CLOUD_PLATFORM_SCOPE,
      now: () => now,
      onToken: (t, old) => seen.push([t, old]),
    });
    expect(await src.token()).toBe('SENTINEL-TOKEN-1');
    const assertion = new URLSearchParams(f.bodies[0]).get('assertion') ?? '';
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString());
    expect(claims.scope).toBe(CLOUD_PLATFORM_SCOPE);
    now += 54 * 60_000;
    expect(await src.token()).toBe('SENTINEL-TOKEN-1');
    now += 2 * 60_000; // 56 minutes: inside the 5-minute margin
    expect(await src.token()).toBe('SENTINEL-TOKEN-2');
    expect(f.minted).toHaveLength(2);
    expect(seen).toEqual([
      ['SENTINEL-TOKEN-1', undefined],
      ['SENTINEL-TOKEN-2', 'SENTINEL-TOKEN-1'],
    ]);
  });

  it('shares one mint between concurrent callers, and mints again after invalidate (an upstream 401)', async () => {
    const f = fakeTokens();
    const src = googleTokenSource(SA, f.fetch, { scope: CLOUD_PLATFORM_SCOPE });
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => src.token()));
    expect(new Set(all)).toEqual(new Set(['SENTINEL-TOKEN-1']));
    expect(f.minted).toHaveLength(1);
    src.invalidate();
    expect(await src.token()).toBe('SENTINEL-TOKEN-2');
  });

  it('fails with a fixed text that holds no key, assertion, body or token; a failed mint is retried', async () => {
    let status: number | undefined = 400;
    const f = fakeTokens({ fail: () => status });
    const src = googleTokenSource(SA, f.fetch, { scope: CLOUD_PLATFORM_SCOPE });
    const err = await src.token().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleTokenError);
    expect((err as Error).message).toBe('Google refused the service account (400)');
    status = undefined;
    expect(await src.token()).toBe('SENTINEL-TOKEN-1');
    const bad = googleTokenSource({ ...SA, private_key: 'not a key' }, f.fetch, {
      scope: CLOUD_PLATFORM_SCOPE,
    });
    await expect(bad.token()).rejects.toThrow('the service account key could not sign the request');
    const elsewhere = googleTokenSource({ ...SA, token_uri: 'https://evil.example/token' }, f.fetch, {
      scope: CLOUD_PLATFORM_SCOPE,
    });
    await expect(elsewhere.token()).rejects.toThrow(/not Google/);
    const empty = googleTokenSource(SA, async () => Response.json({}), { scope: CLOUD_PLATFORM_SCOPE });
    await expect(empty.token()).rejects.toThrow('Google returned no access token');
  });

  it('the Gemini fetch wrapper keeps its scope and its one-minute margin', async () => {
    let now = 0;
    const f = fakeTokens();
    const calls: string[] = [];
    const base: FetchFn = async (url, init) => {
      if (url.includes('oauth2')) return f.fetch(url, init);
      calls.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response('ok');
    };
    const wrapped = serviceAccountFetch(SA, base, { now: () => now });
    await wrapped('https://generativelanguage.googleapis.com/x');
    now += 58 * 60_000;
    await wrapped('https://generativelanguage.googleapis.com/x');
    now += 90_000;
    await wrapped('https://generativelanguage.googleapis.com/x');
    expect(calls).toEqual(['Bearer SENTINEL-TOKEN-1', 'Bearer SENTINEL-TOKEN-1', 'Bearer SENTINEL-TOKEN-2']);
    const claims = JSON.parse(
      Buffer.from(
        new URLSearchParams(f.bodies[0]).get('assertion')?.split('.')[1] ?? '',
        'base64url',
      ).toString(),
    );
    expect(claims.scope).toBe('https://www.googleapis.com/auth/generative-language');
  });
});

describe('the Vertex route plan', () => {
  const cred = (over: Partial<Extract<ModelCredential, { kind: 'vertex' }>> = {}) => ({
    ...vertexModelCredential(
      vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON }),
      MODEL,
      fakeTokens().fetch,
    ),
    ...over,
  });

  it('names the host of each region as Claude Code does, or the backend endpoint', () => {
    expect(vertexUpstream('global')).toBe('https://aiplatform.googleapis.com/v1');
    expect(vertexUpstream('')).toBe('https://aiplatform.googleapis.com/v1');
    expect(vertexUpstream('us')).toBe('https://aiplatform.us.rep.googleapis.com/v1');
    expect(vertexUpstream('eu')).toBe('https://aiplatform.eu.rep.googleapis.com/v1');
    expect(vertexUpstream('us-east5')).toBe('https://us-east5-aiplatform.googleapis.com/v1');
    expect(vertexUpstream('us-east5', 'http://10.0.0.5:8080/v1/')).toBe('http://10.0.0.5:8080/v1');
    expect(isModelApiHost('aiplatform.eu.rep.googleapis.com')).toBe(true);
    expect(isModelApiHost('us-east5-aiplatform.googleapis.com')).toBe(true);
  });

  it('limits the route to the pinned model in the session project and region, and gives the box no credential', () => {
    const plan = modelProxyPlan(cred());
    expect(plan.route.prefix).toBe(VERTEX_MODEL_ROUTE);
    expect(plan.route.upstream).toBe('https://us-east5-aiplatform.googleapis.com/v1');
    const enc = encodeURIComponent(MODEL);
    expect(plan.route.allowPaths).toEqual([
      `/v1${MODELS}/${MODEL}:rawPredict`,
      `/v1${MODELS}/${MODEL}:streamRawPredict`,
      `/v1${MODELS}/${enc}:rawPredict`,
      `/v1${MODELS}/${enc}:streamRawPredict`,
      `/v1${MODELS}/count-tokens:rawPredict`,
    ]);
    expect(plan.route.headers).toEqual({});
    expect(plan.route.dynamicHeaders).toBeTypeOf('function');
    expect(plan.route.signRequest).toBeUndefined();
    expect(plan.route.allowPrivateUpstream).toBeUndefined();
    expect(plan.bearer).toMatch(/^sk-ant-vx-box-/);
    const env = boxedClaudeEnv(plan, 3128);
    expect(env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: PROJECT,
      CLOUD_ML_REGION: REGION,
      ANTHROPIC_AUTH_TOKEN: plan.bearer,
      ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${plan.bearer}`,
      CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:3128${VERTEX_MODEL_ROUTE}`,
      ANTHROPIC_VERTEX_BASE_URL: `http://127.0.0.1:3128${VERTEX_MODEL_ROUTE}`,
    });
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(JSON.stringify(env)).not.toMatch(/SENTINEL|PRIVATE KEY/);
  });

  it("a workstation's own endpoint may be private; an organization's is checked as an org endpoint", () => {
    expect(modelProxyPlan(cred({ baseUrl: 'http://10.0.0.5:8080/v1' })).route.allowPrivateUpstream).toBe(
      true,
    );
    const org = modelProxyPlan(cred({ source: 'org' }));
    expect(org.route.orgSourced).toBe(true);
    expect(org.route.allowPrivateUpstream).toBeUndefined();
  });

  it('refuses a key that is not a service account key, and a project or region that is not a plain name, without key text', () => {
    const f = fakeTokens().fetch;
    expect(() =>
      vertexModelCredential(vertexConfig({ projectId: PROJECT, serviceAccountJson: '{"x":1}' }), MODEL, f),
    ).toThrow('the Vertex AI service account key cannot be used (it is not a service account key)');
    expect(() =>
      vertexModelCredential(vertexConfig({ projectId: 'p/../x', serviceAccountJson: SA_JSON }), MODEL, f),
    ).toThrow(/no valid project/);
    expect(() =>
      vertexModelCredential(
        vertexConfig({ projectId: PROJECT, region: 'us/x', serviceAccountJson: SA_JSON }),
        MODEL,
        f,
      ),
    ).toThrow(/no valid region/);
    expect(
      vertexModelCredential(vertexConfig({ projectId: PROJECT, serviceAccountJson: SA_JSON }), MODEL, f)
        .region,
    ).toBe('global');
    expect(() => modelProxyPlan(cred({ baseUrl: 'file:///etc/passwd' }))).toThrow(/http or https/);
  });

  it('the subscription and gateway routes are unchanged (no Vertex variable, no async credential)', () => {
    const sub = modelProxyPlan({ kind: 'oauth_token', token: 'oat-REAL' });
    expect(sub.baseUrlEnv).toBeUndefined();
    expect(sub.route.dynamicHeaders).toBeUndefined();
    expect(boxedModelEnv({ PATH: '/usr/bin' }, sub, 3128)).toEqual({
      PATH: '/usr/bin',
      ...boxedClaudeEnv(sub, 3128),
    });
    const gw = modelProxyPlan({
      kind: 'gateway',
      baseUrl: 'http://127.0.0.1:4000',
      token: 'gw',
      authStyle: 'bearer',
      source: 'workstation',
    });
    expect(gw.env).toEqual({ ANTHROPIC_AUTH_TOKEN: gw.bearer });
    expect(boxedClaudeEnv(gw, 3128).ANTHROPIC_VERTEX_BASE_URL).toBeUndefined();
    expect(boxedClaudeEnv(gw, 3128).CLAUDE_CODE_USE_VERTEX).toBeUndefined();
  });
});

describe('the Vertex dialect of the request filter', () => {
  const filter = anthropicRequestFilter({ serverTools: 'none', dialect: 'vertex' });

  it('forwards a Vertex body with its version, stream in the body and the betas in the header', () => {
    const r = filter(parse(BODY), { 'anthropic-beta': 'claude-code-20250219', 'user-agent': 'claude-cli' });
    if ('refuse' in r) throw new Error(r.refuse);
    expect(r.body).toEqual(parse(BODY));
    expect(r.headers['anthropic-beta']).toBe('claude-code-20250219');
  });

  it('takes a count-tokens body (it keeps model); refuses another version and the never-list', () => {
    expect(
      filter(
        parse(`{"anthropic_version":"${VERTEX_ANTHROPIC_VERSION}","model":"${MODEL}","messages":[]}`),
        {},
      ),
    ).not.toHaveProperty('refuse');
    expect(filter(parse('{"anthropic_version":"bedrock-2023-05-31","messages":[]}'), {})).toEqual({
      refuse: `"anthropic_version" must be ${VERTEX_ANTHROPIC_VERSION}`,
    });
    expect(
      filter(parse(`{"anthropic_version":"${VERTEX_ANTHROPIC_VERSION}","mcp_servers":[],"messages":[]}`), {}),
    ).toEqual({ refuse: '"mcp_servers" is never allowed from a box' });
    // the Anthropic dialect still refuses the key; the Bedrock dialect its own version only
    expect(anthropicRequestFilter({ serverTools: 'none' })(parse(BODY), {})).toHaveProperty('refuse');
    expect(
      anthropicRequestFilter({ serverTools: 'none', dialect: 'bedrock' })(
        parse(`{"anthropic_version":"${VERTEX_ANTHROPIC_VERSION}","max_tokens":1,"messages":[]}`),
        {},
      ),
    ).toHaveProperty('refuse');
    expect(listsAgainstNever()).toEqual([]);
  });
});

describe('the guard: no Google credential in a Vertex box (AC 2)', () => {
  it('the box environment holds no key, token, key file or credential variable, also when the runner had them', async () => {
    const cfg = vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON });
    const c = vertexModelCredential(cfg, MODEL, fakeTokens().fetch);
    const token = await c.tokens.token();
    const plan = modelProxyPlan(c);
    // a boxed session's backend env: no key file was written, so no GOOGLE_APPLICATION_CREDENTIALS
    const bk = { env: backendProcessEnv(cfg, MODEL) };
    expect(bk.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    const cmdEnv = {
      PATH: '/usr/bin',
      GOOGLE_APPLICATION_CREDENTIALS: '/secrets/vertex-x.json',
      CLOUDSDK_AUTH_ACCESS_TOKEN: token,
      GOOGLE_OAUTH_ACCESS_TOKEN: token,
      ANTHROPIC_API_KEY: 'sk-ant-REAL',
    };
    const env = boxedModelEnv(cmdEnv, plan, 3128, bk);
    const text = JSON.stringify(env);
    for (const v of [token, SENTINEL_KEY_ID, 'PRIVATE KEY', 'sentinel-sa@', '/secrets/'])
      expect(text).not.toContain(v);
    expect(Object.keys(env).filter((k) => /^(GOOGLE_|CLOUDSDK_|GCLOUD_)/.test(k))).toEqual([]);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_MODEL).toBe(MODEL);
    expect(env.CLAUDE_CODE_SKIP_VERTEX_AUTH).toBe('1');
    // the route's fixed parts hold no key or token: the token is added per request
    expect(JSON.stringify({ ...plan.route, observe: undefined })).not.toMatch(/SENTINEL|PRIVATE KEY/);
    // every minted token is registered for redaction
    expect(redactSecrets(`token ${token}`)).not.toContain(token);
  });
});

/** A fake Vertex on this workstation: SSE for streamRawPredict, JSON for rawPredict; `status` overrides once. */
async function fakeVertex(): Promise<{
  url: string;
  seen: Array<{ url: string; headers: IncomingHttpHeaders; body: string }>;
  next: { status?: number };
}> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders; body: string }> = [];
  const next: { status?: number } = {};
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: b });
      if (next.status) {
        const st = next.status;
        next.status = undefined;
        res.writeHead(st, { 'content-type': 'application/json' });
        res.end('{"error":{"code":401}}');
        return;
      }
      if (req.url?.endsWith(':streamRawPredict')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(SSE.subarray(0, 40));
        res.end(SSE.subarray(40));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        '{"type":"message","id":"m1","model":"x","content":[],"usage":{"input_tokens":3,"output_tokens":4}}',
      );
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}/v1`, seen, next };
}

const SSE = Buffer.from(
  [
    'event: message_start',
    `data: {"type":"message_start","message":{"id":"m","model":"${MODEL}","usage":{"input_tokens":11,"output_tokens":1}}}`,
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"output_tokens":7}}',
    '',
    '',
  ].join('\n'),
);

async function boxProxy(route: ReturnType<typeof modelProxyPlan>['route'], port: number) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-vx-'));
  const socketPath = join(dir, 'p.sock');
  const proxy = await startEgressProxy({
    socketPath,
    allowedHosts: [],
    routeHosts: ['127.0.0.1'],
    routes: [route],
    allowPrivate: false,
    allowedPorts: [port, 443],
    refuseHost: isModelApiHost,
  });
  const call = (
    path: string,
    auth: Record<string, string>,
    body = BODY,
  ): Promise<{ status: number; bytes: Buffer }> =>
    new Promise((resolve) => {
      const req = httpRequest(
        { socketPath, path, method: 'POST', headers: { ...auth, 'content-type': 'application/json' } },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes: Buffer.concat(parts) }));
        },
      );
      req.on('error', () => resolve({ status: -1, bytes: Buffer.alloc(0) }));
      req.end(body);
    });
  return { proxy, call };
}

describe('the Vertex route in the egress proxy (a fake Vertex and token endpoint on this workstation)', () => {
  it('forwards with the minted token, refuses the rest, passes a stream back unchanged, and a 401 forces a new token', async () => {
    const up = await fakeVertex();
    const f = fakeTokens();
    const ledger = new ModelLedger({ audit: () => {} });
    const c = vertexModelCredential(
      vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON, baseUrl: up.url }),
      MODEL,
      f.fetch,
    );
    const plan = modelProxyPlan(c, undefined, { observe: ledger.observer() });
    const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
    const bearer = { authorization: `Bearer ${plan.bearer}` };
    // Claude Code sends <base URL>/projects/... (the upstream base already ends in /v1)
    const stream = `${VERTEX_MODEL_ROUTE}${MODELS}/${MODEL}:streamRawPredict`;
    try {
      const s = await call(stream, bearer);
      expect(s.status).toBe(200);
      expect(s.bytes.equals(SSE)).toBe(true);
      expect(up.seen[0]?.url).toBe(`/v1${MODELS}/${MODEL}:streamRawPredict`);
      expect(up.seen[0]?.headers.authorization).toBe('Bearer SENTINEL-TOKEN-1');
      expect(up.seen[0]?.headers['x-api-key']).toBeUndefined();
      expect(up.seen[0]?.body).toBe(BODY);
      expect(ledger.usage()).toMatchObject({ inputTokens: 11, outputTokens: 7 });
      // the x-api-key form of the bearer, the %-encoded model id, the JSON path
      const enc = `${VERTEX_MODEL_ROUTE}${MODELS}/${encodeURIComponent(MODEL)}:rawPredict`;
      expect((await call(enc, { 'x-api-key': plan.bearer })).status).toBe(200);
      // not this session's bearer, another model, another project: nothing forwarded
      expect((await call(stream, { authorization: 'Bearer guess' })).status).toBe(401);
      expect((await call(`${VERTEX_MODEL_ROUTE}${MODELS}/claude-opus-5-5:rawPredict`, bearer)).status).toBe(
        403,
      );
      expect(
        (
          await call(
            `${VERTEX_MODEL_ROUTE}/projects/other/locations/${REGION}/publishers/anthropic/models/${MODEL}:rawPredict`,
            bearer,
          )
        ).status,
      ).toBe(403);
      expect(up.seen).toHaveLength(2);
      expect(f.minted).toHaveLength(1);
      // the upstream refuses the token (401): it is dropped, the next request mints a new one
      up.next.status = 401;
      expect((await call(stream, bearer)).status).toBe(401);
      expect((await call(stream, bearer)).status).toBe(200);
      expect(up.seen.at(-1)?.headers.authorization).toBe('Bearer SENTINEL-TOKEN-2');
    } finally {
      await proxy.close();
    }
  });

  it('a refresh failure is a model-route error (502) that names the reason and holds no credential', async () => {
    const up = await fakeVertex();
    let fail: number | undefined;
    const f = fakeTokens({ fail: () => fail });
    let now = 0;
    const c = vertexModelCredential(
      vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON, baseUrl: up.url }),
      MODEL,
      f.fetch,
      { now: () => now },
    );
    const plan = modelProxyPlan(c);
    const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
    const path = `${VERTEX_MODEL_ROUTE}${MODELS}/${MODEL}:rawPredict`;
    try {
      expect((await call(path, { 'x-api-key': plan.bearer })).status).toBe(200);
      now += 60 * 60_000;
      fail = 400;
      const r = await call(path, { 'x-api-key': plan.bearer });
      expect(r.status).toBe(502);
      const text = r.bytes.toString();
      expect(text).toBe(
        "the runner's model route could not get the model credential: Vertex AI access token: Google refused the service account (400)",
      );
      expect(text).not.toMatch(/SENTINEL|PRIVATE KEY|invalid_grant/);
      expect(up.seen).toHaveLength(1);
      fail = undefined;
      expect((await call(path, { 'x-api-key': plan.bearer })).status).toBe(200);
    } finally {
      await proxy.close();
    }
  });

  it('a long job (AC 4): requests across several token lifetimes all succeed on one route, renewed 5 minutes before expiry', async () => {
    const up = await fakeVertex();
    const f = fakeTokens();
    let now = 0;
    const c = vertexModelCredential(
      vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON, baseUrl: up.url }),
      MODEL,
      f.fetch,
      { now: () => now },
    );
    await c.tokens.token(); // the mint before launch
    const plan = modelProxyPlan(c);
    const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
    const path = `${VERTEX_MODEL_ROUTE}${MODELS}/${MODEL}:streamRawPredict`;
    try {
      const used: string[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await call(path, { 'x-api-key': plan.bearer });
        expect(r.status).toBe(200);
        used.push(String(up.seen.at(-1)?.headers.authorization));
        now += 50 * 60_000;
      }
      // tokens last 60 minutes and are renewed from minute 55: at 0 and 50 the first token,
      // at 100 a new one (valid to 160) that also serves 150, at 200 the third
      expect(used).toEqual([
        'Bearer SENTINEL-TOKEN-1',
        'Bearer SENTINEL-TOKEN-1',
        'Bearer SENTINEL-TOKEN-2',
        'Bearer SENTINEL-TOKEN-2',
        'Bearer SENTINEL-TOKEN-3',
      ]);
    } finally {
      await proxy.close();
    }
  });
});

describe('the adapter on Vertex (box credential, box probe, no key file)', () => {
  const make = (getBackend: () => BackendConfig | undefined, fetch: FetchFn = fakeTokens().fetch) => {
    const paths = runnerPaths(join(tmp('aom-vx-'), 'data'));
    const a = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin: '/usr/bin/true',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      paths,
      { home: '/home/owner', providers: { getBackend }, googleToken: { fetch } } as never,
    ) as unknown as {
      boxCredential(input: unknown, bk: unknown): ModelCredential;
      boxCredentialReady(input: unknown, bk: unknown): Promise<ModelCredential>;
      boxModelMissing(agent: unknown): string | null;
      backendSession(
        agent: unknown,
        ref: string,
        orgId?: string,
        account?: string,
        o?: { boxed?: boolean },
      ): {
        env: Record<string, string>;
        config: BackendConfig;
        cleanup: () => void;
      };
    };
    return { a, paths };
  };
  const cfg = vertexConfig({ projectId: PROJECT, region: REGION, serviceAccountJson: SA_JSON });
  const bk = { backend: 'vertex', model: MODEL, source: 'workstation', env: {}, config: cfg };

  it('builds the Vertex credential from the session config and mints once before launch', async () => {
    const f = fakeTokens();
    const { a } = make(() => cfg, f.fetch);
    const c = await a.boxCredentialReady({ orgId: 'o' }, bk);
    if (c.kind !== 'vertex') throw new Error(c.kind);
    expect(c).toMatchObject({ projectId: PROJECT, region: REGION, model: MODEL, source: 'workstation' });
    expect(f.minted).toHaveLength(1);
  });

  it('a key Google refuses fails the start closed, naming the reason and no credential', async () => {
    const f = fakeTokens({ fail: () => 403 });
    const { a } = make(() => cfg, f.fetch);
    const err = (await a.boxCredentialReady({}, bk).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(
      'could not start the DevOps box on Vertex AI: Google refused the service account (403)',
    );
  });

  it('the box probe takes Vertex when it is set up with a service account key, offline', () => {
    let minted = 0;
    const { a } = make(
      () => cfg,
      async () => {
        minted++;
        return Response.json({});
      },
    );
    expect(a.boxModelMissing({ model: `vertex:${MODEL}` })).toBeNull();
    expect(minted).toBe(0);
    expect(
      make(() => vertexConfig({ projectId: PROJECT, serviceAccountJson: '{}' })).a.boxModelMissing({
        model: `vertex:${MODEL}`,
      }),
    ).toBe('the Vertex AI service account key on this workstation cannot be used');
    expect(make(() => undefined).a.boxModelMissing({ model: `vertex:${MODEL}` })).toMatch(/not set up/);
  });

  it('a boxed Vertex session writes no key file; an unboxed one (other roles) still does', () => {
    const { a, paths } = make(() => cfg);
    const devops = { model: `vertex:${MODEL}`, roleKey: 'devops', isDevops: true };
    const vertexFiles = () => {
      try {
        return readdirSync(paths.secrets).filter((f) => f.startsWith('vertex-'));
      } catch {
        return [];
      }
    };
    const boxed = a.backendSession(devops, 'shift-1', undefined, undefined, { boxed: true });
    expect(vertexFiles()).toEqual([]);
    expect(boxed.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(JSON.stringify(boxed.env)).not.toMatch(/PRIVATE KEY|SENTINEL/);
    expect(boxed.config).toBe(cfg);
    boxed.cleanup();
    const other = a.backendSession({ model: `vertex:${MODEL}`, roleKey: 'builder' }, 'shift-2');
    expect(vertexFiles()).toHaveLength(1);
    expect(other.env.GOOGLE_APPLICATION_CREDENTIALS).toMatch(/vertex-shift-2-/);
    other.cleanup();
    expect(vertexFiles()).toEqual([]);
  });
});
