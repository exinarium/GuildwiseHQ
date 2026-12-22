import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  listGatewayModels,
  markOverrideRequestSent,
  OVERRIDE_REQUEST_FILE,
  pendingOverrideRequest,
  setGatewayBackend,
  writeOverrideRequest,
} from '../src/direct/backend-cli.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';

const TOKEN = 'gw-secret-token-0123456789abcdef';

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'backend-cli-'));
  const keys = new RunnerKeys(join(dir, 'secrets', 'runner-key.pem'));
  const store = new ProviderStore({ file: join(dir, 'secrets', 'providers.json'), keys });
  return { dir, keys, store };
}

const allFiles = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))
    .join('\n');

describe('backend set gateway', () => {
  it('stores a gateway sealed, with the /v1 removed, and never writes the token in clear', async () => {
    const { dir, keys, store } = rig();
    const r = await setGatewayBackend(
      { store, publicKey: keys.publicKey },
      { baseUrl: 'http://localhost:8080/v1', token: TOKEN, model: 'qwen3-coder' },
    );
    expect(r).toMatchObject({ ok: true, url: 'http://localhost:8080', removedV1: true });
    expect(r.ok && r.note).toMatch(/\/v1/);
    const gw = store.reportBackends().find((b) => b.id === 'gateway');
    expect(gw).toBeTruthy();
    expect(gw?.detail).toBe('localhost:8080');
    expect(JSON.stringify(gw)).toContain('qwen3-coder');
    expect(allFiles(dir)).not.toContain(TOKEN);
  });

  it('stores a gateway with no token, and it is reported', async () => {
    const { keys, store } = rig();
    const r = await setGatewayBackend(
      { store, publicKey: keys.publicKey },
      { baseUrl: 'http://localhost:8080', token: '' },
    );
    expect(r.ok).toBe(true);
    expect(store.reportBackends().some((b) => b.id === 'gateway')).toBe(true);
  });

  it('refuses a bad URL and stores nothing', async () => {
    const { keys, store } = rig();
    const r = await setGatewayBackend(
      { store, publicKey: keys.publicKey },
      { baseUrl: 'ftp://x', token: '' },
    );
    expect(r.ok).toBe(false);
    expect(store.reportBackends().some((b) => b.id === 'gateway')).toBe(false);
  });
});

describe('listGatewayModels', () => {
  it('parses {data:[{id}]} and sends the token as bearer', async () => {
    const f = vi.fn(
      async (_u: string, _i?: RequestInit) =>
        new Response(JSON.stringify({ data: [{ id: 'qwen3-coder' }, { id: 'llama-3' }] }), { status: 200 }),
    );
    const ids = await listGatewayModels({ baseUrl: 'http://h:8080/v1/', token: TOKEN }, { fetch: f });
    expect(ids).toEqual(['qwen3-coder', 'llama-3']);
    expect(f.mock.calls[0]?.[0]).toBe('http://h:8080/v1/models');
    const headers = (f.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('returns [] when the endpoint has no list or cannot be reached', async () => {
    expect(
      await listGatewayModels(
        { baseUrl: 'http://h', token: '' },
        { fetch: async () => new Response('', { status: 404 }) },
      ),
    ).toEqual([]);
    expect(
      await listGatewayModels(
        { baseUrl: 'http://h', token: '' },
        {
          fetch: async () => {
            throw new Error('ECONNREFUSED');
          },
        },
      ),
    ).toEqual([]);
  });
});

describe('override request file', () => {
  it('is written 0600 with ids only, is pending once, and not after it was sent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'override-req-'));
    expect(pendingOverrideRequest(dir)).toBeNull();
    const req = writeOverrideRequest(dir, { backend: 'gateway', model: 'qwen3-coder' });
    const file = join(dir, OVERRIDE_REQUEST_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(pendingOverrideRequest(dir)).toEqual({
      override: { backend: 'gateway', model: 'qwen3-coder' },
      requestId: req.requestId,
    });
    markOverrideRequestSent(dir, req.requestId);
    expect(pendingOverrideRequest(dir)).toBeNull();
  });
});
