import { type Currency, type Money, money, sum } from '../money/money.ts';
import type { Order } from '../orders/store.ts';

export function paidOrders(orders: readonly Order[], currency: Currency): Order[] {
  return orders.filter((o) => o.status === 'paid' && o.currency === currency);
}

/** Total of the paid orders in one currency. */
export function totalSales(orders: readonly Order[], currency: Currency): Money {
  return sum(
    paidOrders(orders, currency).map((o) => money(o.totalCents, o.currency)),
    currency,
  );
}
