import { describe, expect, it } from 'vitest';
import { DomainEventSchema, streamId } from '../src/index.ts';

const BY = '0b0f5f0e-6f0e-4c1f-8b9a-1d2e3f4a5b6c';
const parse = (payload: unknown) =>
  DomainEventSchema.safeParse({ type: 'AnalyticsReportingChanged', payload });
const CHANGES = [
  'propertyId',
  'clientId',
  'clientSecretReplaced',
  'connected',
  'disconnected',
  'reconnectNeeded',
];

describe('AnalyticsReportingChanged', () => {
  it.each(CHANGES)('accepts change %s', (c) => {
    expect(parse({ change: [c], by: BY }).success).toBe(true);
  });

  it('accepts a system change (by null) and an omitted, null or numeric propertyId', () => {
    expect(parse({ change: ['reconnectNeeded'], by: null }).success).toBe(true);
    expect(parse({ change: ['propertyId'], propertyId: null, by: BY }).success).toBe(true);
    expect(parse({ change: ['propertyId'], propertyId: '1'.repeat(20), by: BY }).success).toBe(true);
    expect(parse({ change: CHANGES, propertyId: '123456', by: BY, meta: { ip: '1.2.3.4' } }).success).toBe(
      true,
    );
  });

  it('rejects an empty or unknown change, a bad propertyId and a missing by', () => {
    expect(parse({ change: [], by: BY }).success).toBe(false);
    expect(parse({ change: ['token'], by: BY }).success).toBe(false);
    expect(parse({ by: BY }).success).toBe(false);
    expect(parse({ change: ['connected'] }).success).toBe(false);
    for (const p of ['abc', '12a', '', '1'.repeat(21)]) {
      expect(parse({ change: ['propertyId'], propertyId: p, by: BY }).success).toBe(false);
    }
  });

  it('strips secret-like keys and has no field that can hold a credential', () => {
    const r = parse({
      change: ['clientId'],
      by: BY,
      clientSecret: 's3cret',
      refreshToken: 't',
      clientId: 'x',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(Object.keys((r.data as any).payload).sort()).toEqual(['by', 'change']);
    }
  });

  it('has the platform stream id', () => {
    expect(streamId.analyticsReporting()).toBe('analytics-reporting');
  });
});
