import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Order } from '../src/orders/store.ts';
import { salesForDay } from '../src/reports/sales.ts';

function order(id: string, createdAt: string): Order {
  return {
    id,
    shopId: 'shop-a',
    createdAt: new Date(createdAt),
    status: 'paid',
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents: 1000,
  };
}

test('a day runs from local midnight to local midnight', () => {
  const orders = [order('late', '2026-03-10T23:30:00Z'), order('early', '2026-03-09T23:30:00Z')];
  const tenth = salesForDay(orders, '2026-03-10', 'Europe/Amsterdam', 'EUR');
  const eleventh = salesForDay(orders, '2026-03-11', 'Europe/Amsterdam', 'EUR');
  assert.equal(tenth.orders, 1);
  assert.equal(eleventh.orders, 1);
  assert.equal(salesForDay(orders, '2026-03-10', 'America/New_York', 'EUR').orders, 1);
});
