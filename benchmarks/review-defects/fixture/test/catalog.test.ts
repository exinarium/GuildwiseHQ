import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog, type Product } from '../src/catalog/products.ts';
import { searchProducts } from '../src/catalog/search.ts';

const products: Product[] = [
  { sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true },
  { sku: 'MUG-02', name: 'Red mug', priceCents: 1250, currency: 'EUR', active: false },
  { sku: 'TEA-01', name: 'Green tea', priceCents: 499, currency: 'EUR', active: true },
  { sku: 'TEA-02', name: 'Black tea', priceCents: 450, currency: 'EUR', active: true },
];

test('finds a product by SKU', () => {
  const catalog = new Catalog(products);
  assert.equal(catalog.findBySku('TEA-01')?.name, 'Green tea');
  assert.equal(catalog.findBySku(' TEA-01 ')?.name, 'Green tea');
});

test('lists active products only', () => {
  const catalog = new Catalog(products);
  assert.deepEqual(
    catalog.listActive().map((p) => p.sku),
    ['MUG-01', 'TEA-01', 'TEA-02'],
  );
});

test('searches names case-insensitively, sorted by name', () => {
  assert.deepEqual(
    searchProducts(products, 'TEA').map((p) => p.name),
    ['Black tea', 'Green tea'],
  );
});

test('leaves out inactive products unless asked', () => {
  assert.equal(searchProducts(products, 'mug').length, 1);
  assert.equal(searchProducts(products, 'mug', { includeInactive: true }).length, 2);
});

test('an empty query matches every active product', () => {
  assert.equal(searchProducts(products, '  ').length, 3);
});
