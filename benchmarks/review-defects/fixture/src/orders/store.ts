import type { Currency } from '../money/money.ts';

export type OrderStatus = 'open' | 'paid' | 'refunded';

export interface OrderLine {
  sku: string;
  quantity: number;
  /** VAT rate in percent, included in the price. */
  vatRate: number;
}

export interface Order {
  id: string;
  shopId: string;
  createdAt: Date;
  status: OrderStatus;
  currency: Currency;
  customerName: string;
  lines: OrderLine[];
  discountCents: number;
  totalCents: number;
  note?: string;
  invoiceNumber?: number;
}

export class OrderStore {
  private readonly orders = new Map<string, Order>();

  save(order: Order): void {
    this.orders.set(order.id, order);
  }

  get(id: string): Order | undefined {
    return this.orders.get(id);
  }

  /** The orders of one shop, oldest first. */
  listOrders(shopId: string): Order[] {
    return [...this.orders.values()]
      .filter((o) => o.shopId === shopId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }
}
