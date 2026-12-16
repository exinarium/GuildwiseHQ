import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { checkProviderKey, enterOfficeKey } from '../src/direct/office-key.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';

const KEY = 'sk-ant-office-test-key-0123456789';

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'office-key-'));
  const keys = new RunnerKeys(join(dir, 'secrets', 'runner-key.pem'));
  const store = new ProviderStore({ file: join(dir, 'secrets', 'providers.json'), keys });
  return { dir, keys, store };
}

const answer = (status: number) =>
  vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status }));

describe('office key check', () => {
  it('accepts a key the provider lists models for, and calls only the provider', async () => {
    const f = answer(200);
    const r = await checkProviderKey('anthropic', KEY, { fetch: f });
    expect(r.state).toBe('ok');
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0]?.[0])).toMatch(/^https:\/\/api\.anthropic\.com\//);
  });

  it('maps 401/403 to rejected with the provider in the words', async () => {
    expect(await checkProviderKey('openai', KEY, { fetch: answer(401) })).toEqual({
      state: 'rejected',
      message: 'OpenAI refused this key.',
    });
    expect((await checkProviderKey('anthropic', KEY, { fetch: answer(403) })).state).toBe('rejected');
  });

  it('maps a network failure to failed without the key in the message', async () => {
    const f = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED with ${KEY}`);
    });
    const r = await checkProviderKey('anthropic', KEY, { fetch: f });
    expect(r.state).toBe('failed');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe('enterOfficeKey', () => {
  it('stores the checked key sealed with the runner key, as the workstation own key', async () => {
    const { dir, keys, store } = rig();
    const r = await enterOfficeKey(
      { store, publicKey: keys.publicKey, fetch: answer(200) },
      {
        provider: 'anthropic',
        key: KEY,
      },
    );
    expect(r.state).toBe('ok');
    expect(store.get('anthropic')?.apiKey).toBe(KEY);
    expect(store.sourceOf('anthropic')).toBe('workstation');
    // the file on disk holds only the sealed form
    const files = readdirSync(join(dir, 'secrets')).map((f) => readFileSync(join(dir, 'secrets', f), 'utf8'));
    expect(files.join('\n')).not.toContain(KEY);
    // what the runner reports to the server about its keys carries no key
    expect(
      JSON.stringify([store.reportKeys(), store.reportConfigured(), store.reportBackends()]),
    ).not.toContain(KEY);
  });

  it('stores nothing when the provider refuses the key, so retry starts clean', async () => {
    const { keys, store } = rig();
    const r = await enterOfficeKey(
      { store, publicKey: keys.publicKey, fetch: answer(401) },
      {
        provider: 'anthropic',
        key: KEY,
      },
    );
    expect(r.state).toBe('rejected');
    expect(store.get('anthropic')).toBeUndefined();
  });

  it('stores nothing on a network failure', async () => {
    const { keys, store } = rig();
    const f = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(
      (await enterOfficeKey({ store, publicKey: keys.publicKey, fetch: f }, { provider: 'openai', key: KEY }))
        .state,
    ).toBe('failed');
    expect(store.get('openai')).toBeUndefined();
  });

  it('a second key replaces the first (a newer generation)', async () => {
    let t = 1_000_000_000_000;
    const { keys, store } = rig();
    const deps = { store, publicKey: keys.publicKey, fetch: answer(200), now: () => t };
    await enterOfficeKey(deps, { provider: 'anthropic', key: KEY });
    t += 1;
    const r = await enterOfficeKey(deps, { provider: 'anthropic', key: `${KEY}-2` });
    expect(r.state).toBe('ok');
    expect(store.get('anthropic')?.apiKey).toBe(`${KEY}-2`);
  });

  it('refuses an unknown provider and an empty key without calling out', async () => {
    const { keys, store } = rig();
    const f = answer(200);
    expect(
      (await enterOfficeKey({ store, publicKey: keys.publicKey, fetch: f }, { provider: 'mock', key: KEY }))
        .state,
    ).toBe('failed');
    expect(
      (
        await enterOfficeKey(
          { store, publicKey: keys.publicKey, fetch: f },
          { provider: 'openai', key: '  ' },
        )
      ).state,
    ).toBe('rejected');
    expect(f).not.toHaveBeenCalled();
  });
});
