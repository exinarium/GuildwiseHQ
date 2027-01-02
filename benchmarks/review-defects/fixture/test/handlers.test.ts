import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { User } from '../src/accounts/users.ts';
import { type Deps, getOrder, getProduct, listOrders, refundOrder } from '../src/api/handlers.ts';
import { Catalog } from '../src/catalog/products.ts';
import { OrderStore } from '../src/orders/store.ts';
import { memoryFileSystem } from '../src/storage/files.ts';

function deps(): Deps {
  const store = new OrderStore();
  store.save({
    id: 'o1',
    shopId: 'shop-a',
    createdAt: new Date('2026-03-01T10:00:00Z'),
    status: 'paid',
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [{ sku: 'MUG-01', quantity: 1, vatRate: 21 }],
    discountCents: 0,
    totalCents: 1250,
  });
  const catalog = new Catalog([
    { sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true },
  ]);
  return { store, catalog, files: memoryFileSystem(), storageRoot: '/data' };
}

const staff: User = { id: 'u1', shopId: 'shop-a', email: 'staff@shop.example.test', role: 'staff', failedSignIns: 0 };
const viewer: User = { ...staff, id: 'u2', role: 'viewer' };
const otherShop: User = { ...staff, id: 'u3', shopId: 'shop-b', role: 'owner' };

test('lists the orders of the shop', () => {
  const res = listOrders({ user: staff, params: { shopId: 'shop-a' } }, deps());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { orders: [{ id: 'o1', status: 'paid', totalCents: 1250 }] });
});

test('refuses users of another shop and anonymous requests', () => {
  assert.equal(listOrders({ user: otherShop, params: { shopId: 'shop-a' } }, deps()).status, 403);
  assert.equal(listOrders({ params: { shopId: 'shop-a' } }, deps()).status, 401);
  assert.equal(getOrder({ user: otherShop, params: { shopId: 'shop-a', orderId: 'o1' } }, deps()).status, 403);
});

test('reads an order and answers 404 for an unknown one', () => {
  assert.equal(getOrder({ user: staff, params: { shopId: 'shop-a', orderId: 'o1' } }, deps()).status, 200);
  assert.equal(getOrder({ user: staff, params: { shopId: 'shop-a', orderId: 'nope' } }, deps()).status, 404);
});

test('staff can refund, viewers cannot', () => {
  const d = deps();
  assert.equal(refundOrder({ user: viewer, params: { shopId: 'shop-a', orderId: 'o1' } }, d).status, 403);
  assert.equal(refundOrder({ user: staff, params: { shopId: 'shop-a', orderId: 'o1' } }, d).status, 200);
  assert.equal(d.store.get('o1')?.status, 'refunded');
});

test('reads a product', () => {
  const res = getProduct({ user: viewer, params: { shopId: 'shop-a', sku: 'MUG-01' } }, deps());
  assert.equal(res.status, 200);
  assert.equal((res.body as { product: { name: string } }).product.name, 'Blue mug');
});
