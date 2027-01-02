import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';
import { addLine, createCart, setQuantity } from '../src/orders/cart.ts';

const catalog = new Catalog([
  { sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true },
  { sku: 'TEA-01', name: 'Green tea', priceCents: 450, currency: 'EUR', active: true },
]);

test('quantity 0 removes the line', () => {
  const cart = createCart('EUR');
  addLine(cart, catalog, 'MUG-01', 2);
  addLine(cart, catalog, 'TEA-01', 1);
  assert.deepEqual(setQuantity(cart, 'MUG-01', 0), { ok: true });
  assert.deepEqual(cart.lines, [{ sku: 'TEA-01', quantity: 1 }]);
});
