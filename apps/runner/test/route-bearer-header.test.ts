import type { IncomingHttpHeaders } from 'node:http';
import { describe, expect, it } from 'vitest';
import { type ModelCredential, modelProxyPlan } from '../src/box/launch.ts';
import { bearerHeadersPresent, presentedBearer } from '../src/sandbox/egress-proxy.ts';

/**
 * GWP-560: a route may name the one header its session bearer arrives in (`bearerHeader`). Unset, the proxy reads `x-api-key`
 * first and then `authorization: Bearer`, as before; set, it reads only that header and refuses a request carrying the other one.
 */

const CASES: Record<string, IncomingHttpHeaders> = {
  'x-api-key only': { 'x-api-key': 'K' },
  'Bearer only': { authorization: 'Bearer B' },
  both: { 'x-api-key': 'K', authorization: 'Bearer B' },
  none: {},
  'SigV4 authorization with x-api-key': {
    'x-api-key': 'K',
    authorization: 'AWS4-HMAC-SHA256 Credential=AKID/20150830/us-east-1/bedrock/aws4_request',
  },
  'Basic authorization': { authorization: 'Basic dXNlcjpwdw==' },
  'x-goog-api-key only': { 'x-goog-api-key': 'G' },
  'x-api-key with x-goog-api-key': { 'x-api-key': 'K', 'x-goog-api-key': 'G' },
  'Bearer with x-goog-api-key': { authorization: 'Bearer B', 'x-goog-api-key': 'G' },
};

const results = (bearerHeader?: 'x-api-key' | 'authorization') =>
  Object.fromEntries(
    Object.entries(CASES).map(([k, h]) => [k, presentedBearer(bearerHeader ? { bearerHeader } : {}, h)]),
  );

describe('presentedBearer: the bearer a request presents on a route', () => {
  it('unset: as before, x-api-key first, then authorization: Bearer, then x-goog-api-key', () => {
    expect(results()).toEqual({
      'x-api-key only': 'K',
      'Bearer only': 'B',
      both: 'K',
      none: null,
      'SigV4 authorization with x-api-key': 'K',
      'Basic authorization': null,
      'x-goog-api-key only': 'G',
      'x-api-key with x-goog-api-key': 'K',
      'Bearer with x-goog-api-key': 'B',
    });
  });

  it("'x-api-key': only a request with x-api-key and no authorization header presents a bearer", () => {
    expect(results('x-api-key')).toEqual({
      'x-api-key only': 'K',
      'Bearer only': null,
      both: null,
      none: null,
      'SigV4 authorization with x-api-key': null,
      'Basic authorization': null,
      'x-goog-api-key only': null,
      'x-api-key with x-goog-api-key': null,
      'Bearer with x-goog-api-key': null,
    });
  });

  it("'authorization': only a Bearer with no x-api-key header presents a bearer", () => {
    expect(results('authorization')).toEqual({
      'x-api-key only': null,
      'Bearer only': 'B',
      both: null,
      none: null,
      'SigV4 authorization with x-api-key': null,
      'Basic authorization': null,
      'x-goog-api-key only': null,
      'x-api-key with x-goog-api-key': null,
      'Bearer with x-goog-api-key': null,
    });
  });

  it('an empty Bearer is no bearer', () => {
    expect(presentedBearer({ bearerHeader: 'authorization' }, { authorization: 'Bearer ' })).toBeNull();
    expect(presentedBearer({}, { authorization: 'Bearer ' })).toBeNull();
  });
});

describe('bearerHeadersPresent: the deny line names headers and the scheme, never a value', () => {
  it('lists the header names and the authorization scheme only', () => {
    expect(bearerHeadersPresent({})).toBe('none');
    expect(bearerHeadersPresent({ 'x-api-key': 'sk-ant-SECRET' })).toBe('x-api-key');
    expect(bearerHeadersPresent({ authorization: 'Bearer sk-ant-SECRET' })).toBe('authorization(Bearer)');
    const both = bearerHeadersPresent({
      'x-api-key': 'sk-ant-SECRET',
      authorization: 'AWS4-HMAC-SHA256 Credential=AKIDSECRET/x',
    });
    expect(both).toBe('x-api-key,authorization(AWS4-HMAC-SHA256)');
    expect(both).not.toContain('SECRET');
    expect(bearerHeadersPresent({ 'x-goog-api-key': 'AIzaSECRET' })).toBe('x-goog-api-key');
    // a long or odd scheme is cut to 20 safe characters
    expect(bearerHeadersPresent({ authorization: `${'X'.repeat(40)}:secret value` })).toBe(
      `authorization(${'X'.repeat(20)})`,
    );
    // a bare token (no scheme) is not logged, not even its first characters
    expect(bearerHeadersPresent({ authorization: 'sk-ant-SECRETTOKEN' })).toBe('authorization()');
  });
});

describe('the other model routes keep the default admission (no bearerHeader)', () => {
  it('api key, OAuth token, login, gateway and Vertex', () => {
    for (const c of [
      { kind: 'api_key', apiKey: 'k' },
      { kind: 'oauth_token', token: 't' },
      { kind: 'login', credentialsFile: '/nonexistent/.credentials.json' },
      {
        kind: 'gateway',
        baseUrl: 'http://127.0.0.1:4000',
        token: 't',
        authStyle: 'bearer',
        source: 'workstation',
      },
      {
        kind: 'vertex',
        projectId: 'p',
        region: 'us-east5',
        model: 'claude-sonnet-4-6',
        source: 'workstation',
        // never called while the plan is built
        tokens: {},
      },
    ] as unknown as ModelCredential[])
      expect(modelProxyPlan(c).route.bearerHeader).toBeUndefined();
  });
});
