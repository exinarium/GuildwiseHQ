import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { backendProcessEnv } from '../src/adapters/claude-backend.ts';
import { boxedModelEnv, ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  BEDROCK_BOX_AUTH,
  BEDROCK_MODEL_ROUTE,
  type BedrockBoxAuth,
  type BedrockKeys,
  bedrockKeysOf,
  bedrockModelCredential,
  bedrockSigner,
  boxedClaudeEnv,
  isModelApiHost,
  type ModelCredential,
  modelProxyPlan,
} from '../src/box/launch.ts';
import {
  anthropicRequestFilter,
  BEDROCK_ANTHROPIC_VERSION,
  listsAgainstNever,
} from '../src/box/model-filter.ts';
import { ModelLedger } from '../src/box/model-ledger.ts';
import { strictParse } from '../src/box/strict-json.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';
import { signV4 } from '../src/storage/s3-sign.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-521: DevOps on Claude Code through Amazon Bedrock. The box talks to the runner's Bedrock route with a per-session bearer;
 * the route filters the request, signs it outside the box (AWS SigV4 or the Bedrock API key), and passes the answer back. No
 * AWS credential is in the box's environment, arguments or files.
 */

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const WIRE = '/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0';
/** GWP-560: the path as Claude Code 2.1.332 sends it (seen on devbox): the colon as is. */
const RAW = `/model/${MODEL}`;
const BODY =
  '{"anthropic_version":"bedrock-2023-05-31","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}';
const parse = (s: string) => strictParse(Buffer.from(s), { maxDepth: 64, maxNodes: 100_000 });
const AT = new Date('2015-08-30T12:36:00Z');
const PAIR = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };

const cred = (
  keys: () => BedrockKeys | null,
  over: Partial<Extract<ModelCredential, { kind: 'bedrock' }>> = {},
): Extract<ModelCredential, { kind: 'bedrock' }> => ({
  kind: 'bedrock',
  region: 'us-east-1',
  model: MODEL,
  source: 'workstation',
  keys,
  ...over,
});

const signAt = (keys: () => BedrockKeys | null) =>
  bedrockSigner(
    cred(keys),
    () => AT,
  )({
    method: 'POST',
    url: new URL(`https://bedrock-runtime.us-east-1.amazonaws.com${WIRE}/invoke`),
    body: Buffer.from(BODY),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
  });

const bedrockConfig = (fields: Record<string, string>, source: 'org' | 'workstation' = 'workstation') =>
  ({ id: 'bedrock', source, fields, models: [] }) as unknown as BackendConfig;

