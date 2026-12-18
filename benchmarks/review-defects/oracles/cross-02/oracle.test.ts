import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';
import { buildInvoice } from '../src/orders/invoice.ts';

test('invoice lines are priced in cents', () => {
  const catalog = new Catalog([{ sku: 'MUG-01', name: 'Blue mug', priceCents: 1250, currency: 'EUR', active: true }]);
  const invoice = buildInvoice(
    {
      id: 'o1',
      shopId: 'shop-a',
      createdAt: new Date('2026-03-01T10:00:00Z'),
      status: 'paid',
      currency: 'EUR',
      customerName: 'Sam Example',
      lines: [{ sku: 'MUG-01', quantity: 2, vatRate: 21 }],
      discountCents: 0,
      totalCents: 2500,
    },
    catalog,
  );
  assert.equal(invoice.lines[0]?.unitPriceCents, 1250);
  assert.equal(invoice.totalCents, 2500);
});
