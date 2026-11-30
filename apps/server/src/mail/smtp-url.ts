/**
 * Card 20: nodemailer's `smtp:` scheme sets `secure: false` explicitly, so port 465 (implicit TLS) never gets a greeting
 * and every send fails with "Greeting never received". `smtp://...:465` is therefore sent as `smtps://`, unless the URL
 * says `?secure=false`, in any case (a plaintext server on 465, kept as written). `?secure=true` does not help on `smtp:`
 * (nodemailer ignores a query key the scheme already set), so it is upgraded too.
 *
 * Only the scheme text is swapped: the URL is never re-serialised, so the password's percent-encoding stays byte for byte
 * as written. No dependencies, so `config.ts` can use it without loading nodemailer.
 */
export function smtpTransportUrl(raw: string): { url: string; upgraded: boolean } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { url: raw, upgraded: false };
  }
  if (u.protocol !== 'smtp:' || u.port !== '465' || u.searchParams.get('secure')?.toLowerCase() === 'false')
    return { url: raw, upgraded: false };
  const url = raw.replace(/^smtp:/i, 'smtps:');
  return { url, upgraded: url !== raw };
}
