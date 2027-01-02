import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Order } from '../src/orders/store.ts';
import { totalSales } from '../src/reports/sales.ts';
import { addDays, dayInZone } from '../src/util/dates.ts';

function order(id: string, totalCents: number, status: Order['status'], createdAt = '2026-03-10T12:00:00Z'): Order {
  return {
    id,
    shopId: 'shop-a',
    createdAt: new Date(createdAt),
    status,
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents,
  };
}

test('totals paid orders only', () => {
  const orders = [order('o1', 1000, 'paid'), order('o2', 2500, 'paid'), order('o3', 900, 'refunded')];
  assert.deepEqual(totalSales(orders, 'EUR'), { cents: 3500, currency: 'EUR' });
  assert.deepEqual(totalSales([], 'EUR'), { cents: 0, currency: 'EUR' });
});

test('date helpers', () => {
  assert.equal(addDays(new Date('2026-03-10T12:00:00Z'), 2).toISOString(), '2026-03-12T12:00:00.000Z');
  assert.equal(dayInZone(new Date('2026-03-10T23:30:00Z'), 'UTC'), '2026-03-10');
  assert.equal(dayInZone(new Date('2026-03-10T23:30:00Z'), 'Europe/Amsterdam'), '2026-03-11');
});