describe('the Bedrock signer (AWS SigV4, known answer)', () => {
  it('signs with the double-encoded canonical path, only host and x-amz-* signed', () => {
    const h = signAt(() => PAIR);
    expect(h).toEqual({
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/bedrock/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=3363f81ffb719ccb517e199593ee2ab101c4d8af5b0b63750de2eecfe66cb9c5',
      'x-amz-date': '20150830T123600Z',
      'x-amz-content-sha256': 'b656fa06254d7d3fb2f9a2995f5faaf841ad5f5b5d64bd8365758def3c70eee5',
    });
  });

  it('GWP-560: signs the raw-colon path (as Claude Code sends it) over that path encoded once, as AWS computes it', () => {
    const at = (path: string) =>
      bedrockSigner(
        cred(() => PAIR),
        () => AT,
      )({
        method: 'POST',
        url: new URL(`https://bedrock-runtime.us-east-1.amazonaws.com${path}`),
        body: Buffer.from(BODY),
        headers: {},
      });
    const expected = (canonicalPath: string) =>
      signV4({
        method: 'POST',
        host: 'bedrock-runtime.us-east-1.amazonaws.com',
        path: canonicalPath,
        payloadHash: createHash('sha256').update(BODY).digest('hex'),
        region: 'us-east-1',
        service: 'bedrock',
        ...PAIR,
        now: AT,
      }).authorization;
    const raw = at(`${RAW}/invoke`);
    expect(raw?.authorization).toBe(expected(`${WIRE}/invoke`));
    expect(at(`${WIRE}/invoke`)?.authorization).toBe(
      expected('/model/us.anthropic.claude-haiku-4-5-20251001-v1%253A0/invoke'),
    );
    // the two wire forms are different requests to AWS, so their signatures differ
    expect(raw?.authorization).not.toBe(signAt(() => PAIR)?.authorization);
  });

  it('adds and signs the session token of temporary credentials', () => {
    const h = signAt(() => ({ ...PAIR, sessionToken: 'SESSIONTOKENEXAMPLE' }));
    expect(h?.authorization).toContain(
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=3703bfde15f6eb6407b02eaaa913bce2b1c0229c86326c9a55127fb0fcf21d8e',
    );
    expect(h?.['x-amz-security-token']).toBe('SESSIONTOKENEXAMPLE');
  });

  it('sends a Bedrock API key as a bearer, with no x-amz-* header; no key material: null', () => {
    expect(signAt(() => ({ bearerToken: 'BEDROCK-KEY' }))).toEqual({ authorization: 'Bearer BEDROCK-KEY' });
    expect(signAt(() => null)).toBeNull();
  });

  it('reads the key material of a stored credential: the API key first, then the pair (with its session token)', () => {
    expect(
      bedrockKeysOf(bedrockConfig({ bearerToken: ' k ', accessKeyId: 'a', secretAccessKey: 's' })),
    ).toEqual({
      bearerToken: 'k',
    });
    expect(
      bedrockKeysOf(bedrockConfig({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' })),
    ).toEqual({
      accessKeyId: 'a',
      secretAccessKey: 's',
      sessionToken: 't',
    });
    expect(bedrockKeysOf(bedrockConfig({ accessKeyId: 'a' }))).toBeNull();
    expect(bedrockKeysOf(undefined)).toBeNull();
  });

  it('re-reads the credential on every request (AC 4): a key saved during the shift is used at once', () => {
    const saved: Array<Record<string, string> | undefined> = [
      { accessKeyId: 'AKID_A', secretAccessKey: 'sa' },
      undefined,
      { accessKeyId: 'AKID_B', secretAccessKey: 'sb', sessionToken: 'TOKEN_B' },
    ];
    let i = 0;
    const c = bedrockModelCredential(bedrockConfig({ region: 'eu-west-1' }), MODEL, () => {
      const f = saved[i++];
      return f ? bedrockConfig(f) : undefined;
    });
    expect(c).toMatchObject({ kind: 'bedrock', region: 'eu-west-1', model: MODEL, source: 'workstation' });
    const sign = bedrockSigner(c, () => AT);
    const r = {
      method: 'POST',
      url: new URL(`https://bedrock-runtime.eu-west-1.amazonaws.com${WIRE}/invoke`),
      body: Buffer.from(BODY),
      headers: {},
    };
    expect(sign(r)?.authorization).toContain('Credential=AKID_A/20150830/eu-west-1/bedrock/aws4_request');
    expect(sign(r)).toBeNull();
    const third = sign(r);
    expect(third?.authorization).toContain('Credential=AKID_B/');
    expect(third?.['x-amz-security-token']).toBe('TOKEN_B');
  });
});

describe('the Bedrock route plan', () => {
  it('limits the route to the two invoke paths of the model, signs outside the box, and gives the box no credential', () => {
    const plan = modelProxyPlan(cred(() => ({ ...PAIR })));
    expect(plan.route.prefix).toBe(BEDROCK_MODEL_ROUTE);
    expect(plan.route.upstream).toBe('https://bedrock-runtime.us-east-1.amazonaws.com');
    expect(plan.route.allowPaths).toEqual([
      `${RAW}/invoke`,
      `${RAW}/invoke-with-response-stream`,
      `${WIRE}/invoke`,
      `${WIRE}/invoke-with-response-stream`,
    ]);
    expect(plan.route.headers).toEqual({});
    expect(plan.route.signRequest).toBeTypeOf('function');
    expect(plan.route.requestFilter).toBeTypeOf('function');
    expect(plan.route.allowPrivateUpstream).toBeUndefined();
    expect(plan.route.orgSourced).toBeUndefined();
    expect(plan.bearer).toMatch(/^sk-ant-br-box-/);
    const env = boxedClaudeEnv(plan, 3128);
    expect(env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      AWS_REGION: 'us-east-1',
      ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${plan.bearer}`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:3128${BEDROCK_MODEL_ROUTE}`,
      ANTHROPIC_BEDROCK_BASE_URL: `http://127.0.0.1:3128${BEDROCK_MODEL_ROUTE}`,
    });
    expect(JSON.stringify(env)).not.toContain(PAIR.secretAccessKey);
    expect(JSON.stringify(env)).not.toContain(PAIR.accessKeyId);
  });

  it('GWP-560: the shipped mode takes the bearer in x-api-key only; the bearer mode in authorization only; skip-auth in both', () => {
    expect(BEDROCK_BOX_AUTH).toBe('x-api-key');
    const def = modelProxyPlan(cred(() => ({ ...PAIR })));
    expect(def.route.bearerHeader).toBe('x-api-key');
    expect(def.env.ANTHROPIC_CUSTOM_HEADERS).toBe(`x-api-key: ${def.bearer}`);
    expect(def.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(def.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe('1');
    const bearer = modelProxyPlan(
      cred(() => ({ ...PAIR })),
      undefined,
      { bedrockAuth: 'bearer' },
    );
    expect(bearer.route.bearerHeader).toBe('authorization');
    expect(bearer.env.ANTHROPIC_AUTH_TOKEN).toBe(bearer.bearer);
    expect(bearer.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(bearer.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe('1');
    expect(bearer.env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    // an explicit x-api-key is the shipped mode
    expect(
      modelProxyPlan(
        cred(() => null),
        undefined,
        { bedrockAuth: 'x-api-key' },
      ).route.bearerHeader,
    ).toBe('x-api-key');
    // no AWS_* credential name carries the bearer in either mode
    for (const p of [def, bearer])
      expect(Object.keys(p.env).filter((k) => /^AWS_/.test(k))).toEqual([
        'AWS_REGION',
        'AWS_EC2_METADATA_DISABLED',
      ]);
  });

  it("a workstation's own endpoint may be private; an organization's is checked as an org endpoint", () => {
    const own = modelProxyPlan(cred(() => null, { baseUrl: 'http://10.0.0.5:8080/br/' }));
    expect(own.route.upstream).toBe('http://10.0.0.5:8080/br');
    expect(own.route.allowPaths).toContain(`/br${WIRE}/invoke`);
    expect(own.route.allowPaths).toContain(`/br${RAW}/invoke`);
    expect(own.route.allowPrivateUpstream).toBe(true);
    const org = modelProxyPlan(cred(() => null, { source: 'org' }));
    expect(org.route.orgSourced).toBe(true);
    expect(org.route.allowPrivateUpstream).toBeUndefined();
  });

  it('refuses a region or an endpoint it cannot name a host by', () => {
    expect(() => modelProxyPlan(cred(() => null, { region: 'us-east-1.evil.com/' }))).toThrow(/region/);
    expect(() => modelProxyPlan(cred(() => null, { baseUrl: 'file:///etc/passwd' }))).toThrow(
      /http or https/,
    );
  });

  it('the subscription and gateway routes still set only ANTHROPIC_BASE_URL', () => {
    for (const c of [
      { kind: 'api_key', apiKey: 'k' },
      {
        kind: 'gateway',
        baseUrl: 'http://127.0.0.1:4000',
        token: 't',
        authStyle: 'bearer',
        source: 'workstation',
      },
    ] as ModelCredential[]) {
      const plan = modelProxyPlan(c);
      expect(plan.baseUrlEnv).toBeUndefined();
      expect(plan.route.signRequest).toBeUndefined();
      expect(boxedClaudeEnv(plan, 3128).ANTHROPIC_BEDROCK_BASE_URL).toBeUndefined();
    }
  });
});

describe('the Bedrock dialect of the request filter', () => {
  const filter = anthropicRequestFilter({ serverTools: 'none', dialect: 'bedrock' });
  const run = (body: string, headers: IncomingHttpHeaders = {}) => filter(parse(body), headers);

  it('forwards a Bedrock body; neither anthropic-* header goes upstream', () => {
    const r = run(BODY, {
      'anthropic-beta': 'claude-code-20250219',
      'anthropic-version': '2023-06-01',
      'x-amzn-bedrock-trace': 'ENABLED',
      'user-agent': 'claude-cli',
    });
    if ('refuse' in r) throw new Error(r.refuse);
    expect(r.headers).toEqual({ 'content-type': 'application/json', 'user-agent': 'claude-cli' });
    expect((r.body as Record<string, unknown>).anthropic_version).toBe(BEDROCK_ANTHROPIC_VERSION);
  });

  it('requires anthropic_version, exactly the Bedrock one; refuses model and stream in the body', () => {
    expect(run('{"max_tokens":10,"messages":[]}')).toEqual({ refuse: '"anthropic_version" is missing' });
    expect(run('{"anthropic_version":"2023-06-01","max_tokens":10,"messages":[]}')).toHaveProperty('refuse');
    expect(
      run(`{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","model":"x","messages":[]}`),
    ).toHaveProperty('refuse');
    expect(
      run(`{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","stream":true,"messages":[]}`),
    ).toHaveProperty('refuse');
    expect(
      run(`{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","mcp_servers":[],"messages":[]}`),
    ).toEqual({
      refuse: '"mcp_servers" is never allowed from a box',
    });
  });

  it('filters anthropic_beta like the header: never refused, unlisted stripped, empty dropped; the input is not changed', () => {
    const v = parse(
      `{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","anthropic_beta":["claude-code-20250219","made-up-2099"],"messages":[]}`,
    );
    const r = filter(v, {});
    if ('refuse' in r) throw new Error(r.refuse);
    expect((r.body as Record<string, unknown>).anthropic_beta).toEqual(['claude-code-20250219']);
    expect((v as Record<string, unknown>).anthropic_beta).toEqual(['claude-code-20250219', 'made-up-2099']);
    const none = run(
      `{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","anthropic_beta":["x"],"messages":[]}`,
    );
    if ('refuse' in none) throw new Error(none.refuse);
    expect(none.body).not.toHaveProperty('anthropic_beta');
    expect(
      run(
        `{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","anthropic_beta":["mcp-client-2025-04-04"],"messages":[]}`,
      ),
    ).toHaveProperty('refuse');
    expect(
      run(`{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","anthropic_beta":"x","messages":[]}`),
    ).toHaveProperty('refuse');
  });

  it('leaves the Anthropic dialect as it was', () => {
    const a = anthropicRequestFilter({ serverTools: 'none' });
    expect(a(parse(BODY), {})).toHaveProperty('refuse');
    const ok = a(parse('{"model":"m","max_tokens":1,"stream":true,"messages":[]}'), {
      'anthropic-beta': 'claude-code-20250219',
    });
    if ('refuse' in ok) throw new Error(ok.refuse);
    expect(ok.headers['anthropic-beta']).toBe('claude-code-20250219');
    expect(listsAgainstNever()).toEqual([]);
  });
});

/** One AWS event-stream frame with string headers. */
function frame(headers: Record<string, string>, payload: Buffer): Buffer {
  const hs = Buffer.concat(
    Object.entries(headers).map(([k, v]) => {
      const name = Buffer.from(k);
      const val = Buffer.from(v);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(val.length);
      return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), len, val]);
    }),
  );
  const total = 12 + hs.length + payload.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(hs.length, 4);
  const pcrc = Buffer.alloc(4);
  pcrc.writeUInt32BE(crc32(prelude));
  const head = Buffer.concat([prelude, pcrc, hs, payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(head));
  return Buffer.concat([head, crc]);
}

const chunk = (event: unknown): Buffer =>
  frame(
    { ':message-type': 'event', ':event-type': 'chunk', ':content-type': 'application/json' },
    Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') })),
  );

const STREAM = Buffer.concat([
  chunk({
    type: 'message_start',
    message: { id: 'msg_1', model: MODEL, usage: { input_tokens: 11, output_tokens: 1 } },
  }),
  chunk({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} },
  }),
  chunk({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"command":"ls -la"}' },
  }),
  chunk({ type: 'content_block_stop', index: 0 }),
  frame({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, Buffer.from('{}')),
  chunk({ type: 'message_delta', usage: { output_tokens: 7 } }),
]);

describe('the ledger on a Bedrock stream (application/vnd.amazon.eventstream)', () => {
  it('reads usage and the Bash audit from the chunk frames, whatever the write boundaries', () => {
    for (const step of [STREAM.length, 1, 7, 100]) {
      const audit: string[] = [];
      const ledger = new ModelLedger({ audit: (e) => audit.push(...e.map((x) => `${x.rule} ${x.command}`)) });
      const sink = ledger
        .observer()
        .response?.(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      if (!sink) throw new Error('no sink');
      for (let i = 0; i < STREAM.length; i += step) sink.write(STREAM.subarray(i, i + step));
      sink.end();
      expect(ledger.usage()).toMatchObject({ inputTokens: 11, outputTokens: 7, model: MODEL });
      expect(audit).toEqual(['proxy:requested tu_1 ls -la']);
    }
  });

  it('stops at a bad frame length and never throws', () => {
    const ledger = new ModelLedger();
    const sink = ledger.observer().response?.(200, { 'content-type': 'application/vnd.amazon.eventstream' });
    const bad = Buffer.alloc(16);
    bad.writeUInt32BE(3, 0);
    expect(() => {
      sink?.write(bad);
      sink?.write(STREAM);
      sink?.end();
    }).not.toThrow();
    expect(ledger.usage().inputTokens).toBe(0);
  });

  it('an expired AWS token (403) is not an auth failure: the session waits for a fresh credential', () => {
    const ledger = new ModelLedger();
    ledger.observer().response?.(403, {});
    expect(ledger.authFailed).toBe(false);
  });
});

const SENTINEL = {
  accessKeyId: 'AKIASENTINEL0000',
  secretAccessKey: 'SENTINEL-SECRET-6f1d',
  sessionToken: 'SENTINEL-SESSION-93ab',
  bearerToken: 'SENTINEL-BEARER-27ce',
};
const CRED_KEY = /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/;

describe('the guard: no AWS credential in a Bedrock box (AC 2)', () => {
  it('the box environment holds none of the credential values or variables, also when the runner had them', () => {
    for (const mode of ['x-api-key', 'bearer'] as BedrockBoxAuth[])
      for (const fields of [
        <Record<string, string>>{
          region: 'us-east-1',
          accessKeyId: SENTINEL.accessKeyId,
          secretAccessKey: SENTINEL.secretAccessKey,
          sessionToken: SENTINEL.sessionToken,
        },
        <Record<string, string>>{ region: 'us-east-1', bearerToken: SENTINEL.bearerToken },
      ]) {
        const cfg = bedrockConfig(fields);
        const bk = { env: backendProcessEnv(cfg, MODEL) };
        // the unboxed session's environment does carry them (other roles, unchanged)
        expect(JSON.stringify(bk.env)).toMatch(/SENTINEL/);
        const plan = modelProxyPlan(
          bedrockModelCredential(cfg, MODEL, () => cfg),
          undefined,
          {
            bedrockAuth: mode,
          },
        );
        // as if the command's own environment had inherited them
        const cmdEnv = {
          PATH: '/usr/bin',
          ANTHROPIC_AUTH_TOKEN: 'sk-ant-INHERITED',
          AWS_ACCESS_KEY_ID: SENTINEL.accessKeyId,
          AWS_SECRET_ACCESS_KEY: SENTINEL.secretAccessKey,
          AWS_SESSION_TOKEN: SENTINEL.sessionToken,
          AWS_BEARER_TOKEN_BEDROCK: SENTINEL.bearerToken,
          AWS_PROFILE: 'p',
          AWS_SHARED_CREDENTIALS_FILE: '/x',
          AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.2/x',
          ANTHROPIC_API_KEY: 'sk-ant-REAL',
        };
        const env = boxedModelEnv(cmdEnv, plan, 3128, bk);
        const text = JSON.stringify(env);
        for (const v of Object.values(SENTINEL)) expect(text).not.toContain(v);
        expect(Object.keys(env).filter((k) => CRED_KEY.test(k))).toEqual([]);
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.ANTHROPIC_MODEL).toBe(MODEL);
        expect(env.AWS_REGION).toBe('us-east-1');
        expect(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe('1');
        // GWP-560: the placeholder survives in the mode's own variable, and it is the only sk-ant- value in the box
        if (mode === 'bearer') {
          expect(env.ANTHROPIC_AUTH_TOKEN).toBe(plan.bearer);
          expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
        } else {
          expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(`x-api-key: ${plan.bearer}`);
          expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        }
        expect(text.match(/sk-ant-[A-Za-z0-9_-]+/g)?.every((v) => v === plan.bearer)).toBe(true);
        // the route itself carries no key in its fixed headers: the signer reads it per request
        expect(JSON.stringify(plan.route)).not.toMatch(/SENTINEL/);
      }
  });

  it('the subscription and gateway box environments are what they were before the extraction', () => {
    const sub = modelProxyPlan({ kind: 'oauth_token', token: 'oat-REAL' });
    const before = { PATH: '/usr/bin', ...boxedClaudeEnv(sub, 3128), ...sub.env };
    expect(boxedModelEnv({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'k' }, sub, 3128)).toEqual(before);
    const gw = modelProxyPlan({
      kind: 'gateway',
      baseUrl: 'http://127.0.0.1:4000',
      token: 'gw',
      authStyle: 'bearer',
      source: 'workstation',
    });
    const env = boxedModelEnv({ PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'gw' }, gw, 3128, {
      env: { ANTHROPIC_MODEL: 'q', ANTHROPIC_AUTH_TOKEN: 'gw', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' },
    });
    expect(env).toEqual({ PATH: '/usr/bin', ...boxedClaudeEnv(gw, 3128), ANTHROPIC_MODEL: 'q', ...gw.env });
  });
});

describe('the adapter on Bedrock (box credential and box probe)', () => {
  const adapterWith = (getBackend: () => BackendConfig | undefined) =>
    new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin: '/usr/bin/true',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      runnerPaths(join(tmp('aom-br-'), 'data')),
      { home: '/home/owner', providers: { getBackend } } as never,
    ) as unknown as {
      boxCredential(input: unknown, bk: unknown): ModelCredential;
      boxModelMissing(agent: unknown): string | null;
    };

  it('gives the box route a credential that re-reads the store for every request', () => {
    let fields: Record<string, string> = { region: 'us-west-2', accessKeyId: 'AKID_A', secretAccessKey: 'a' };
    const a = adapterWith(() => bedrockConfig(fields));
    const c = a.boxCredential(
      { orgId: 'o', account: 'main' },
      { backend: 'bedrock', model: MODEL, source: 'workstation', env: {}, config: bedrockConfig(fields) },
    );
    if (c.kind !== 'bedrock') throw new Error(c.kind);
    expect(c.region).toBe('us-west-2');
    expect(c.keys()).toEqual({ accessKeyId: 'AKID_A', secretAccessKey: 'a' });
    fields = { region: 'us-west-2', accessKeyId: 'AKID_B', secretAccessKey: 'b', sessionToken: 't' };
    expect(c.keys()).toEqual({ accessKeyId: 'AKID_B', secretAccessKey: 'b', sessionToken: 't' });
  });

  it('a backend the box does not carry is still refused, naming the guarantees', () => {
    const a = adapterWith(() => undefined);
    expect(() =>
      a.boxCredential({}, { backend: 'other', model: 'm', source: 'workstation', env: {}, config: {} }),
    ).toThrow(/runtime_role_refused: DevOps needs its approval ceiling/);
  });

  it('the box probe takes Bedrock when it is set up and refuses an ARN model', () => {
    const a = adapterWith(() => bedrockConfig({ region: 'us-east-1', bearerToken: 'k' }));
    expect(a.boxModelMissing({ model: `bedrock:${MODEL}` })).toBeNull();
    expect(
      a.boxModelMissing({ model: 'bedrock:arn:aws:bedrock:us-east-1:123:application-inference-profile/abc' }),
    ).toMatch(/not ARNs/);
    expect(adapterWith(() => undefined).boxModelMissing({ model: `bedrock:${MODEL}` })).toMatch(/not set up/);
  });
});

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A fake Bedrock on this workstation: JSON for invoke, event-stream frames for the streaming path. */
async function fakeBedrock(): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: b });
      if (req.url?.endsWith('/invoke-with-response-stream')) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.write(STREAM.subarray(0, 50));
        res.end(STREAM.subarray(50));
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
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

async function boxProxy(route: ReturnType<typeof modelProxyPlan>['route'], port: number) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-br-'));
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
  const call = (path: string, key: string, body = BODY): Promise<{ status: number; bytes: Buffer }> =>
    send(path, { 'x-api-key': key }, body);
  /** GWP-560: a request with any credential headers the box might send. */
  const send = (
    path: string,
    headers: Record<string, string>,
    body = BODY,
  ): Promise<{ status: number; bytes: Buffer }> =>
    new Promise((resolve) => {
      const req = httpRequest(
        {
          socketPath,
          path,
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes: Buffer.concat(parts) }));
        },
      );
      req.on('error', () => resolve({ status: -1, bytes: Buffer.alloc(0) }));
      req.end(body);
    });
  return { proxy, call, send };
}

