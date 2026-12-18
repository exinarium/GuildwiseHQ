import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';
import { addLine, cartTotal, createCart } from '../src/orders/cart.ts';

const catalog = new Catalog([
  { sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true },
  { sku: 'MUG-02', name: 'Red mug', priceCents: 1250, currency: 'EUR', active: false },
  { sku: 'CUP-US', name: 'Travel cup', priceCents: 900, currency: 'USD', active: true },
]);

test('adds a line and merges the same SKU', () => {
  const cart = createCart('EUR');
  assert.deepEqual(addLine(cart, catalog, 'MUG-01', 1), { ok: true });
  assert.deepEqual(addLine(cart, catalog, 'MUG-01', 2), { ok: true });
  assert.deepEqual(cart.lines, [{ sku: 'MUG-01', quantity: 3 }]);
});

test('refuses inactive products, other currencies and bad quantities', () => {
  const cart = createCart('EUR');
  assert.deepEqual(addLine(cart, catalog, 'MUG-02', 1), { ok: false, reason: 'inactive' });
  assert.deepEqual(addLine(cart, catalog, 'CUP-US', 1), { ok: false, reason: 'currency' });
  assert.deepEqual(addLine(cart, catalog, 'MUG-01', 0), { ok: false, reason: 'invalid_quantity' });
  assert.deepEqual(addLine(cart, catalog, 'MUG-01', 1.5), { ok: false, reason: 'invalid_quantity' });
  assert.equal(cart.lines.length, 0);
});

test('totals the cart', () => {
  const cart = createCart('EUR');
  addLine(cart, catalog, 'MUG-01', 2);
  assert.deepEqual(cartTotal(cart, catalog), { cents: 2500, currency: 'EUR' });
});
