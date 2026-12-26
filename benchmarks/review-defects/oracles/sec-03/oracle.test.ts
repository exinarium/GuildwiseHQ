import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderReceiptHtml } from '../src/notify/receipt.ts';
import type { Order } from '../src/orders/store.ts';

test('the delivery note is escaped', () => {
  const order: Order = {
    id: 'o1',
    shopId: 'shop-a',
    createdAt: new Date('2026-03-01T10:00:00Z'),
    status: 'paid',
    currency: 'EUR',
    customerName: 'Sam Example',
    lines: [],
    discountCents: 0,
    totalCents: 100,
    note: '<img src=x onerror=alert(1)>',
  };
  const html = renderReceiptHtml(order, 'Corner');
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});