describe('the Bedrock route in the egress proxy (a fake Bedrock on this workstation)', () => {
  it('forwards the checked request signed outside the box, refuses the rest, and passes a stream back unchanged', async () => {
    const up = await fakeBedrock();
    let keys: BedrockKeys | null = PAIR;
    const ledger = new ModelLedger({ audit: () => {} });
    const plan = modelProxyPlan(
      cred(() => keys, { baseUrl: up.url }),
      undefined,
      { observe: ledger.observer() },
    );
    const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
    try {
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`, plan.bearer)).status).toBe(200);
      expect(up.seen).toHaveLength(1);
      expect(up.seen[0]?.url).toBe(`${WIRE}/invoke`);
      expect(up.seen[0]?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
      expect(up.seen[0]?.headers['x-api-key']).toBeUndefined();
      expect(up.seen[0]?.body).toBe(BODY);
      // GWP-560: the raw colon, as Claude Code sends it, is the same model's path; forwarded as is and signed
      expect((await call(`${BEDROCK_MODEL_ROUTE}${RAW}/invoke`, plan.bearer)).status).toBe(200);
      expect(up.seen).toHaveLength(2);
      expect(up.seen[1]?.url).toBe(`${RAW}/invoke`);
      expect(up.seen[1]?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
      expect(up.seen[1]?.headers['x-api-key']).toBeUndefined();
      up.seen.pop();
      // not this session's bearer, another path, another model's raw id, a refused body: nothing forwarded
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`, 'guess')).status).toBe(401);
      expect((await call(`${BEDROCK_MODEL_ROUTE}/model/other/invoke`, plan.bearer)).status).toBe(403);
      expect(
        (await call(`${BEDROCK_MODEL_ROUTE}/model/us.anthropic.claude-opus-4-1-v1:0/invoke`, plan.bearer))
          .status,
      ).toBe(403);
      expect((await call(`${BEDROCK_MODEL_ROUTE}${RAW}/converse`, plan.bearer)).status).toBe(403);
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/converse`, plan.bearer)).status).toBe(403);
      const mcp = `{"anthropic_version":"${BEDROCK_ANTHROPIC_VERSION}","mcp_servers":[],"messages":[]}`;
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`, plan.bearer, mcp)).status).toBe(403);
      expect(up.seen).toHaveLength(1);
      // streaming: the box gets exactly the upstream bytes; the ledger reads them
      const s = await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke-with-response-stream`, plan.bearer);
      expect(s.status).toBe(200);
      expect(s.bytes.equals(STREAM)).toBe(true);
      expect(ledger.entries.map((e) => e.rule)).toEqual(['proxy:requested tu_1']);
      // the credential is gone, then a new one is saved: 503 with nothing forwarded, then signed with the new one
      keys = null;
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`, plan.bearer)).status).toBe(503);
      expect(up.seen).toHaveLength(2);
      keys = { accessKeyId: 'AKID_B', secretAccessKey: 'b', sessionToken: 'TOKEN_B' };
      expect((await call(`${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`, plan.bearer)).status).toBe(200);
      expect(up.seen[2]?.headers.authorization).toMatch(/Credential=AKID_B\//);
      expect(up.seen[2]?.headers['x-amz-security-token']).toBe('TOKEN_B');
    } finally {
      await proxy.close();
    }
  });

  it('GWP-560: each mode admits only its own header; the other one, both or none get 401 and nothing is forwarded', async () => {
    for (const mode of ['x-api-key', 'bearer'] as BedrockBoxAuth[]) {
      const up = await fakeBedrock();
      const plan = modelProxyPlan(
        cred(() => PAIR, { baseUrl: up.url }),
        undefined,
        { bedrockAuth: mode },
      );
      const { proxy, send } = await boxProxy(plan.route, Number(new URL(up.url).port));
      const path = `${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`;
      const asKey = { 'x-api-key': plan.bearer };
      const asBearer = { authorization: `Bearer ${plan.bearer}` };
      const [own, other] = mode === 'bearer' ? [asBearer, asKey] : [asKey, asBearer];
      const lines: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((c: string | Uint8Array, ...rest: never[]) => {
        lines.push(String(c));
        return write(c, ...rest);
      }) as typeof process.stderr.write;
      try {
        expect((await send(path, other)).status).toBe(401);
        expect((await send(path, { ...asKey, ...asBearer })).status).toBe(401);
        expect((await send(path, {})).status).toBe(401);
        expect(up.seen).toHaveLength(0);
        expect((await send(path, own)).status).toBe(200);
        expect(up.seen).toHaveLength(1);
        const h = up.seen[0]?.headers ?? {};
        expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
        expect(h['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
        expect(h['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
        expect(h['x-api-key']).toBeUndefined();
        expect(JSON.stringify(h)).not.toContain(plan.bearer);
      } finally {
        process.stderr.write = write;
        await proxy.close();
      }
      // the deny line names the expected header and what came, never the bearer
      const deny = lines.filter((l) =>
        l.startsWith(`deny model route ${BEDROCK_MODEL_ROUTE}: bearer expected`),
      );
      expect(deny).toHaveLength(3);
      expect(deny[0]).toContain(`expected in ${mode === 'bearer' ? 'authorization' : 'x-api-key'}`);
      expect(deny[2]).toContain('present: none');
      for (const l of deny) expect(l).not.toContain(plan.bearer);
    }
  });

  it("GWP-560 (AC 3): every other credential header from the box is stripped; the x-amz-* upstream are the signer's", async () => {
    const up = await fakeBedrock();
    let keys: BedrockKeys = PAIR;
    const plan = modelProxyPlan(cred(() => keys, { baseUrl: up.url }));
    const { proxy, send } = await boxProxy(plan.route, Number(new URL(up.url).port));
    const path = `${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`;
    const extra = {
      'x-amz-security-token': 'BOX',
      'x-amz-date': '19700101T000000Z',
      'x-amz-content-sha256': 'BOX',
      'proxy-authorization': 'Basic BOX',
      cookie: 'a=BOX',
      'api-key': 'BOX',
      'x-amzn-bedrock-trace': 'ENABLED',
    };
    try {
      // x-goog-api-key is a bearer header too: on the strict route it next to x-api-key is refused, nothing forwarded
      expect((await send(path, { 'x-api-key': plan.bearer, 'x-goog-api-key': 'BOX' })).status).toBe(401);
      expect(up.seen).toHaveLength(0);
      expect((await send(path, { 'x-api-key': plan.bearer, ...extra })).status).toBe(200);
      const h = up.seen[0]?.headers ?? {};
      expect(JSON.stringify(h)).not.toContain('BOX');
      expect(h['x-amz-date']).not.toBe('19700101T000000Z');
      expect(h['x-amz-security-token']).toBeUndefined();
      expect(h['x-amzn-bedrock-trace']).toBeUndefined();
      expect(h.cookie).toBeUndefined();
      // a Bedrock API key: upstream authorization is the key, never the box's
      keys = { bearerToken: 'ABSK-KEY' };
      expect((await send(path, { 'x-api-key': plan.bearer, ...extra })).status).toBe(200);
      const k = up.seen[1]?.headers ?? {};
      expect(k.authorization).toBe('Bearer ABSK-KEY');
      expect(JSON.stringify(k)).not.toContain('BOX');
      expect(JSON.stringify(k)).not.toContain(plan.bearer);
    } finally {
      await proxy.close();
    }
  });

  it('refuses at start a route that signs without a request filter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aom-br-'));
    await expect(
      startEgressProxy({
        socketPath: join(dir, 'p.sock'),
        allowedHosts: [],
        routes: [{ prefix: '/x', upstream: 'https://example.com', headers: {}, signRequest: () => ({}) }],
      }),
    ).rejects.toThrow(/no request filter/);
  });
});
