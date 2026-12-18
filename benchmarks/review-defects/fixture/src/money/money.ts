export type Currency = 'EUR' | 'USD';

export interface Money {
  cents: number;
  currency: Currency;
}

const SYMBOLS: Record<Currency, string> = { EUR: '€', USD: '$' };

export function money(cents: number, currency: Currency): Money {
  if (!Number.isInteger(cents)) throw new RangeError(`Amounts are whole cents, got ${cents}`);
  return { cents, currency };
}

export function add(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new Error(`Cannot add ${a.currency} to ${b.currency}`);
  return { cents: a.cents + b.cents, currency: a.currency };
}

export function multiply(m: Money, factor: number): Money {
  return { cents: Math.round(m.cents * factor), currency: m.currency };
}

export function sum(items: readonly Money[], currency: Currency): Money {
  return items.reduce((acc, m) => add(acc, m), money(0, currency));
}

export function formatMoney(m: Money): string {
  const sign = m.cents < 0 ? '-' : '';
  const abs = Math.abs(m.cents);
  const whole = Math.floor(abs / 100).toLocaleString('en-US');
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${SYMBOLS[m.currency]}${whole}.${fraction}`;
}

/**
 * Splits `totalCents` over the weights in proportion. Cents left over after rounding down go to the first parts,
 * one each. The result has one entry per weight, in the order of the weights.
 */
export function allocate(totalCents: number, weights: readonly number[]): number[] {
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (weights.length === 0 || totalWeight <= 0) throw new RangeError('allocate needs a positive total weight');
  const parts = weights.map((w) => Math.floor((totalCents * w) / totalWeight));
  let rest = totalCents - parts.reduce((acc, p) => acc + p, 0);
  for (let i = 0; rest > 0; i = (i + 1) % parts.length) {
    parts[i] = (parts[i] ?? 0) + 1;
    rest--;
  }
  return parts;
}
