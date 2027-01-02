import { describe, expect, it } from 'vitest';
import {
  API_SCOPE_IMPLIES,
  API_SCOPE_LABEL,
  API_SCOPES,
  CreateOrgApiKeyRequestSchema,
  decodeCursor,
  effectiveScopes,
  encodeCursor,
  isQuietFailing,
  keyMayChangeCard,
  OPERATOR_DISPLAY_SUFFIX,
  operatorName,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  pageLimit,
  publicOperatorName,
} from '../src/index.ts';

describe('the public operator name', () => {
  it('is api-key:<key name>, from the key name or the stored display name', () => {
    expect(operatorName('ci bot')).toBe('api-key:ci bot');
    expect(publicOperatorName(`ci bot${OPERATOR_DISPLAY_SUFFIX}`)).toBe('api-key:ci bot');
    expect(publicOperatorName('api-key:ci bot')).toBe('api-key:ci bot');
    expect(publicOperatorName('ci bot')).toBe('api-key:ci bot');
  });
});

const P = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const base = { name: 'Ops bot', scopes: ['board:read'], projectIds: [P] };

describe('API scopes', () => {
  it('has the scopes the card names', () => {
    for (const s of [
      'board:read',
      'cards:write',
      'desk:answer:environment',
      'desk:answer:all',
      'backlog:write',
      'ada:chat',
      'deploy:test',
      'events:subscribe',
    ])
      expect(API_SCOPES).toContain(s);
  });

  it('has a label and an implication entry for every scope', () => {
    for (const s of API_SCOPES) {
      expect(API_SCOPE_LABEL[s]).toBeTruthy();
      expect(API_SCOPE_IMPLIES[s]).toBeDefined();
    }
  });

  it('desk:answer:all covers desk:answer:environment', () => {
    expect(effectiveScopes(['desk:answer:all']).has('desk:answer:environment')).toBe(true);
  });

  it('desk:answer:environment does not cover desk:answer:all', () => {
    expect(effectiveScopes(['desk:answer:environment']).has('desk:answer:all')).toBe(false);
  });

  it('no write scope implies another write scope', () => {
    const writes = [
      'cards:write',
      'cards:comment',
      'backlog:write',
      'ada:chat',
      'regression:run',
      'deploy:test',
    ];
    for (const w of writes) {
      for (const other of writes) {
        if (other !== w) expect(effectiveScopes([w as never]).has(other as never)).toBe(false);
      }
    }
  });

  it('no scope implies events:subscribe or the other answer scope beyond the one rule', () => {
    for (const s of API_SCOPES) {
      expect(effectiveScopes([s]).has('events:subscribe')).toBe(s === 'events:subscribe');
    }
  });
});

describe('CreateOrgApiKeyRequestSchema', () => {
  it('accepts a valid request and defaults card access and the IP list', () => {
    const r = CreateOrgApiKeyRequestSchema.parse(base);
    expect(r.cardAccess).toBe('own');
    expect(r.ipAllowList).toEqual([]);
  });
  it('refuses an unknown scope', () => {
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, scopes: ['admin'] }).success).toBe(false);
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, scopes: ['*'] }).success).toBe(false);
  });
  it('refuses no scopes, no name, a bad name and no projects', () => {
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, scopes: [] }).success).toBe(false);
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, name: '  ' }).success).toBe(false);
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, name: '<script>' }).success).toBe(false);
    expect(CreateOrgApiKeyRequestSchema.safeParse({ ...base, projectIds: [] }).success).toBe(false);
  });
  it('names the operator api-key:<name>', () => {
    expect(operatorName('Ops bot')).toBe('api-key:Ops bot');
  });
});

describe('cursor paging', () => {
  it('round-trips a position', () => {
    const c = encodeCursor(['2026-12-20T10:00:00.000Z', 'abc']);
    expect(decodeCursor(c)).toEqual(['2026-12-20T10:00:00.000Z', 'abc']);
  });
  it('refuses garbage', () => {
    expect(decodeCursor('not a cursor')).toBeNull();
    expect(decodeCursor(Buffer.from('{"a":1}').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('[]').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('[{"a":1}]').toString('base64url'))).toBeNull();
  });
  it('limits default to 50 and cap at 200', () => {
    expect(pageLimit(undefined)).toBe(PAGE_DEFAULT_LIMIT);
    expect(pageLimit('abc')).toBe(PAGE_DEFAULT_LIMIT);
    expect(pageLimit('0')).toBe(PAGE_DEFAULT_LIMIT);
    expect(pageLimit('25')).toBe(25);
    expect(pageLimit('5000')).toBe(PAGE_MAX_LIMIT);
    expect(PAGE_DEFAULT_LIMIT).toBe(50);
    expect(PAGE_MAX_LIMIT).toBe(200);
  });
});

describe('keyMayChangeCard', () => {
  it("lets an 'all' key change any card and an 'own' key only its operator's cards", () => {
    expect(keyMayChangeCard({ cardAccess: 'all', operatorUserId: 'op' }, 'person')).toBe(true);
    expect(keyMayChangeCard({ cardAccess: 'all', operatorUserId: 'op' }, null)).toBe(true);
    expect(keyMayChangeCard({ cardAccess: 'own', operatorUserId: 'op' }, 'op')).toBe(true);
    expect(keyMayChangeCard({ cardAccess: 'own', operatorUserId: 'op' }, 'person')).toBe(false);
    expect(keyMayChangeCard({ cardAccess: 'own', operatorUserId: 'op' }, null)).toBe(false);
  });
});

describe('isQuietFailing', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
  it('switches off after 72 h failing with a delivery failed for good and nothing waiting', () => {
    expect(isQuietFailing({ consecutiveFailures: 1, failingSince: ago(72), pendingDeliveries: 0 }, now)).toBe(
      true,
    );
    expect(
      isQuietFailing({ consecutiveFailures: 1, failingSince: ago(71.9), pendingDeliveries: 0 }, now),
    ).toBe(false);
    expect(
      isQuietFailing({ consecutiveFailures: 0, failingSince: ago(100), pendingDeliveries: 0 }, now),
    ).toBe(false);
    expect(
      isQuietFailing({ consecutiveFailures: 3, failingSince: ago(100), pendingDeliveries: 1 }, now),
    ).toBe(false);
    expect(isQuietFailing({ consecutiveFailures: 1, failingSince: null, pendingDeliveries: 0 }, now)).toBe(
      false,
    );
  });
});
