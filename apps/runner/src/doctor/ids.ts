import type { Evaluated } from './types.ts';

/** A kebab slug for the instance part of an id: lowercase, runs of other characters to `-`, at most 60 characters. */
export function slug(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return out || 'x';
}

export const instanceId = (base: string, key: string): string => `${base}:${slug(key)}`;

/** Makes the ids of one run unique: the second `x` becomes `x-2`, then `x-3`, ... (on the instance part when there is one). */
export function uniqueIds(evals: Evaluated[]): Evaluated[] {
  const seen = new Set<string>();
  return evals.map((e) => {
    let id = e.record.id;
    for (let n = 2; seen.has(id); n++) id = `${e.record.id}-${n}`;
    seen.add(id);
    return id === e.record.id ? e : { ...e, record: { ...e.record, id } };
  });
}
