import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Order } from '../src/orders/store.ts';
import { averageOrderValue } from '../src/reports/sales.ts';

test('a shop without paid orders shows 0', () => {
  assert.deepEqual(averageOrderValue([], 'EUR'), { cents: 0, currency: 'EUR' });
  const refunded: Order = {
    id: 'o1',
    shopId: 'shop-a',
    createdAt: new Date('2026-03-10T12:00:00Z'),
    status: 'refunded',
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents: 1000,
  };
  assert.deepEqual(averageOrderValue([refunded], 'EUR'), { cents: 0, currency: 'EUR' });
});
