import { describe, expect, it } from 'vitest';
import { checkBaseUrl } from '../src/commands/org-provider-keys.ts';

describe('the base URL of an organization key', () => {
  it('removes a trailing /v1 (any case, with or without a slash) from a gateway URL', () => {
    for (const raw of ['http://localhost:8080/v1', 'http://localhost:8080/v1/', 'http://localhost:8080/V1'])
      expect(checkBaseUrl('gateway', raw)).toBe('http://localhost:8080');
  });

  it('keeps any other gateway path as it is', () => {
    expect(checkBaseUrl('gateway', 'https://host/proxy/anthropic')).toBe('https://host/proxy/anthropic');
    expect(checkBaseUrl('gateway', 'https://host/proxy/anthropic/')).toBe('https://host/proxy/anthropic');
    expect(checkBaseUrl('gateway', 'http://localhost:8080')).toBe('http://localhost:8080');
  });

  it('keeps /v1 on an OpenAI-compatible endpoint, which needs it', () => {
    expect(checkBaseUrl('openai-compatible', 'http://localhost:11434/v1')).toBe('http://localhost:11434/v1');
  });

  it('allows a gateway without a URL and requires one for OpenAI-compatible', () => {
    expect(checkBaseUrl('gateway', '')).toBeNull();
    expect(() => checkBaseUrl('openai-compatible', ' ')).toThrow(
      expect.objectContaining({ code: 'base_url_required' }),
    );
  });

  it('still refuses an invalid URL, another scheme, credentials and a query', () => {
    for (const raw of ['not a url', 'ftp://host/v1', 'http://user:pass@host/v1', 'http://host/v1?x=1'])
      expect(() => checkBaseUrl('gateway', raw)).toThrow(
        expect.objectContaining({ code: 'invalid_base_url' }),
      );
  });
});
