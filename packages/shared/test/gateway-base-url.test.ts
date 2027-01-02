import { describe, expect, it } from 'vitest';
import { backendDef, GATEWAY_V1_NOTE, normalizeGatewayBaseUrl } from '../src/index.ts';

describe('normalizeGatewayBaseUrl', () => {
  it.each([
    ['http://localhost:8080/v1', 'http://localhost:8080', true],
    ['http://localhost:8080/v1/', 'http://localhost:8080', true],
    ['http://localhost:8080/V1', 'http://localhost:8080', true],
    ['  http://localhost:8080/v1//  ', 'http://localhost:8080', true],
    ['https://openrouter.ai/api/v1', 'https://openrouter.ai/api', true],
    ['http://localhost:8080', 'http://localhost:8080', false],
    ['http://localhost:8080/', 'http://localhost:8080', false],
    ['https://host/proxy/anthropic', 'https://host/proxy/anthropic', false],
    ['https://host/proxy/anthropic/', 'https://host/proxy/anthropic', false],
    ['https://host/v10', 'https://host/v10', false],
    ['https://host/apiv1', 'https://host/apiv1', false],
    ['https://host/v1beta', 'https://host/v1beta', false],
    ['', '', false],
  ])('%j -> %j', (raw, url, removedV1) => {
    expect(normalizeGatewayBaseUrl(raw)).toEqual({ url, removedV1 });
  });

  it('treats a missing value as empty', () => {
    expect(normalizeGatewayBaseUrl(undefined)).toEqual({ url: '', removedV1: false });
    expect(normalizeGatewayBaseUrl(null)).toEqual({ url: '', removedV1: false });
  });

  it('removes one /v1 only', () => {
    expect(normalizeGatewayBaseUrl('http://h/v1/v1').url).toBe('http://h/v1');
  });

  it('has a note and hints that say /v1 is not needed and the token is optional', () => {
    expect(GATEWAY_V1_NOTE).toMatch(/\/v1 was removed/);
    const gw = backendDef('gateway');
    expect(gw?.fields.find((f) => f.key === 'baseUrl')?.hint).toMatch(/Without \/v1/);
    const token = gw?.fields.find((f) => f.key === 'authToken');
    expect(token?.optional).toBe(true);
    expect(token?.hint).toMatch(/server that needs none/);
  });
});
