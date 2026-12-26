import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';
import { addLine, createCart } from '../src/orders/cart.ts';

test('adding an unknown SKU to the cart is refused, not thrown', () => {
  const catalog = new Catalog([{ sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true }]);
  const cart = createCart('EUR');
  assert.deepEqual(addLine(cart, catalog, 'NOPE-1', 1), { ok: false, reason: 'unknown_sku' });
  assert.deepEqual(addLine(cart, catalog, 'MUG-01', 1), { ok: true });
});
