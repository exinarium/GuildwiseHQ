import { formatMoney, money } from '../money/money.ts';
import type { Order } from '../orders/store.ts';
import { escapeHtml } from '../util/html.ts';

export function renderReceiptHtml(order: Order, shopName: string): string {
  const lines = order.lines
    .map((l) => `<li>${escapeHtml(l.sku)} &times; ${l.quantity}</li>`)
    .join('');
  return [
    `<h1>${escapeHtml(shopName)}</h1>`,
    `<p>Thank you for your order, ${escapeHtml(order.customerName)}.</p>`,
    `<ul>${lines}</ul>`,
    `<p>Total: ${escapeHtml(formatMoney(money(order.totalCents, order.currency)))}</p>`,
  ].join('\n');
}
