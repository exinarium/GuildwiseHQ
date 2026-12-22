import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeBackendRoleProblem } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { backendProcessEnv, backendRoleProblem } from '../src/adapters/claude-backend.ts';
import { devopsBackendUnboxed } from '../src/adapters/claude-code.ts';
import {
  BOXED_BACKEND_ENV_KEYS,
  boxedBackendEnv,
  boxedClaudeEnv,
  GATEWAY_MODEL_ROUTE,
  gatewayModelCredential,
  isModelApiHost,
  MODEL_ROUTE,
  modelProxyPlan,
} from '../src/box/launch.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { boxAgentOf } from '../src/runner.ts';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';

/**
 * DevOps on Claude Code through a gateway (a local model behind one): the box's model proxy carries the gateway's calls, the
 * gateway's token is added outside the box, and the box never sees the token or the gateway's address.
 */

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const gw = (fields: Record<string, string>, source: 'org' | 'workstation' = 'workstation'): BackendConfig =>
  ({ id: 'gateway', source, fields }) as unknown as BackendConfig;

describe('the gateway credential of a boxed DevOps session', () => {
  it('reads the base URL and the token by its header style from the backend environment', () => {
    const bearer = backendProcessEnv(gw({ baseUrl: 'http://127.0.0.1:4000/v1', authToken: 'tok' }), 'qwen');
    expect(gatewayModelCredential(bearer, 'workstation')).toEqual({
      kind: 'gateway',
      baseUrl: 'http://127.0.0.1:4000',
      token: 'tok',
      authStyle: 'bearer',
      source: 'workstation',
    });
    const key = backendProcessEnv(
      gw({ baseUrl: 'https://g.example.com/llm', authToken: 'k', authStyle: 'x-api-key' }),
      'm',
    );
    expect(gatewayModelCredential(key, 'org')).toMatchObject({
      baseUrl: 'https://g.example.com/llm',
      token: 'k',
      authStyle: 'x-api-key',
      source: 'org',
    });
    expect(gatewayModelCredential({ ANTHROPIC_MODEL: 'm' }, 'workstation')).toBeNull();
  });

  it('keeps only the model pins and traffic switches of the backend environment: never a credential or the address', () => {
    const env = backendProcessEnv(
      gw({ baseUrl: 'http://127.0.0.1:4000', authToken: 'SECRET-TOKEN' }),
      'llama3.3:70b',
    );
    const boxed = boxedBackendEnv(env);
    expect(Object.keys(boxed).every((k) => BOXED_BACKEND_ENV_KEYS.includes(k))).toBe(true);
    expect(boxed.ANTHROPIC_MODEL).toBe('llama3.3:70b');
    expect(boxed.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('llama3.3:70b');
    expect(boxed.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1');
    expect(JSON.stringify(boxed)).not.toContain('SECRET-TOKEN');
    expect(boxed.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(boxed.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  it('gives the box a per-session bearer and the gateway route; the subscription route is unchanged', () => {
    const plan = modelProxyPlan({
      kind: 'gateway',
      baseUrl: 'http://127.0.0.1:4000/llm',
      token: 'SECRET-TOKEN',
      authStyle: 'bearer',
      source: 'workstation',
    });
    expect(plan.route.prefix).toBe(GATEWAY_MODEL_ROUTE);
    expect(plan.route.upstream).toBe('http://127.0.0.1:4000/llm');
    expect(plan.route.allowPaths).toEqual(['/llm/v1/messages', '/llm/v1/messages/count_tokens']);
    expect(plan.route.headers).toEqual({ authorization: 'Bearer SECRET-TOKEN' });
    expect(plan.route.allowPrivateUpstream).toBe(true);
    expect(plan.route.orgSourced).toBeUndefined();
    expect(plan.route.requestFilter).toBeTypeOf('function');
    const env = boxedClaudeEnv(plan, 3128);
    expect(env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:3128${GATEWAY_MODEL_ROUTE}`);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(plan.bearer);
    expect(JSON.stringify(env)).not.toContain('SECRET-TOKEN');
    // an organization's gateway: never a private upstream by default
    const org = modelProxyPlan({
      kind: 'gateway',
      baseUrl: 'https://g.example.com',
      token: 'k',
      authStyle: 'x-api-key',
      source: 'org',
    });
    expect(org.route.orgSourced).toBe(true);
    expect(org.route.allowPrivateUpstream).toBeUndefined();
    expect(org.route.headers).toEqual({ 'x-api-key': 'k' });
    // the subscription box keeps its route and its base URL
    const sub = modelProxyPlan({ kind: 'api_key', apiKey: 'sk-ant-REAL' });
    expect(boxedClaudeEnv(sub, 3128).ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:3128${MODEL_ROUTE}`);
  });

  it('refuses a gateway address that is not http or https', () => {
    expect(() =>
      modelProxyPlan({
        kind: 'gateway',
        baseUrl: 'file:///etc/passwd',
        token: '',
        authStyle: 'bearer',
        source: 'workstation',
      }),
    ).toThrow(/http or https/);
  });
});

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function fakeGateway(): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: b });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        '{"type":"message","id":"m1","model":"qwen","content":[],"usage":{"input_tokens":3,"output_tokens":4}}',
      );
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

async function boxProxy(plan: ReturnType<typeof modelProxyPlan>, port: number) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-gw-'));
  const socketPath = join(dir, 'p.sock');
  const proxy = await startEgressProxy({
    socketPath,
    allowedHosts: [],
    routeHosts: ['127.0.0.1'],
    routes: [plan.route],
    // the box itself reaches no private address: only the route's own upstream may be one
    allowPrivate: false,
    allowedPorts: [port, 443],
    refuseHost: isModelApiHost,
  });
  const call = (path: string, auth: string): Promise<number> =>
    new Promise((resolve) => {
      const req = httpRequest(
        {
          socketPath,
          path,
          method: 'POST',
          headers: {
            authorization: `Bearer ${auth}`,
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', () => resolve(-1));
      req.end('{"model":"qwen","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}');
    });
  return { proxy, call };
}

describe('the gateway route in the egress proxy (a local model on this workstation)', () => {
  it('forwards the checked request to the local gateway with its token, only for this session and only the model paths', async () => {
    const up = await fakeGateway();
    const plan = modelProxyPlan({
      kind: 'gateway',
      baseUrl: up.url,
      token: 'SECRET-TOKEN',
      authStyle: 'bearer',
      source: 'workstation',
    });
    const { proxy, call } = await boxProxy(plan, Number(new URL(up.url).port));
    try {
      expect(await call(`${GATEWAY_MODEL_ROUTE}/v1/messages`, plan.bearer)).toBe(200);
      expect(up.seen).toHaveLength(1);
      expect(up.seen[0]?.url).toBe('/v1/messages');
      expect(up.seen[0]?.headers.authorization).toBe('Bearer SECRET-TOKEN');
      // not this session's bearer: refused before the gateway
      expect(await call(`${GATEWAY_MODEL_ROUTE}/v1/messages`, 'guess')).toBe(401);
      // any other path of the gateway: refused
      expect(await call(`${GATEWAY_MODEL_ROUTE}/v1/models`, plan.bearer)).toBe(403);
      expect(up.seen).toHaveLength(1);
    } finally {
      await proxy.close();
    }
  });

  it("refuses an organization's gateway on a loopback address without a private-endpoint entry", async () => {
    const up = await fakeGateway();
    const plan = modelProxyPlan({
      kind: 'gateway',
      baseUrl: up.url,
      token: 'ORG-TOKEN',
      authStyle: 'bearer',
      source: 'org',
    });
    const { proxy, call } = await boxProxy(plan, Number(new URL(up.url).port));
    try {
      expect(await call(`${GATEWAY_MODEL_ROUTE}/v1/messages`, plan.bearer)).toBe(403);
      expect(up.seen).toHaveLength(0);
    } finally {
      await proxy.close();
    }
  });
});

describe('the role check of DevOps on a backend (runner)', () => {
  const devops = { roleKey: 'devops', isDevops: true };

  it('allows the gateway and Bedrock and names the guarantees for Vertex, as the shared rule does', () => {
    expect(backendRoleProblem({ model: 'gateway:qwen3-coder', ...devops })).toBeNull();
    expect(
      backendRoleProblem({ model: 'bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0', ...devops }),
    ).toBeNull();
    const p = backendRoleProblem({ model: 'vertex:m', ...devops });
    expect(p).toBe(claudeBackendRoleProblem('vertex:m', devops));
    expect(p).toMatch(/^DevOps needs its approval ceiling, worktree protection, grant folders/);
    // the CEO runs on every backend (its restricted profile); the shared rule refuses it nowhere on Claude Code
    expect(backendRoleProblem({ model: 'gateway:m', roleKey: 'ceo' })).toBeNull();
  });

  it('refuses an unboxed DevOps session on a backend model, naming the three guarantees', () => {
    const p = devopsBackendUnboxed('a DevOps chat');
    expect(p).toMatch(/^DevOps needs its approval ceiling, worktree protection, grant folders/);
    expect(p).toContain("outside the runner's safety box");
  });

  it('judges the box for the agent of the shift (its model picks the credential)', () => {
    expect(
      boxAgentOf({ agent: { runtime: 'claude-code', model: 'gateway:m' }, orgId: 'o', account: 'a' }),
    ).toEqual({ model: 'gateway:m', orgId: 'o', account: 'a' });
    expect(boxAgentOf({ agent: { runtime: 'claude-code', model: 'opus' }, account: { key: 1 } })).toEqual({
      model: 'opus',
    });
    expect(boxAgentOf({ agent: { runtime: 'claude-code' } })).toBeUndefined();
  });
});
