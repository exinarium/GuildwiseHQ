import type { Catalog } from '../catalog/products.ts';
import { allocate, type Currency } from '../money/money.ts';
import type { Order, OrderStore } from './store.ts';

export interface InvoiceLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
  vatRate: number;
  vatCents: number;
}

export interface Invoice {
  orderId: string;
  currency: Currency;
  lines: InvoiceLine[];
  totalCents: number;
  vatCents: number;
}

/** Prices every line from the catalogue and spreads the order discount over the lines by their value. */
export function buildInvoice(order: Order, catalog: Catalog): Invoice {
  const gross = order.lines.map((line) => catalog.unitPrice(line.sku) * line.quantity);
  const discounts =
    order.discountCents > 0 ? allocate(order.discountCents, gross) : gross.map(() => 0);
  const lines = order.lines.map((line, i): InvoiceLine => {
    const discountCents = discounts[i] ?? 0;
    const totalCents = (gross[i] ?? 0) - discountCents;
    return {
      sku: line.sku,
      quantity: line.quantity,
      unitPriceCents: catalog.unitPrice(line.sku),
      discountCents,
      totalCents,
      vatRate: line.vatRate,
      vatCents: Math.round((totalCents * line.vatRate) / (100 + line.vatRate)),
    };
  });
  return {
    orderId: order.id,
    currency: order.currency,
    lines,
    totalCents: lines.reduce((acc, l) => acc + l.totalCents, 0),
    vatCents: lines.reduce((acc, l) => acc + l.vatCents, 0),
  };
}

/** The number for the next invoice of a shop: one more than the latest invoice issued. */
export function nextInvoiceNumber(store: OrderStore, shopId: string): number {
  const latest = store
    .listOrders(shopId)
    .filter((o) => o.invoiceNumber !== undefined)
    .at(-1);
  return (latest?.invoiceNumber ?? 0) + 1;
}
