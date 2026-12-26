import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ContextProbe, parseContextAnswer, probeRequests } from '../src/direct/context-probe.ts';
import { type LocalEndpointTarget, ProviderStore } from '../src/direct/store.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { tmp } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

const target = (over: Partial<LocalEndpointTarget> = {}): LocalEndpointTarget => ({
  endpoint: '127.0.0.1:8080',
  uses: [{ scope: 'gateway' }],
  scope: 'gateway',
  baseUrl: 'http://127.0.0.1:8080',
  headers: { authorization: 'Bearer local-secret-123' },
  ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('parseContextAnswer', () => {
  it('reads each server', () => {
    expect(
      parseContextAnswer('props', { default_generation_settings: { n_ctx: 32768 }, total_slots: 4 }),
    ).toEqual({ tokens: 32768, source: 'llama-server', slots: 4 });
    expect(
      parseContextAnswer('props', { default_generation_settings: { n_ctx: 131072 }, total_slots: 1 }),
    ).toEqual({
      tokens: 131072,
      source: 'llama-server',
      slots: 1,
    });
    expect(
      parseContextAnswer('ollama-ps', { models: [{ context_length: 8192 }, { context_length: 4096 }] }),
    ).toEqual({ tokens: 4096, source: 'ollama' });
    expect(parseContextAnswer('ollama-ps', { models: [] })).toBeUndefined();
    expect(
      parseContextAnswer('lm-studio', {
        data: [{ loaded_context_length: 65536, max_context_length: 262144 }],
      }),
    ).toEqual({ tokens: 65536, source: 'lm-studio' });
    expect(parseContextAnswer('lm-studio', { data: [{ max_context_length: 262144 }] })).toEqual({
      tokens: 262144,
      source: 'lm-studio',
    });
    expect(parseContextAnswer('models', { data: [{ id: 'q', max_model_len: 100000 }] })).toEqual({
      tokens: 100000,
      source: 'vllm',
    });
    expect(parseContextAnswer('models', { data: [{ id: 'q', meta: { n_ctx_train: 262144 } }] })).toEqual({
      tokens: 262144,
      source: 'model-metadata',
    });
    expect(parseContextAnswer('props', { default_generation_settings: { n_ctx: 'big' } })).toBeUndefined();
    expect(parseContextAnswer('props', null)).toBeUndefined();
  });

  it('asks the endpoint origin only, with /models under the base', () => {
    expect(probeRequests({ baseUrl: 'http://127.0.0.1:8080', scope: 'gateway' }).map((r) => r.url)).toEqual([
      'http://127.0.0.1:8080/props',
      'http://127.0.0.1:8080/api/ps',
      'http://127.0.0.1:8080/api/v0/models',
      'http://127.0.0.1:8080/v1/models',
    ]);
    expect(
      probeRequests({ baseUrl: 'http://10.0.0.5:8000/v1', scope: 'openai-compatible' }).at(-1)?.url,
    ).toBe('http://10.0.0.5:8000/v1/models');
  });
});

describe('ContextProbe', () => {
  it('reports llama-server n_ctx, sends the credential and never follows a redirect', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const probe = new ContextProbe({
      fetch: async (url, init) => {
        seen.push({ url, ...(init ? { init } : {}) });
        return json({ default_generation_settings: { n_ctx: 32768 }, total_slots: 1 });
      },
    });
    expect(probe.peek('127.0.0.1:8080').answer).toEqual({ probe: 'pending' });
    const a = await probe.refresh(target());
    expect(a).toEqual({ probe: 'ok', context: { tokens: 32768, source: 'llama-server', slots: 1 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init?.redirect).toBe('error');
    expect(((seen[0]?.init?.headers ?? {}) as Record<string, string>).authorization).toBe(
      'Bearer local-secret-123',
    );
    expect(probe.peek('127.0.0.1:8080')).toMatchObject({ fresh: true, answer: a });
  });

  it('falls through to the next server kind', async () => {
    const probe = new ContextProbe({
      fetch: async (url) =>
        url.endsWith('/api/ps') ? json({ models: [{ context_length: 4096 }] }) : json({ error: 'no' }, 404),
    });
    expect(await probe.refresh(target())).toEqual({
      probe: 'ok',
      context: { tokens: 4096, source: 'ollama' },
    });
  });

  it('is unknown on errors, timeouts, bad JSON and oversized bodies', async () => {
    const failing = [
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      async () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
      async () => new Response('not json', { status: 200 }),
      async () => json({}, 500),
      async () => new Response('x'.repeat(300 * 1024), { status: 200 }),
    ];
    for (const f of failing) {
      const probe = new ContextProbe({ fetch: f });
      expect(await probe.refresh(target())).toEqual({ probe: 'unknown' });
      expect(probe.peek('127.0.0.1:8080').answer).toEqual({ probe: 'unknown' });
    }
  });

  it('shares one probe per endpoint and forgets on invalidate', async () => {
    let calls = 0;
    const probe = new ContextProbe({
      fetch: async () => {
        calls++;
        return json({ default_generation_settings: { n_ctx: 8192 } });
      },
    });
    await Promise.all([probe.refresh(target()), probe.refresh(target())]);
    expect(calls).toBe(1);
    probe.invalidate();
    expect(probe.peek('127.0.0.1:8080').answer).toEqual({ probe: 'pending' });
  });
});

describe('ProviderStore.localEndpoints', () => {
  it('groups the local gateway and OpenAI-compatible endpoints by host:port and leaves cloud ones out', async () => {
    const root = tmp('aom-local-endpoints-');
    const keys = new RunnerKeys(join(root, 'secrets', 'runner-key.pem'));
    const store = new ProviderStore({ file: join(root, 'secrets', 'providers.json'), keys });
    const gw = { baseUrl: 'http://127.0.0.1:8080' };
    expect(
      store.set({
        provider: 'gateway',
        keyId: keys.publicKey.keyId,
        ciphertext: await sealWs(keys, 'gateway', JSON.stringify(gw), gw.baseUrl),
        baseUrl: gw.baseUrl,
        models: ['qwen3'],
      }),
    ).toEqual({ stored: true });
    expect(
      store.set({
        provider: 'openai-compatible',
        keyId: keys.publicKey.keyId,
        ciphertext: await sealWs(keys, 'openai-compatible', 'sk-local-1', 'http://127.0.0.1:8080/v1'),
        baseUrl: 'http://127.0.0.1:8080/v1',
        models: [],
      }),
    ).toEqual({ stored: true });
    const eps = store.localEndpoints();
    expect(eps).toHaveLength(1);
    expect(eps[0]).toMatchObject({
      endpoint: '127.0.0.1:8080',
      uses: [{ scope: 'openai-compatible' }, { scope: 'gateway' }],
    });
  });

  it('does not report a gateway on a public host', async () => {
    const root = tmp('aom-local-endpoints-');
    const keys = new RunnerKeys(join(root, 'secrets', 'runner-key.pem'));
    const store = new ProviderStore({ file: join(root, 'secrets', 'providers.json'), keys });
    const gw = { baseUrl: 'https://litellm.example.com', authToken: 'sk-gw-12345678' };
    expect(
      store.set({
        provider: 'gateway',
        keyId: keys.publicKey.keyId,
        ciphertext: await sealWs(keys, 'gateway', JSON.stringify(gw), gw.baseUrl),
        baseUrl: gw.baseUrl,
        models: ['m'],
      }),
    ).toEqual({ stored: true });
    expect(store.localEndpoints()).toEqual([]);
  });
});
