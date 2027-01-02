import { directProvider, sealProviderKey } from '@aom/shared';
import { redact, registerSecret } from '../secrets/redact.ts';
import type { FetchLike } from './models.ts';
import type { ProviderStore } from './store.ts';

/**
 * Office work only: the AI API key is entered on this PC (the runner's local page on 127.0.0.1), checked with one cheap call to
 * the provider, sealed with the runner's OWN public key and kept in the local provider store. It never goes to the server: no
 * command, no outbox frame and no log line carries it.
 */

export const OFFICE_KEY_PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type OfficeKeyProvider = (typeof OFFICE_KEY_PROVIDERS)[number];

export type OfficeKeyAnswer =
  | { state: 'ok'; provider: OfficeKeyProvider; models: string[] }
  | { state: 'rejected'; message: string }
  | { state: 'failed'; message: string };

export interface OfficeKeyInput {
  provider: string;
  key: string;
  baseUrl?: string;
  model?: string;
}

const CHECK_TIMEOUT_MS = 10_000;

function listRequest(
  provider: OfficeKeyProvider,
  key: string,
  baseUrl?: string,
): { url: string; init: RequestInit } {
  switch (provider) {
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/models?limit=1',
        init: { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } },
      };
    case 'openai':
      return {
        url: 'https://api.openai.com/v1/models',
        init: { headers: { authorization: `Bearer ${key}` } },
      };
    case 'google':
      return {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        init: { headers: { 'x-goog-api-key': key } },
      };
    case 'openai-compatible':
      return {
        url: `${(baseUrl ?? '').replace(/\/+$/, '')}/models`,
        init: { headers: { authorization: `Bearer ${key}` } },
      };
  }
}

/** Checks a key with the provider's model list: one cheap call that spends no tokens. */
export async function checkProviderKey(
  provider: OfficeKeyProvider,
  key: string,
  opts: { baseUrl?: string; fetch?: FetchLike } = {},
): Promise<OfficeKeyAnswer> {
  const label = directProvider(provider)?.label ?? provider;
  const f = opts.fetch ?? ((url, init) => fetch(url, init));
  const { url, init } = listRequest(provider, key, opts.baseUrl);
  try {
    const res = await f(url, { ...init, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403 || res.status === 400)
      return { state: 'rejected', message: `${label} refused this key.` };
    if (!res.ok)
      return { state: 'failed', message: `${label} answered HTTP ${res.status}. Try again in a moment.` };
    return { state: 'ok', provider, models: (directProvider(provider)?.models ?? []).map((m) => m.id) };
  } catch (err) {
    const why = redact(err instanceof Error ? err.message : String(err))
      .split(key)
      .join('[key]');
    return { state: 'failed', message: `Cannot reach ${label}: ${why}`.slice(0, 200) };
  }
}

/**
 * Checks the key, then seals it with this runner's own public key and stores it as the workstation's own key. Nothing is stored
 * when the provider refuses the key or cannot be reached.
 */
export async function enterOfficeKey(
  deps: {
    store: Pick<ProviderStore, 'set' | 'get'>;
    publicKey: { keyId: string; publicKey?: string };
    fetch?: FetchLike;
    now?: () => number;
  },
  input: OfficeKeyInput,
): Promise<OfficeKeyAnswer> {
  const provider = (OFFICE_KEY_PROVIDERS as readonly string[]).includes(input.provider)
    ? (input.provider as OfficeKeyProvider)
    : null;
  if (!provider) return { state: 'failed', message: 'Pick one of the listed providers.' };
  const key = input.key.trim();
  if (!key) return { state: 'rejected', message: 'Paste the key first.' };
  if (key.length > 8000) return { state: 'rejected', message: 'That is not an API key.' };
  if (provider === 'openai-compatible' && !input.baseUrl?.trim())
    return { state: 'failed', message: 'Enter the endpoint (base URL).' };
  if (!deps.publicKey.publicKey)
    return { state: 'failed', message: 'This Guildwise app cannot seal keys: update it.' };
  // known before the first await, so no log line written while the check runs can carry it
  registerSecret(key);
  const checked = await checkProviderKey(provider, key, {
    ...(input.baseUrl ? { baseUrl: input.baseUrl.trim() } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  if (checked.state !== 'ok') return checked;
  const held = deps.store.get(provider) as { generation?: number } | undefined;
  const generation = Math.max(Math.floor((deps.now ?? Date.now)() / 1000), (held?.generation ?? 0) + 1);
  const endpoint = provider === 'openai-compatible' ? (input.baseUrl ?? '').trim() : '';
  const ciphertext = await sealProviderKey(deps.publicKey.publicKey, key, {
    scope: 'workstation',
    provider,
    endpoint,
    generation,
    keyId: deps.publicKey.keyId,
  });
  const stored = deps.store.set({
    provider,
    keyId: deps.publicKey.keyId,
    ciphertext,
    source: 'workstation',
    generation,
    models: input.model?.trim() ? [input.model.trim()] : [],
    ...(endpoint ? { baseUrl: endpoint } : {}),
  });
  if (!stored.stored) return { state: 'failed', message: stored.error ?? 'The key could not be stored.' };
  return checked;
}
