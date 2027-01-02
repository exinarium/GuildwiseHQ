import type { Product } from './products.ts';

export interface SearchOptions {
  includeInactive?: boolean;
}

/** Products whose name contains the query, case-insensitive, sorted by name. An empty query matches everything. */
export function searchProducts(
  products: readonly Product[],
  query: string,
  options: SearchOptions = {},
): Product[] {
  const q = query.trim().toLowerCase();
  return products
    .filter((p) => options.includeInactive || p.active)
    .filter((p) => q === '' || p.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
}
