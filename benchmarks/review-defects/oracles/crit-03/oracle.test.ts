import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDiscount, type DiscountCode } from '../src/orders/discounts.ts';

const window = { validFrom: new Date('2026-01-01T00:00:00Z'), validUntil: new Date('2026-02-01T00:00:00Z') };
const codes: DiscountCode[] = [{ code: 'LOCAL15', kind: 'percent', value: 15, shopIds: ['shop-a'], ...window }];
const now = new Date('2026-01-15T12:00:00Z');

test('a shop code is refused in other shops with its own reason', () => {
  assert.deepEqual(applyDiscount(codes, 'LOCAL15', 4000, now, 'shop-b'), { ok: false, reason: 'other_shop' });
  assert.deepEqual(applyDiscount(codes, 'NOPE', 4000, now, 'shop-b'), { ok: false, reason: 'unknown_code' });
});
