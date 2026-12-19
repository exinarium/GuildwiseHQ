import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Product } from '../src/catalog/products.ts';
import { searchProducts } from '../src/catalog/search.ts';

const many: Product[] = Array.from({ length: 5 }, (_, i) => ({
  sku: `P-${i}`,
  name: `Product ${i}`,
  priceCents: 100,
  currency: 'EUR',
  active: true,
}));

test('page 1 is the first page', () => {
  assert.deepEqual(searchProducts(many, 'product', { page: 1, pageSize: 2 }).map((p) => p.name), ['Product 0', 'Product 1']);
  assert.deepEqual(searchProducts(many, 'product', { page: 3, pageSize: 2 }).map((p) => p.name), ['Product 4']);
});
