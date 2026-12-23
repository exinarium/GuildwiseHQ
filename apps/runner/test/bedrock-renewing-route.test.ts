import { mkdtempSync, realpathSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { backendProcessEnv } from '../src/adapters/claude-backend.ts';
import { boxedModelEnv, ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  BEDROCK_MODEL_ROUTE,
  bedrockModelCredential,
  bedrockRouteSigner,
  isModelApiHost,
  type ModelCredential,
  modelProxyPlan,
} from '../src/box/launch.ts';
import { ModelLedger } from '../src/box/model-ledger.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import {
  AwsCredentialError,
  type AwsKeys,
  cachedAwsSource,
  type RunCli,
} from '../src/direct/aws-credentials.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/** The proxy listens on a Unix socket; a sandbox that forbids one skips those tests (they run on devbox). */
const canListenUnix = await new Promise<boolean>((resolve) => {
  const s = netServer();
  s.once('error', () => resolve(false));
  s.listen(join(realpathSync(mkdtempSync(join(tmpdir(), 'aom-brr-'))), 'p.sock'), () =>
    s.close(() => resolve(true)),
  );
});

/**
 * GWP-561: the Bedrock route on a renewing credential source (an AWS profile or a role). The runner gets the keys outside the
 * box, renews them before they expire, drops them when AWS says they expired, and names the source and the fix when it cannot
 * get them. Stored keys keep their path.
 */

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const WIRE = '/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0';
const BODY =
  '{"anthropic_version":"bedrock-2023-05-31","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}';
const T0 = Date.parse('2026-12-23T10:00:00Z');
const SECRET = 'RENEW-SECRET-5b0f';

const bedrockConfig = (fields: Record<string, string>, source: 'org' | 'workstation' = 'workstation') =>
  ({ id: 'bedrock', source, fields, models: [] }) as unknown as BackendConfig;

/** A source whose keys last an hour; `n` counts fetches, `fail` makes the next fetch fail. */
function hourlySource(clock: { t: number }) {
  const state = { n: 0, fail: false };
  const source = cachedAwsSource(
    "AWS profile 'dev'",
    async () => {
      if (state.fail)
        throw new AwsCredentialError('the AWS SSO login has expired: run `aws sso login --profile dev`');
      state.n++;
      const keys: AwsKeys = {
        accessKeyId: `ASIAKEY${state.n}`,
        secretAccessKey: `${SECRET}-${state.n}`,
        sessionToken: `TOKEN-${state.n}`,
      };
      return { keys, expiresAt: clock.t + 60 * 60_000 };
    },
    { now: () => clock.t },
  );
  return { source, state };
}

const signReq = (url: string) => ({
  method: 'POST',
  url: new URL(url),
  body: Buffer.from(BODY),
  headers: {},
});

