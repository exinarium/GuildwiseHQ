import { describe, expect, it } from 'vitest';
import {
  isMeasurementId,
  MEASUREMENT_ID_RE,
  MeasurementIdInputSchema,
  PatchPlatformSettingsRequestSchema,
  PlatformSettingsSchema,
} from '../src/index.ts';

const GOOD = ['G-ABC123XYZ', 'G-ABCD', `G-${'A'.repeat(16)}`, 'G-1234'];
const BAD = ['UA-12345-1', 'G-abc', 'G-123', `G-${'A'.repeat(17)}`, 'g-ABC123', 'G-ABC 123', ' G-ABC123', ''];

describe('Measurement ID rule', () => {
  it.each(GOOD)('accepts %s', (v) => {
    expect(isMeasurementId(v)).toBe(true);
    expect(MEASUREMENT_ID_RE.test(v)).toBe(true);
  });

  it.each(BAD)('rejects %j (no trimming, no case folding)', (v) => {
    expect(isMeasurementId(v)).toBe(false);
  });

  it('rejects anything that is not a string', () => {
    for (const v of [null, undefined, 42, { id: 'G-ABCD' }]) expect(isMeasurementId(v)).toBe(false);
  });
});

describe('Measurement ID input', () => {
  it('trims, and an empty value clears', () => {
    expect(MeasurementIdInputSchema.parse('  G-ABC123XYZ \n')).toBe('G-ABC123XYZ');
    expect(MeasurementIdInputSchema.parse('')).toBe('');
    expect(MeasurementIdInputSchema.parse('   ')).toBe('');
  });

  it.each(['UA-12345-1', 'G-abc', 'G-123', `G-${'A'.repeat(17)}`, 'g-ABC123', 'G-ABC 123'])(
    'refuses %s with a clear message',
    (v) => {
      const r = MeasurementIdInputSchema.safeParse(v);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0]?.message).toMatch(/Measurement ID like G-ABC123XYZ/);
    },
  );
});

describe('platform settings schemas', () => {
  it('the analytics fields are optional on GET (older servers still parse)', () => {
    const base = { supportEmail: null, contactEmail: null, notifyNewOrgs: false, notifyAuditEvents: false };
    expect(PlatformSettingsSchema.parse(base)).toEqual(base);
    expect(
      PlatformSettingsSchema.parse({ ...base, analyticsEnabled: true, analyticsMeasurementId: 'G-ABCD' }),
    ).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: 'G-ABCD' });
  });

  it('PATCH takes both fields and validates the ID', () => {
    expect(
      PatchPlatformSettingsRequestSchema.parse({
        analyticsEnabled: true,
        analyticsMeasurementId: ' G-ABCD ',
      }),
    ).toEqual({ analyticsEnabled: true, analyticsMeasurementId: 'G-ABCD' });
    expect(PatchPlatformSettingsRequestSchema.safeParse({ analyticsMeasurementId: 'G-abc' }).success).toBe(
      false,
    );
    expect(PatchPlatformSettingsRequestSchema.safeParse({ analyticsEnabled: 'yes' }).success).toBe(false);
  });
});
