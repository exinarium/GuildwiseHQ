import {
  type AiRuntimeTile,
  buildAiRuntimeTiles,
  type IntegrationStatus,
  PROVIDER_ACCOUNTS_CAPABILITY,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { aiServiceFacts } from '../lib/ai-accounts.ts';

const NOW = '2026-12-01T10:00:00.000Z';
const ORG = '0192f3a0-0000-7000-8000-000000000077';
const CAPS = ['claude-accounts:1', PROVIDER_ACCOUNTS_CAPABILITY];
const status = (over: Partial<IntegrationStatus> = {}): IntegrationStatus => ({
  kind: 'claude-code',
  instance: '',
  state: 'connected',
  checkedAt: NOW,
  scope: 'machine',
  ...over,
});
const info = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  main: key === 'main',
  source: 'config_dir' as const,
  login: 'ok' as const,
  usage: 'ok' as const,
  ...over,
});
const tiles = (runtimes: unknown[], caps = CAPS): AiRuntimeTile[] =>
  buildAiRuntimeTiles({ capabilities: caps, runtimes: runtimes as never });

describe('aiServiceFacts: sign-ins', () => {
  it('a connected Claude main sign-in is connected, with its account and last check', () => {
    const f = aiServiceFacts([status({ account: 'me@x.test' })], undefined).claude;
    expect(f).toMatchObject({ state: 'connected', account: 'me@x.test', checkedAt: NOW });
    expect(f.detail).toBeUndefined();
  });

  it.each(['expired', 'needs_sign_in', 'unreachable', 'refused'] as const)('%s needs attention', (state) => {
    const f = aiServiceFacts([status({ state, detail: 'Sign in again.' })], undefined).claude;
    expect(f.state).toBe('attention');
    expect(f.detail).toBe('Sign in again.');
  });

  it('a missing program is not connected and says it is not installed', () => {
    const f = aiServiceFacts([status({ state: 'unavailable', installable: true })], undefined).claude;
    expect(f).toMatchObject({
      state: 'not_connected',
      detail: 'Claude Code is not installed on this computer.',
    });
  });

  it('not_connected and not_needed are not connected', () => {
    expect(aiServiceFacts([status({ state: 'not_connected' })], undefined).claude.state).toBe(
      'not_connected',
    );
    expect(aiServiceFacts([status({ state: 'not_needed' })], undefined).claude.state).toBe('not_connected');
  });

  it('falls back to the AI runtime tiles when the integrations read model has no status', () => {
    const t = tiles([
      { id: 'codex', version: '1', available: true, accounts: [info('main', { email: 'c@x.test' })] },
    ]);
    const f = aiServiceFacts([], t);
    expect(f.chatgpt).toMatchObject({ state: 'connected', account: 'c@x.test' });
    expect(f.gemini.state).toBe('not_connected');
  });

  it('an expired main login in the tiles needs attention', () => {
    const t = tiles([
      { id: 'codex', version: '1', available: true, accounts: [info('main', { login: 'expired' })] },
    ]);
    expect(aiServiceFacts([], t).chatgpt.state).toBe('attention');
  });

  it('nothing reported at all is unknown', () => {
    const f = aiServiceFacts(undefined, undefined);
    for (const s of ['claude', 'chatgpt', 'gemini', 'keys'] as const) expect(f[s].state).toBe('unknown');
  });

  it('passes the key ending through and holds no other key text', () => {
    const f = aiServiceFacts([status({ method: 'api_key', keyEnding: 'wxyz' })], undefined).claude;
    expect(f.keyEnding).toBe('wxyz');
    expect(Object.keys(f).sort()).toEqual(['checkedAt', 'keyEnding', 'named', 'service', 'state']);
  });

  it('a named account that is not signed in while the main one is makes the row need attention', () => {
    const t = tiles([
      {
        id: 'codex',
        version: '1',
        available: true,
        accounts: [info('main', { email: 'me@x.test' }), info('work', { login: 'none' })],
      },
    ]);
    const f = aiServiceFacts([status({ kind: 'codex', account: 'me@x.test' })], t).chatgpt;
    expect(f).toMatchObject({ state: 'attention', detail: 'The account work is not signed in.' });
    expect(f.named).toEqual([{ key: 'work', ok: false }]);
  });

  it('a usage-limited main account stays connected and says until when', () => {
    const t = tiles([
      {
        id: 'claude-code',
        version: '2',
        available: true,
        accounts: [info('main', { usage: 'limited', limitedUntil: '2026-12-01T15:00:00.000Z' })],
      },
    ]);
    const f = aiServiceFacts([status()], t).claude;
    expect(f.state).toBe('connected');
    expect(f.detail).toMatch(/^Usage limit until /);
  });
});

describe('aiServiceFacts: model keys', () => {
  const keyed = tiles([
    {
      id: 'direct-model',
      version: 'v',
      available: true,
      keys: [
        { provider: 'anthropic', source: 'org', orgKey: true, orgIds: [ORG], accounts: [] },
        { provider: 'openai', source: 'workstation', orgKey: false, orgIds: [], accounts: ['work'] },
      ],
    },
  ]);

  it('lists the providers with a key in effect and whose key it is', () => {
    const f = aiServiceFacts([], keyed).keys;
    expect(f.state).toBe('connected');
    expect(f.keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'anthropic', source: 'org' }),
        expect.objectContaining({ scope: 'openai', source: 'workstation' }),
      ]),
    );
    expect(f.named).toEqual([{ key: 'work', ok: true }]);
  });

  it('no key at all is not connected', () => {
    const f = aiServiceFacts(
      [],
      tiles([{ id: 'direct-model', version: 'v', available: true, keys: [] }]),
    ).keys;
    expect(f).toMatchObject({ state: 'not_connected', detail: 'No model key on this computer.' });
  });

  it('a runner too old for key accounts needs attention', () => {
    const old = tiles([]);
    const keyTiles = old.filter((t) => t.kind === 'key');
    expect(keyTiles.length).toBeGreaterThan(0);
    expect(keyTiles.every((t) => t.runnerTooOld)).toBe(true);
    expect(aiServiceFacts([], old).keys.state).toBe('attention');
  });
});
