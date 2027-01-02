import { cleanText, shorten } from './watch-text.ts';

/** A notification body: one plain line of at most `max` characters (word boundary), no code, no secrets, no paths or ids. */
export function safeBody(text: string | null | undefined, max = 160): string {
  return shorten(cleanText(text), max);
}
