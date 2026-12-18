export interface DiscountCode {
  code: string;
  kind: 'percent' | 'fixed';
  /** Percent (0-100) for `percent`, cents for `fixed`. */
  value: number;
  validFrom: Date;
  validUntil: Date;
}

export type DiscountResult =
  | { ok: true; discountCents: number }
  | { ok: false; reason: 'unknown_code' | 'not_started' | 'expired' };

export function applyDiscount(
  codes: readonly DiscountCode[],
  code: string,
  subtotalCents: number,
  now: Date,
): DiscountResult {
  const wanted = code.trim().toUpperCase();
  const found = codes.find((c) => c.code.toUpperCase() === wanted);
  if (!found) return { ok: false, reason: 'unknown_code' };
  if (now < found.validFrom) return { ok: false, reason: 'not_started' };
  if (now >= found.validUntil) return { ok: false, reason: 'expired' };
  const raw = found.kind === 'percent' ? Math.round((subtotalCents * found.value) / 100) : found.value;
  return { ok: true, discountCents: Math.min(raw, subtotalCents) };
}
