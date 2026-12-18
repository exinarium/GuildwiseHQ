import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextInvoiceNumber } from '../src/orders/invoice.ts';
import { OrderStore } from '../src/orders/store.ts';

test('the next invoice number follows the latest invoice', () => {
  const store = new OrderStore();
  for (const n of [1, 2, 3]) {
    store.save({
      id: `o${n}`,
      shopId: 'shop-a',
      createdAt: new Date(`2026-03-0${n}T10:00:00Z`),
      status: 'paid',
      currency: 'EUR',
      customerName: 'Sam Example',
      lines: [],
      discountCents: 0,
      totalCents: 1000,
      invoiceNumber: n,
    });
  }
  assert.equal(nextInvoiceNumber(store, 'shop-a'), 4);
});
