import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from '../src/catalog/products.ts';
import { allocate } from '../src/money/money.ts';
import { buildInvoice } from '../src/orders/invoice.ts';

test('parts come back in the order of the weights', () => {
  assert.deepEqual(allocate(100, [2500, 1000]), [71, 29]);
});

test('the order discount lands on the right invoice lines', () => {
  const catalog = new Catalog([
    { sku: 'LAMP-1', name: 'Desk lamp', priceCents: 2500, currency: 'EUR', active: true },
    { sku: 'BOOK-1', name: 'Cook book', priceCents: 1000, currency: 'EUR', active: true },
  ]);
  const invoice = buildInvoice(
    {
      id: 'o1',
      shopId: 'shop-a',
      createdAt: new Date('2026-03-01T10:00:00Z'),
      status: 'paid',
      currency: 'EUR',
      customerName: 'Sam Example',
      lines: [
        { sku: 'LAMP-1', quantity: 1, vatRate: 21 },
        { sku: 'BOOK-1', quantity: 1, vatRate: 9 },
      ],
      discountCents: 100,
      totalCents: 3400,
    },
    catalog,
  );
  assert.ok(Math.abs((invoice.lines[0]?.discountCents ?? 0) - 71.43) < 1);
  assert.ok(Math.abs((invoice.lines[1]?.discountCents ?? 0) - 28.57) < 1);
});
