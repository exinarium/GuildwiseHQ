import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ANALYTICS_SCRIPT_PATH } from './public-analytics.ts';

/**
 * The self-hosted loader behind `<script src="/assets/analytics.js" data-measurement-id="G-...">` (no inline script, so
 * script-src never needs 'unsafe-inline'). It does nothing at all when the browser sends Global Privacy Control or Do Not
 * Track. Otherwise: Consent Mode v2 defaults (analytics only, every advertising purpose denied), Google signals and ad
 * personalisation off, the page address without its query (only the utm_* parameters are kept, so no token in a URL
 * leaves the site), and `config` sends the one page_view. gtag() must push the `arguments` object: gtag.js ignores arrays.
 */
export const ANALYTICS_JS = `(function () {
  'use strict';
  if (window.__gwAnalytics) return;
  var el = document.currentScript || document.querySelector('script[data-measurement-id]');
  var id = el && el.getAttribute('data-measurement-id');
  if (!id || !/^G-[A-Z0-9]{4,16}$/.test(id)) return;
  var nav = window.navigator || {};
  if (nav.globalPrivacyControl === true) return;
  var dnt = nav.doNotTrack || window.doNotTrack || nav.msDoNotTrack;
  if (dnt === '1' || dnt === 'yes') return;
  window.__gwAnalytics = true;
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  gtag('consent', 'default', {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied'
  });
  gtag('js', new Date());
  var loc = window.location;
  var q = new URLSearchParams(loc.search), keep = new URLSearchParams();
  ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach(function (k) {
    var v = q.get(k);
    if (v) keep.set(k, v);
  });
  var qs = keep.toString();
  gtag('config', id, {
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    page_location: loc.origin + loc.pathname + (qs ? '?' + qs : '')
  });
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
  document.head.appendChild(s);
})();
`;

const ETAG = `"${createHash('sha1').update(ANALYTICS_JS).digest('base64url')}"`;

/**
 * `GET /assets/analytics.js`, registered in every deployment (with or without the web build). Nothing references it
 * unless a page carries the tag. The web dist must never hold a file of the same name: the static plugin would register
 * the same route and the boot fails.
 */
export function analyticsRoutes() {
  return async (app: FastifyInstance) => {
    app.get(ANALYTICS_SCRIPT_PATH, async (req, reply) => {
      void reply
        .header('content-type', 'text/javascript; charset=utf-8')
        .header('cache-control', 'public, max-age=3600')
        .header('etag', ETAG);
      if (req.headers['if-none-match'] === ETAG) return reply.code(304).send();
      return reply.send(ANALYTICS_JS);
    });
  };
}