describe('the Bedrock credential on a renewing source', () => {
  it('a 403 that is not an expired token does not drop the keys', async () => {
    const clock = { t: T0 };
    const { source, state } = hourlySource(clock);
    const plan = modelProxyPlan(
      bedrockModelCredential(bedrockConfig({ region: 'us-east-1' }), MODEL, () => undefined, source),
    );
    await source.credentials();
    plan.route.observe?.response?.(403, { 'x-amzn-errortype': 'AccessDeniedException:' });
    await source.credentials();
    expect(state.n).toBe(1);
    plan.route.observe?.response?.(401, {});
    await source.credentials();
    expect(state.n).toBe(2);
  });

  it('stored keys: no source, the store is re-read per request (today’s path)', () => {
    const c = bedrockModelCredential(bedrockConfig({ region: 'us-east-1' }), MODEL, () =>
      bedrockConfig({ accessKeyId: 'AKID', secretAccessKey: 's' }),
    );
    expect(c.renewing).toBeUndefined();
    expect(c.keys()).toEqual({ accessKeyId: 'AKID', secretAccessKey: 's' });
  });

  it('signs with the source’s keys, and with the renewed ones after a key lifetime', async () => {
    const clock = { t: T0 };
    const { source, state } = hourlySource(clock);
    const c = bedrockModelCredential(bedrockConfig({ region: 'us-east-1' }), MODEL, () => undefined, source);
    expect(c.renewing).toBe(source);
    const sign = bedrockRouteSigner(c, () => new Date(clock.t));
    const url = `https://bedrock-runtime.us-east-1.amazonaws.com${WIRE}/invoke`;
    const a = await sign(signReq(url));
    expect(a?.authorization).toContain('Credential=ASIAKEY1/20261223/us-east-1/bedrock/aws4_request');
    expect(a?.['x-amz-security-token']).toBe('TOKEN-1');
    clock.t += 30 * 60_000;
    expect((await sign(signReq(url)))?.authorization).toContain('Credential=ASIAKEY1/');
    clock.t += 26 * 60_000; // within 5 minutes of the expiry
    const b = await sign(signReq(url));
    expect(b?.authorization).toContain('Credential=ASIAKEY2/');
    expect(b?.['x-amz-security-token']).toBe('TOKEN-2');
    expect(state.n).toBe(2);
  });

  it('a failing source is a RouteCredentialError naming the source and the fix, never a key', async () => {
    const clock = { t: T0 };
    const { source, state } = hourlySource(clock);
    state.fail = true;
    const c = bedrockModelCredential(bedrockConfig({ region: 'us-east-1' }), MODEL, () => undefined, source);
    await expect(
      bedrockRouteSigner(c)(signReq(`https://bedrock-runtime.us-east-1.amazonaws.com${WIRE}/invoke`)),
    ).rejects.toThrow(
      "Bedrock credentials (AWS profile 'dev'): the AWS SSO login has expired: run `aws sso login --profile dev`",
    );
  });
});

interface Seen {
  headers: IncomingHttpHeaders;
}

/** A fake Bedrock: 200, or 403 ExpiredTokenException for the key ids in `expired`. */
async function fakeBedrock(expired: Set<string>): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const s = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ headers: req.headers });
      const id = /Credential=([A-Z0-9]+)\//.exec(String(req.headers.authorization))?.[1] ?? '';
      if (expired.has(id)) {
        res.writeHead(403, {
          'content-type': 'application/json',
          'x-amzn-errortype': 'ExpiredTokenException:',
        });
        res.end('{"message":"The security token included in the request is expired"}');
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
  const socketPath = join(mkdtempSync(join(tmpdir(), 'aom-brr-')), 'p.sock');
  const proxy = await startEgressProxy({
    socketPath,
    allowedHosts: [],
    routeHosts: ['127.0.0.1'],
    routes: [route],
    allowPrivate: false,
    allowedPorts: [port, 443],
    refuseHost: isModelApiHost,
  });
  const call = (key: string): Promise<{ status: number; text: string }> =>
    new Promise((resolve) => {
      const req = httpRequest(
        {
          socketPath,
          path: `${BEDROCK_MODEL_ROUTE}${WIRE}/invoke`,
          method: 'POST',
          headers: { 'x-api-key': key, 'content-type': 'application/json' },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString() }),
          );
        },
      );
      req.on('error', () => resolve({ status: -1, text: '' }));
      req.end(BODY);
    });
  return { proxy, call };
}

