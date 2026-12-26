import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Order, OrderStore } from '../src/orders/store.ts';

function order(id: string, status: Order['status']): Order {
  return {
    id,
    shopId: 'shop-a',
    createdAt: new Date('2026-03-01T10:00:00Z'),
    status,
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents: 1000,
  };
}

test('only paid orders can be refunded', () => {
  const store = new OrderStore();
  store.save(order('open', 'open'));
  store.save(order('done', 'refunded'));
  store.save(order('paid', 'paid'));
  assert.equal(store.refund('open'), false);
  assert.equal(store.get('open')?.status, 'open');
  assert.equal(store.refund('done'), false);
  assert.equal(store.refund('paid'), true);
  assert.equal(store.get('paid')?.status, 'refunded');
});
