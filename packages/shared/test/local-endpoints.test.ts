import { describe, expect, it } from 'vitest';
import {
  contextWarning,
  endpointKeyOf,
  isLocalBaseUrl,
  isLocalEndpoint,
  MIN_SHIFT_CONTEXT_TOKENS,
  type ReportedEndpoint,
  ReportedEndpointSchema,
  shiftEndpoint,
  shiftModelFor,
} from '../src/index.ts';

const ORG = '7d4f1c2a-8b3e-4f5a-9c6d-1e2f3a4b5c6d';

describe('local endpoints', () => {
  it('the minimum context is 80,000 tokens', () => {
    expect(MIN_SHIFT_CONTEXT_TOKENS).toBe(80_000);
  });

  it('normalizes an endpoint key from a base URL', () => {
    expect(endpointKeyOf('http://LocalHost:8080/v1')).toBe('localhost:8080');
    expect(endpointKeyOf('https://studio.lan/x')).toBe('studio.lan:443');
    expect(endpointKeyOf('http://192.168.1.12')).toBe('192.168.1.12:80');
    expect(endpointKeyOf('https://[fd00::5]/x')).toBe('[fd00:0:0:0:0:0:0:5]:443');
    expect(endpointKeyOf('not a url')).toBeNull();
    expect(endpointKeyOf('ftp://host/x')).toBeNull();
  });

  it('classifies local endpoints without DNS', () => {
    expect(isLocalEndpoint('127.0.0.1', 8080, [])).toBe(true);
    expect(isLocalEndpoint('localhost', 8080, [])).toBe(true);
    expect(isLocalEndpoint('llm.localhost', 8080, [])).toBe(true);
    expect(isLocalEndpoint('::1', 8080, [])).toBe(true);
    expect(isLocalEndpoint('[fd00::5]', 8080, [])).toBe(true);
    expect(isLocalEndpoint('192.168.1.12', 11434, [])).toBe(true);
    expect(isLocalEndpoint('studio.lan', 1234, ['studio.lan:1234'])).toBe(true);
    expect(isLocalEndpoint('studio.lan', 1234, [])).toBe(false);
    expect(isLocalEndpoint('studio.lan', 1235, ['studio.lan:1234'])).toBe(false);
    expect(isLocalEndpoint('litellm.example.com', 443, [])).toBe(false);
    expect(isLocalEndpoint('8.8.8.8', 443, [])).toBe(false);
    expect(isLocalBaseUrl('http://localhost:8080', [])).toBe(true);
    expect(isLocalBaseUrl('https://openrouter.ai/api', [])).toBe(false);
    expect(isLocalBaseUrl('garbage', [])).toBe(false);
  });

  it('warns below the minimum only', () => {
    expect(contextWarning(79_999)).toContain('79,999');
    expect(contextWarning(32_768)).toContain('shifts will fail or be cut');
    expect(contextWarning(80_000)).toBeNull();
    expect(contextWarning(131_072)).toBeNull();
    expect(contextWarning(null)).toBeNull();
    expect(contextWarning(undefined)).toBeNull();
  });

  const eps: ReportedEndpoint[] = [
    {
      endpoint: 'localhost:8080',
      uses: [{ scope: 'gateway' }],
      probe: 'ok',
      context: { tokens: 131072, source: 'llama-server' },
    },
    {
      endpoint: '192.168.1.12:11434',
      uses: [{ scope: 'openai-compatible' }, { scope: 'gateway', account: 'work' }],
      probe: 'unknown',
    },
    { endpoint: '10.0.0.5:8000', uses: [{ scope: 'openai-compatible', orgId: ORG }], probe: 'pending' },
  ];

  it('validates the reported shape', () => {
    for (const e of eps) expect(ReportedEndpointSchema.safeParse(e).success).toBe(true);
  });

  it('maps a shift to its local endpoint', () => {
    expect(shiftEndpoint({ runtime: 'claude-code', model: 'gateway:qwen3' }, eps)?.endpoint).toBe(
      'localhost:8080',
    );
    expect(
      shiftEndpoint({ runtime: 'claude-code', model: 'gateway:qwen3', accountKey: 'work' }, eps)?.endpoint,
    ).toBe('192.168.1.12:11434');
    expect(shiftEndpoint({ runtime: 'direct-model', model: 'openai-compatible:qwen' }, eps)?.endpoint).toBe(
      '192.168.1.12:11434',
    );
    expect(shiftEndpoint({ runtime: 'opencode', model: 'openai-compatible/qwen' }, eps)?.endpoint).toBe(
      '192.168.1.12:11434',
    );
    expect(
      shiftEndpoint(
        { runtime: 'direct-model', model: 'openai-compatible:qwen', accountKey: 'org', orgId: ORG },
        eps,
      )?.endpoint,
    ).toBe('10.0.0.5:8000');
    // the cloud: Claude subscription, Bedrock, another provider
    expect(shiftEndpoint({ runtime: 'claude-code', model: 'claude-sonnet-4-5' }, eps)).toBeNull();
    expect(shiftEndpoint({ runtime: 'claude-code', model: 'bedrock:us.anthropic.x' }, eps)).toBeNull();
    expect(shiftEndpoint({ runtime: 'direct-model', model: 'openai:gpt-5' }, eps)).toBeNull();
    // a gateway not reported (a public one) is not local
    expect(shiftEndpoint({ runtime: 'claude-code', model: 'gateway:x' }, [])).toBeNull();
    expect(
      shiftEndpoint({ runtime: 'claude-code', model: 'gateway:x', accountKey: 'other' }, eps),
    ).toBeNull();
  });

  it('the card model override wins only for its runtime', () => {
    expect(shiftModelFor('claude-code', 'claude-sonnet-4-5', null)).toBe('claude-sonnet-4-5');
    expect(shiftModelFor('claude-code', 'claude-sonnet-4-5', { model: 'gateway:q' })).toBe('gateway:q');
    expect(shiftModelFor('claude-code', 'a', { model: 'gateway:q', runtime: 'claude-code' })).toBe(
      'gateway:q',
    );
    expect(shiftModelFor('claude-code', 'a', { model: 'gpt', runtime: 'codex' })).toBe('a');
  });
});
