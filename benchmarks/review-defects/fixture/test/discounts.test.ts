import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDiscount, type DiscountCode } from '../src/orders/discounts.ts';

const window = { validFrom: new Date('2026-01-01T00:00:00Z'), validUntil: new Date('2026-02-01T00:00:00Z') };
const codes: DiscountCode[] = [
  { code: 'WINTER10', kind: 'percent', value: 10, ...window },
  { code: 'FIVEOFF', kind: 'fixed', value: 500, ...window },
];
const now = new Date('2026-01-15T12:00:00Z');

test('applies a percentage code', () => {
  assert.deepEqual(applyDiscount(codes, 'winter10', 4000, now), { ok: true, discountCents: 400 });
});

test('applies a fixed code, never more than the subtotal', () => {
  assert.deepEqual(applyDiscount(codes, 'FIVEOFF', 4000, now), { ok: true, discountCents: 500 });
  assert.deepEqual(applyDiscount(codes, 'FIVEOFF', 300, now), { ok: true, discountCents: 300 });
});

test('refuses unknown, early and expired codes', () => {
  assert.deepEqual(applyDiscount(codes, 'SUMMER', 4000, now), { ok: false, reason: 'unknown_code' });
  assert.deepEqual(applyDiscount(codes, 'FIVEOFF', 4000, new Date('2025-12-31T23:59:59Z')), {
    ok: false,
    reason: 'not_started',
  });
  assert.deepEqual(applyDiscount(codes, 'FIVEOFF', 4000, window.validUntil), { ok: false, reason: 'expired' });
});
