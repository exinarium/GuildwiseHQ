import type { Catalog } from '../catalog/products.ts';
import { type Currency, type Money, money } from '../money/money.ts';

export interface CartLine {
  sku: string;
  quantity: number;
}

export interface Cart {
  currency: Currency;
  lines: CartLine[];
}

export type AddLineResult =
  | { ok: true }
  | { ok: false; reason: 'unknown_sku' | 'inactive' | 'invalid_quantity' | 'currency' };

export function createCart(currency: Currency): Cart {
  return { currency, lines: [] };
}

export function addLine(cart: Cart, catalog: Catalog, sku: string, quantity: number): AddLineResult {
  if (!Number.isInteger(quantity) || quantity <= 0) return { ok: false, reason: 'invalid_quantity' };
  const product = catalog.findBySku(sku);
  if (!product) return { ok: false, reason: 'unknown_sku' };
  if (!product.active) return { ok: false, reason: 'inactive' };
  if (product.currency !== cart.currency) return { ok: false, reason: 'currency' };
  const existing = cart.lines.find((l) => l.sku === product.sku);
  if (existing) existing.quantity += quantity;
  else cart.lines.push({ sku: product.sku, quantity });
  return { ok: true };
}

export function cartTotal(cart: Cart, catalog: Catalog): Money {
  let cents = 0;
  for (const line of cart.lines) {
    const product = catalog.findBySku(line.sku);
    if (product) cents += product.priceCents * line.quantity;
  }
  return money(cents, cart.currency);
}
