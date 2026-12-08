/**
 * Deploy target ids (UUIDs) are compared case-insensitively. Their canonical form is trimmed and lowercase. Every store
 * and compare of a target id goes through this module. It imports nothing, so schema.ts and grants.ts can both use it.
 */

/** The canonical form of a deploy target id: trimmed and lowercase. Null when it is not a usable string. */
export function normalizeTargetId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s ? s : null;
}

/** Does this deploy-target list hold `id` (in any case)? `id` must already be normalised. */
export function listsTarget(list: readonly string[], id: string): boolean {
  return list.some((t) => normalizeTargetId(t) === id);
}