describe.skipIf(!canListenUnix)(
  'the renewing Bedrock route in the egress proxy (a fake Bedrock on this workstation)',
  () => {
    it('a session that outlives one key lifetime keeps getting replies, signed with the renewed key', async () => {
      const expired = new Set<string>();
      const up = await fakeBedrock(expired);
      const clock = { t: T0 };
      const { source, state } = hourlySource(clock);
      const ledger = new ModelLedger({ audit: () => {} });
      const plan = modelProxyPlan(
        bedrockModelCredential(
          bedrockConfig({ region: 'us-east-1', baseUrl: up.url }),
          MODEL,
          () => undefined,
          source,
        ),
        undefined,
        { observe: ledger.observer() },
      );
      const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
      try {
        expect((await call(plan.bearer)).status).toBe(200);
        expect(up.seen[0]?.headers.authorization).toMatch(/Credential=ASIAKEY1\//);
        clock.t += 61 * 60_000; // past the first key's expiry
        expect((await call(plan.bearer)).status).toBe(200);
        expect(up.seen[1]?.headers.authorization).toMatch(/Credential=ASIAKEY2\//);
        expect(up.seen[1]?.headers['x-amz-security-token']).toBe('TOKEN-2');
        // AWS says the key expired early: the 403 passes through, the session is not ended, the next request fetches anew
        expired.add('ASIAKEY2');
        expect((await call(plan.bearer)).status).toBe(403);
        expect(ledger.authFailed).toBe(false);
        expect((await call(plan.bearer)).status).toBe(200);
        expect(up.seen[3]?.headers.authorization).toMatch(/Credential=ASIAKEY3\//);
        expect(state.n).toBe(3);
        // the source fails: 502 naming the source and the fix, nothing forwarded; then it works again (a failure is not cached)
        source.invalidate();
        state.fail = true;
        const r = await call(plan.bearer);
        expect(r.status).toBe(502);
        expect(r.text).toContain(
          "the runner's model route could not get the model credential: Bedrock credentials (AWS profile 'dev'): the AWS SSO login has expired",
        );
        expect(r.text).not.toContain(SECRET);
        expect(up.seen).toHaveLength(4);
        state.fail = false;
        expect((await call(plan.bearer)).status).toBe(200);
      } finally {
        await proxy.close();
      }
    });

    it('stored keys that are gone still give the fixed 503', async () => {
      const up = await fakeBedrock(new Set());
      const plan = modelProxyPlan(
        bedrockModelCredential(
          bedrockConfig({ region: 'us-east-1', baseUrl: up.url }),
          MODEL,
          () => undefined,
        ),
      );
      const { proxy, call } = await boxProxy(plan.route, Number(new URL(up.url).port));
      try {
        const r = await call(plan.bearer);
        expect(r.status).toBe(503);
        expect(up.seen).toHaveLength(0);
      } finally {
        await proxy.close();
      }
    });
  },
);

const CRED_KEY =
  /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|DEFAULT_PROFILE|ROLE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/;

describe('no AWS credential, profile or SSO cache in the box on a profile or role source (AC 3)', () => {
  it('the box env holds no key, no profile and no AWS config path; the route holds no key', async () => {
    const clock = { t: T0 };
    const { source } = hourlySource(clock);
    for (const fields of <Array<Record<string, string>>>[
      { region: 'us-east-1', awsProfile: 'dev' },
      {
        region: 'us-east-1',
        accessKeyId: 'AKIABASESENTINEL',
        secretAccessKey: 'BASE-SENTINEL',
        roleArn: 'arn:aws:iam::123456789012:role/b',
      },
    ]) {
      const cfg = bedrockConfig(fields);
      const bk = { env: backendProcessEnv(cfg, MODEL) };
      // a boxed session's own backend env carries no key either (the route signs)
      expect(Object.keys(bk.env).filter((k) => CRED_KEY.test(k))).toEqual([]);
      const cred = bedrockModelCredential(cfg, MODEL, () => cfg, source);
      await source.credentials();
      const plan = modelProxyPlan(cred);
      const env = boxedModelEnv(
        {
          PATH: '/usr/bin',
          AWS_PROFILE: 'dev',
          AWS_DEFAULT_PROFILE: 'dev',
          AWS_CONFIG_FILE: '/home/o/.aws/config',
          AWS_ROLE_ARN: 'arn',
          AWS_ROLE_SESSION_NAME: 'n',
        },
        plan,
        3128,
        bk,
      );
      const text = JSON.stringify(env);
      expect(Object.keys(env).filter((k) => CRED_KEY.test(k))).toEqual([]);
      expect(text).not.toMatch(/SENTINEL|RENEW-SECRET|\.aws/);
      expect(JSON.stringify(plan.route)).not.toMatch(/SENTINEL|RENEW-SECRET/);
    }
  });

  it('an unboxed session gets the keys it was given at start, never AWS_PROFILE', () => {
    const env = backendProcessEnv(bedrockConfig({ region: 'us-east-1', awsProfile: 'dev' }), MODEL, {
      bedrockKeys: { accessKeyId: 'ASIAX', secretAccessKey: 'sx', sessionToken: 'tx' },
    });
    expect(env).toMatchObject({
      AWS_ACCESS_KEY_ID: 'ASIAX',
      AWS_SECRET_ACCESS_KEY: 'sx',
      AWS_SESSION_TOKEN: 'tx',
    });
    expect(env.AWS_PROFILE).toBeUndefined();
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    // stored keys: unchanged
    expect(
      backendProcessEnv(
        bedrockConfig({ region: 'us-east-1', accessKeyId: 'A', secretAccessKey: 'S' }),
        MODEL,
      ),
    ).toMatchObject({ AWS_ACCESS_KEY_ID: 'A', AWS_SECRET_ACCESS_KEY: 'S' });
  });
});

describe('the adapter on a Bedrock profile source', () => {
  const adapterWith = (fields: Record<string, string>, run: RunCli) =>
    new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin: '/usr/bin/true',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      runnerPaths(join(tmp('aom-brr-'), 'data')),
      {
        home: '/home/owner',
        providers: { getBackend: () => bedrockConfig(fields) },
        awsCredentials: { run, cli: 'aws' },
      } as never,
    ) as unknown as {
      boxCredentialReady(input: unknown, bk: unknown): Promise<ModelCredential>;
      bedrockStartKeys(bk: unknown, ref: string): Promise<void>;
    };
  const bk = (fields: Record<string, string>) => ({
    backend: 'bedrock',
    model: MODEL,
    source: 'workstation',
    env: backendProcessEnv(bedrockConfig(fields), MODEL),
    config: bedrockConfig(fields),
    cleanup: () => {},
  });
  const ok: RunCli = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      Version: 1,
      AccessKeyId: 'ASIASTART',
      SecretAccessKey: `${SECRET}-start`,
      SessionToken: 'T-start',
      Expiration: new Date(Date.now() + 3600_000).toISOString(),
    }),
    stderr: '',
  });
  const expiredSso: RunCli = async () => ({
    exitCode: 255,
    stdout: '',
    stderr:
      'Error loading SSO Token: Token for dev does not exist; the SSO session associated with this profile has expired',
  });
  const fields = { region: 'us-east-1', awsProfile: 'dev' };

  it('the box start warms the source and the route renews from it', async () => {
    const a = adapterWith(fields, ok);
    const c = await a.boxCredentialReady({ shiftId: 's1' }, bk(fields));
    if (c.kind !== 'bedrock') throw new Error(c.kind);
    expect(c.renewing?.label).toBe("AWS profile 'dev'");
    expect((await c.renewing?.credentials())?.accessKeyId).toBe('ASIASTART');
  });

  it('a failing source fails the box start, naming the source and the fix', async () => {
    await expect(
      adapterWith(fields, expiredSso).boxCredentialReady({ shiftId: 's1' }, bk(fields)),
    ).rejects.toThrow(
      "could not start the DevOps box on Bedrock: Bedrock credentials (AWS profile 'dev'): the AWS SSO login has expired: run `aws sso login --profile dev`",
    );
  });

  it('an unboxed session gets the keys once at its start; a failing source fails the start', async () => {
    const s = bk(fields);
    expect(s.env.AWS_ACCESS_KEY_ID).toBeUndefined();
    await adapterWith(fields, ok).bedrockStartKeys(s, 's1');
    expect(s.env).toMatchObject({ AWS_ACCESS_KEY_ID: 'ASIASTART', AWS_SESSION_TOKEN: 'T-start' });
    expect(s.env.AWS_PROFILE).toBeUndefined();
    await expect(adapterWith(fields, expiredSso).bedrockStartKeys(bk(fields), 's1')).rejects.toThrow(
      /^could not start on Bedrock: Bedrock credentials \(AWS profile 'dev'\): the AWS SSO login has expired/,
    );
  });

  it('stored keys: the start leaves the env as it was', async () => {
    const keys = { region: 'us-east-1', accessKeyId: 'AKIDSTORED', secretAccessKey: 's' };
    const s = bk(keys);
    const before = { ...s.env };
    await adapterWith(keys, expiredSso).bedrockStartKeys(s, 's1');
    expect(s.env).toEqual(before);
    const c = await adapterWith(keys, expiredSso).boxCredentialReady({ shiftId: 's1' }, bk(keys));
    if (c.kind !== 'bedrock') throw new Error(c.kind);
    expect(c.renewing).toBeUndefined();
  });
});
