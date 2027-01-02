/**
 * The value with its last `count` characters replaced by a fixed text: `A` repeated, or `B` repeated when that would give
 * the value back. The result therefore always differs from the input, keeps its length, and stays in the base64url (and
 * base62) alphabet, so a server refuses it for the signature, not for its format.
 *
 * It changes the text, not necessarily the decoded bytes: with count 1 on a 43-character base64url HMAC, `A` → `B` only
 * touches padding bits. The server's verifiers compare the signature text (render-io, public-forms tokens, signValue,
 * media-url), so a different text is a different signature.
 */
export function tamperEnd(value: string, count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > value.length) {
    throw new Error(`tamperEnd: count must be a whole number from 1 to ${value.length}, got ${count}`);
  }
  const head = value.slice(0, -count);
  const a = `${head}${'A'.repeat(count)}`;
  return a === value ? `${head}${'B'.repeat(count)}` : a;
}
