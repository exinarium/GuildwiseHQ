import type { Currency } from '../money/money.ts';

export interface Product {
  sku: string;
  name: string;
  priceCents: number;
  currency: Currency;
  active: boolean;
}

export class Catalog {
  private readonly bySku = new Map<string, Product>();

  constructor(products: readonly Product[] = []) {
    for (const product of products) this.add(product);
  }

  add(product: Product): void {
    this.bySku.set(product.sku, product);
  }

  findBySku(sku: string): Product | undefined {
    return this.bySku.get(sku.trim());
  }

  listActive(): Product[] {
    return [...this.bySku.values()].filter((p) => p.active);
  }

  /** Price of one unit, in cents. */
  unitPrice(sku: string): number {
    const product = this.findBySku(sku);
    if (!product) throw new Error(`No product with SKU ${sku}`);
    return product.priceCents;
  }
}
