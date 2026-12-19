import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderReceiptHtml } from '../src/notify/receipt.ts';
import type { Order } from '../src/orders/store.ts';
import { escapeHtml } from '../src/util/html.ts';

const order: Order = {
  id: 'o1',
  shopId: 'shop-a',
  createdAt: new Date('2026-03-01T10:00:00Z'),
  status: 'paid',
  currency: 'EUR',
  customerName: 'Sam <Example>',
  lines: [{ sku: 'MUG-01', quantity: 2, vatRate: 21 }],
  discountCents: 0,
  totalCents: 2500,
};

test('escapes HTML special characters', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

test('renders the receipt with escaped customer name and total', () => {
  const html = renderReceiptHtml(order, 'Corner & Co');
  assert.match(html, /<h1>Corner &amp; Co<\/h1>/);
  assert.match(html, /Sam &lt;Example&gt;/);
  assert.match(html, /MUG-01 &times; 2/);
  assert.match(html, /Total: €25\.00/);
});
