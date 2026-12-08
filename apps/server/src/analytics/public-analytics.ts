import { escapeHtml, MEASUREMENT_ID_RE } from '@aom/shared';
import type { Ctx } from '../context.ts';

/**
 * The optional analytics tag of the public pages (blog, releases and the static pages an extension names). The core
 * ships none: nothing here does anything unless an extension's `publicAnalytics` returns a valid Measurement ID.
 */

/** A GA4 Measurement ID. No trimming: a value with spaces or a trailing newline counts as off. */
export const MEASUREMENT_ID = MEASUREMENT_ID_RE;
/**
 * Internal flag a route sets on a page that carries the tag; the onSend hook of app.ts always removes it and widens the
 * CSP with the fixed sources below. A flag, never a value: no header value ever becomes a CSP source.
 */
export const ANALYTICS_HEADER = 'x-aom-analytics';
export const ANALYTICS_SCRIPT_PATH = '/assets/analytics.js';
export const ANALYTICS_HOOK_TIMEOUT_MS = 1000;
export const GA_SCRIPT_SRC = ['https://www.googletagmanager.com'] as const;
export const GA_CONNECT_IMG_SRC = [
  'https://*.google-analytics.com',
  'https://*.analytics.google.com',
  'https://*.googletagmanager.com',
] as const;

/** The valid Measurement ID for this request, or null (no hook, null, invalid, a throw or a timeout: fail closed). */
export async function publicAnalyticsId(
  ctx: Ctx,
  timeoutMs = ANALYTICS_HOOK_TIMEOUT_MS,
): Promise<string | null> {
  const ext = ctx.ext.list.find((e) => e.publicAnalytics);
  if (!ext?.publicAnalytics) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([
      ext.publicAnalytics(ctx),
      new Promise<'timeout'>((res) => {
        timer = setTimeout(() => res('timeout'), timeoutMs);
      }),
    ]);
    if (r === 'timeout') {
      ctx.log.debug('publicAnalytics timed out: page served without analytics');
      return null;
    }
    const id = (r as { measurementId?: unknown } | null | undefined)?.measurementId;
    return typeof id === 'string' && MEASUREMENT_ID.test(id) ? id : null;
  } catch (err) {
    ctx.log.warn({ err }, 'publicAnalytics failed: page served without analytics');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Puts the one tag before the first `</head>`; null when the page has none (the caller then serves it unchanged). */
export function withAnalyticsTag(html: string, id: string): string | null {
  if (!MEASUREMENT_ID.test(id)) return null;
  const i = html.search(/<\/head>/i);
  if (i < 0) return null;
  const tag = `<script src="${ANALYTICS_SCRIPT_PATH}" data-measurement-id="${escapeHtml(id)}" defer></script>`;
  return html.slice(0, i) + tag + html.slice(i);
}
