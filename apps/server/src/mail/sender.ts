import { parseAddress } from '@aom/shared';

/** A From value split into its display name (may be empty) and its address. */
export interface Sender {
  name: string;
  address: string;
}

/**
 * `{ name, address }` of a From value (`Name <a@b.c>`, `"Name" <a@b.c>` or `a@b.c`), or null when it has no valid
 * address. Outer quotes are dropped (also a whole value kept in literal quotes) and `\"`/`\\` are unescaped, so the
 * name can be handed to the mail library as an object and escaped there. Kept free of the mail library so the boot
 * checks (`configWarnings`) can use it.
 */
export function senderOf(raw: string | null | undefined): Sender | null {
  if (!raw) return null;
  // a whole value kept in literal quotes (`"Name <a@b.c>"`, as some .env files are written)
  const t = raw.trim();
  const s = /^(["'])(.*<[^<>]*>)\1$/.exec(t)?.[2]?.trim() ?? t;
  if (!parseAddress(s)) return null;
  const lt = s.indexOf('<');
  const address = (lt >= 0 ? s.slice(lt + 1, s.indexOf('>', lt)) : s).trim();
  let quoted = (lt > 0 ? s.slice(0, lt) : '').trim();
  if (quoted.length >= 2 && (quoted[0] === '"' || quoted[0] === "'") && quoted.endsWith(quoted[0]))
    quoted = quoted.slice(1, -1);
  const name = quoted
    .replace(/\\(.)/g, '$1')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return { name, address };
}

/** Same address (case-insensitive)? */
export function sameAddress(a: Sender, b: Sender): boolean {
  return a.address.toLowerCase() === b.address.toLowerCase();
}
