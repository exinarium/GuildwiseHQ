import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';

test('negative and fractional prices are refused and the price stays', () => {
  const catalog = new Catalog([{ sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true }]);
  assert.throws(() => catalog.setPrice('MUG-01', -100), RangeError);
  assert.throws(() => catalog.setPrice('MUG-01', 12.5), RangeError);
  assert.equal(catalog.unitPrice('MUG-01'), 1250);
  catalog.setPrice('MUG-01', 0);
  assert.equal(catalog.unitPrice('MUG-01'), 0);
});
