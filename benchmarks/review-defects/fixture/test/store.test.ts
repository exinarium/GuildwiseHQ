import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Order, OrderStore } from '../src/orders/store.ts';

function order(id: string, shopId: string, createdAt: string): Order {
  return {
    id,
    shopId,
    createdAt: new Date(createdAt),
    status: 'paid',
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents: 1000,
  };
}

test('lists the orders of one shop, oldest first', () => {
  const store = new OrderStore();
  store.save(order('o2', 'shop-a', '2026-03-02T10:00:00Z'));
  store.save(order('o1', 'shop-a', '2026-03-01T10:00:00Z'));
  store.save(order('o3', 'shop-b', '2026-03-01T09:00:00Z'));
  assert.deepEqual(
    store.listOrders('shop-a').map((o) => o.id),
    ['o1', 'o2'],
  );
});

test('saving an order with the same id replaces it', () => {
  const store = new OrderStore();
  store.save(order('o1', 'shop-a', '2026-03-01T10:00:00Z'));
  store.save({ ...order('o1', 'shop-a', '2026-03-01T10:00:00Z'), status: 'refunded' });
  assert.equal(store.get('o1')?.status, 'refunded');
  assert.equal(store.listOrders('shop-a').length, 1);
});
