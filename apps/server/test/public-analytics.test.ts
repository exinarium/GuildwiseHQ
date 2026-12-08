import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANALYTICS_HEADER, GA_CONNECT_IMG_SRC, withAnalyticsTag } from '../src/analytics/public-analytics.ts';
import { ANALYTICS_JS } from '../src/analytics/script.ts';
import { contentSecurityPolicy } from '../src/app.ts';
import { useReleaseSource } from '../src/blog/releases.ts';
import { createExtensionHost, type ServerExtension } from '../src/extension.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { bearer, blogContent, makeKey } from './helpers/blog.ts';
import { closeAdminPool } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

const SLUG = 'analytics-fixed-article';
const CHANGELOG = `# Changelog\n\n## [Unreleased]\n\n## [2.1.0] - 2026-03-10\n\n### Added\n\n- A board that shows what is waiting on you.\n\n### Fixed\n\n- A slow page.\n\n## [2.0.0] - 2026-01-15\n\n### Added\n\n- The first public release.\n`;
const PLAIN_CSP = contentSecurityPolicy({ publicOrigin: 'http://aom.test', secureCookies: false });
const ID = 'G-TEST1234';
const TAG = `<script src="/assets/analytics.js" data-measurement-id="${ID}" defer></script>`;
const PUBLIC = ['/blog', '/blog/tag/automation', `/blog/${SLUG}`, '/releases', '/releases/2.1.0'];

let t: TestApp;
let s: TestApp;
let sa: { id: string; email: string; cookie: string };

/** What the stub extension's hook does on the next call. */
let hook: { mode: 'value'; value: unknown } | { mode: 'throw' } | { mode: 'hang' } = {
  mode: 'value',
  value: null,
};
let hookCalls = 0;
const setId = (value: unknown) => {
  hook = { mode: 'value', value: value === null ? null : { measurementId: value } };
};

const stub: ServerExtension = {
  name: 'analytics-stub',
  publicAnalytics: async () => {
    hookCalls++;
    if (hook.mode === 'throw') throw new Error('settings store down');
    if (hook.mode === 'hang') return new Promise<never>(() => {});
    return hook.value as { measurementId: string } | null;
  },
  publicAnalyticsPages: ['/', '/pricing'],
  publicPages: [
    { route: '/pricing', file: 'pricing.html' },
    { route: '/other', file: 'other.html' },
  ],
  // routes that set the internal flag themselves, to pin the onSend rules
  routes: [
    () => async (app) => {
      app.get('/test/flag', async (_req, reply) => reply.header(ANALYTICS_HEADER, '1').send('ok'));
      app.get('/test/flag-own-csp', async (_req, reply) =>
        reply
          .header(ANALYTICS_HEADER, '1')
          .header('content-security-policy', "default-src 'none'")
          .send('ok'),
      );
      app.get('/test/flag-frame', async (_req, reply) =>
        reply
          .header(ANALYTICS_HEADER, '1')
          .header('x-aom-frame-src', 'https://www.youtube-nocookie.com')
          .send('ok'),
      );
      app.get('/test/flag-error', async (_req, reply) =>
        reply.header(ANALYTICS_HEADER, '1').code(500).send({ error: 'boom' }),
      );
      app.get('/test/flag-throws', async (_req, reply) => {
        void reply.header(ANALYTICS_HEADER, '1');
        throw new Error('boom');
      });
    },
  ],
};

const get = (app: TestApp, url: string, headers: Record<string, string> = {}) =>
  app.app.inject({ method: 'GET', url, headers });

/** Dates move with the day the test runs: everything else must be byte for byte the same. */
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const normalise = (body: string) =>
  body
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, '<iso>')
    .replace(new RegExp(`\\b\\d{1,2} (${MONTHS}) \\d{4}\\b`, 'g'), '<date>');
const stableHeaders = (h: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(h).filter(([k]) => !['date', 'etag', 'content-length', 'connection'].includes(k)),
  );
const directive = (csp: string, name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
const tags = (body: string) => body.split('/assets/analytics.js').length - 1;

/** A tagged public page: one tag, the widened policy, never an unsafe source, never the internal header. */
function expectTagged(r: { body: string; headers: Record<string, unknown> }, what: string) {
  expect(tags(r.body), what).toBe(1);
  expect(r.body, what).toContain(TAG);
  const csp = String(r.headers['content-security-policy']);
  expect(directive(csp, 'script-src'), what).toBe("script-src 'self' https://www.googletagmanager.com");
  for (const host of GA_CONNECT_IMG_SRC) {
    expect(directive(csp, 'connect-src'), what).toContain(host);
    expect(directive(csp, 'img-src'), what).toContain(host);
  }
  expect(csp, what).not.toContain('unsafe-eval');
  expect(directive(csp, 'script-src'), what).not.toContain('unsafe-inline');
  expect(r.headers[ANALYTICS_HEADER], what).toBeUndefined();
  expect(r.headers['x-aom-frame-src'], what).toBeUndefined();
}

/** Never tagged: no tag in the body, no Google host anywhere in the policy, never the internal header. */
function expectPlain(r: { body: string; headers: Record<string, unknown> }, what: string) {
  expect(tags(r.body), what).toBe(0);
  expect(String(r.headers['content-security-policy'] ?? ''), what).not.toMatch(/google/);
  expect(r.headers[ANALYTICS_HEADER], what).toBeUndefined();
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'public-analytics-'));
  mkdirSync(join(dir, 'entries'));
  writeFileSync(join(dir, 'CHANGELOG.md'), CHANGELOG);
  useReleaseSource({ changelogPath: join(dir, 'CHANGELOG.md'), entriesDir: join(dir, 'entries') });
  t = await createTestApp();
  sa = await t.superAdminSession();
  const k = await makeKey(t, sa.cookie, ['blog:write']);
  const r = await t.req('POST', '/api/v1/blog/posts', {
    headers: bearer(k.secret),
    body: blogContent(SLUG, { tags: ['automation'] }),
  });
  expect(r.status).toBe(201);
  await ok(t.req('POST', `/api/platform/blog/posts/${r.body.id}/publish`, { cookie: sa.cookie }));

  // The same data served by a build with the stub extension and the web dist (landing, legal and extension pages).
  const dist = mkdtempSync(join(tmpdir(), 'public-analytics-web-'));
  const page = (title: string) =>
    `<!doctype html><html><head><title>${title}</title></head><body>${title}</body></html>`;
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>app</title></head><body><div id=root></div></body></html>',
  );
  for (const f of ['landing', 'privacy', 'pricing', 'other']) writeFileSync(join(dist, `${f}.html`), page(f));
  writeFileSync(join(dist, 'form.html'), page('form'));
  s = await createTestApp({
    reset: false,
    extensions: [stub],
    env: { AOM_SERVE_WEB: 'true', AOM_WEB_DIST: dist },
  });
});
afterAll(async () => {
  await s?.close();
  await t.close();
  useReleaseSource(null);
  await closeAdminPool();
});

describe('plain core (no analytics extension)', () => {
  it('serves the blog and release pages and their headers exactly as before', async () => {
    for (const url of ['/blog', `/blog/${SLUG}`, '/releases', '/releases/2.1.0']) {
      const r = await get(t, url);
      expect(r.statusCode, url).toBe(200);
      expect(normalise(r.body)).toMatchSnapshot(`body ${url}`);
      expect(stableHeaders(r.headers)).toMatchSnapshot(`headers ${url}`);
    }
  });

  it('keeps the default policy string exactly as it was', () => {
    expect(PLAIN_CSP).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://aom.test; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(
      contentSecurityPolicy({ publicOrigin: 'https://x.example', secureCookies: true }, [
        'https://pay.example',
      ]),
    ).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' wss://x.example; object-src 'none'; base-uri 'self'; form-action 'self' https://pay.example; frame-ancestors 'none'; upgrade-insecure-requests",
    );
  });

  it('the widened policy adds only the Google sources to script-src, img-src and connect-src', () => {
    expect(
      contentSecurityPolicy({ publicOrigin: 'http://aom.test', secureCookies: false }, [], {
        analytics: true,
      }),
    ).toBe(
      "default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com; font-src 'self'; connect-src 'self' ws://aom.test https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  it('serves the script but no page references it', async () => {
    const js = await get(t, '/assets/analytics.js');
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.body).toBe(ANALYTICS_JS);
    expect(
      (await get(t, '/assets/analytics.js', { 'if-none-match': String(js.headers.etag) })).statusCode,
    ).toBe(304);
    for (const url of PUBLIC) expectPlain(await get(t, url), url);
  });
});

describe('a hook that returns null', () => {
  it('gives the same bytes, policy and ETag as plain core', async () => {
    setId(null);
    for (const url of PUBLIC) {
      const a = await get(t, url);
      const b = await get(s, url);
      expect(b.statusCode, url).toBe(200);
      expect(b.body, url).toBe(a.body);
      expect(b.headers['content-security-policy'], url).toBe(PLAIN_CSP);
      expect(b.headers.etag, url).toBe(a.headers.etag);
      expect(b.headers[ANALYTICS_HEADER], url).toBeUndefined();
    }
    for (const url of ['/', '/pricing']) expectPlain(await get(s, url), url);
  });
});

describe('a valid Measurement ID', () => {
  it('tags the blog index, a topic, an article, the releases and a release, with the widened policy', async () => {
    setId(ID);
    for (const url of PUBLIC) {
      const r = await get(s, url);
      expect(r.statusCode, url).toBe(200);
      expectTagged(r, url);
      // the tag sits in <head>, before its end
      expect(r.body.indexOf(TAG), url).toBeLessThan(r.body.indexOf('</head>'));
    }
  });

  it('a revalidated page (304) carries the widened policy too', async () => {
    setId(ID);
    const first = await get(s, `/blog/${SLUG}`);
    const again = await get(s, `/blog/${SLUG}`, { 'if-none-match': String(first.headers.etag) });
    expect(again.statusCode).toBe(304);
    expect(directive(String(again.headers['content-security-policy']), 'script-src')).toContain(
      'googletagmanager',
    );
    expect(again.headers[ANALYTICS_HEADER]).toBeUndefined();
  });

  it('tags the landing page and a marked extension page, never the app shell or an unmarked page', async () => {
    setId(ID);
    const landing = await get(s, '/');
    expect(landing.body).toContain('<title>landing</title>');
    expect(landing.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(landing.headers['cache-control']).toBe('no-cache');
    expect(landing.headers.vary).toBe('Cookie');
    expectTagged(landing, '/');
    expectTagged(await get(s, '/pricing'), '/pricing');

    // a signed-in visitor gets the app at `/`: never the tag
    const app = await get(s, '/', { cookie: sa.cookie });
    expect(app.body).toContain('<div id=root>');
    expectPlain(app, '/ signed in');
    expect((await get(s, '/privacy')).body).toContain('<title>privacy</title>');
    expectPlain(await get(s, '/privacy'), '/privacy');
    expectPlain(await get(s, '/other'), '/other');
  });

  it('never touches the app, the API, the platform, forms, files, the feed or the message pages', async () => {
    setId(ID);
    const before = hookCalls;
    const urls: Array<[string, Record<string, string>?]> = [
      ['/cards/TOY-1', { cookie: sa.cookie }],
      ['/platform'],
      ['/platform/blog', { cookie: sa.cookie }],
      ['/api/health'],
      ['/api/blog/posts', { cookie: sa.cookie }],
      ['/f/Zz9_-Zz9_-Zz9_-Zz9_-Zz'],
      ['/blog/rss.xml'],
      ['/sitemap.xml'],
      ['/robots.txt'],
      ['/blog/no-such-article'],
      ['/blog/tag/no-such-topic'],
      ['/releases/9.9.9'],
      ['/blog/unsubscribe/not-a-valid-token-at-all'],
      ['/blog/cover/ai-agents.png'],
    ];
    for (const [url, headers] of urls) expectPlain(await get(s, url, headers), url);
    // none of them even asks the extension
    expect(hookCalls).toBe(before);
  });

  it('an uploaded blog image keeps its own sandboxed policy', async () => {
    setId(ID);
    const draft = await ok<{ id: string }>(
      s.req('POST', '/api/platform/blog/manual', {
        cookie: sa.cookie,
        body: {
          title: 'An analytics draft',
          summary: 'A short summary of the article that is long enough.',
          bodyMarkdown: 'Hello.',
          tags: [],
          slug: 'analytics-draft',
        },
      }),
      201,
    );
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const up = await s.app.inject({
      method: 'POST',
      url: `/api/platform/blog/posts/${draft.id}/images`,
      headers: { origin: 'http://aom.test', 'content-type': 'application/octet-stream', cookie: sa.cookie },
      payload: png,
    });
    expect(up.statusCode).toBe(201);
    const img = await get(s, JSON.parse(up.body).url, { cookie: sa.cookie });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expectPlain(img, 'blog image');
  });
});

describe('the internal flag', () => {
  it('is always removed; it widens only a 200 or 304 without a route policy, and composes with frame-src', async () => {
    const flag = await get(s, '/test/flag');
    expect(flag.headers['content-security-policy']).toContain('https://www.googletagmanager.com');
    const own = await get(s, '/test/flag-own-csp');
    expect(own.headers['content-security-policy']).toBe("default-src 'none'");
    const frame = await get(s, '/test/flag-frame');
    const csp = String(frame.headers['content-security-policy']);
    expect(csp).toContain('https://www.googletagmanager.com');
    expect(csp.endsWith('; frame-src https://www.youtube-nocookie.com')).toBe(true);
    for (const url of ['/test/flag-error', '/test/flag-throws']) {
      const r = await get(s, url);
      expect(r.statusCode, url).toBe(500);
      expect(r.headers['content-security-policy'], url).toBe(PLAIN_CSP);
    }
    for (const r of [flag, own, frame]) {
      expect(r.headers[ANALYTICS_HEADER]).toBeUndefined();
      expect(r.headers['x-aom-frame-src']).toBeUndefined();
    }
  });
});

describe('an invalid Measurement ID', () => {
  it.each([
    [''],
    ['UA-123'],
    ['G-abc'],
    ['G-ABC'],
    [`G-${'A'.repeat(17)}`],
    ['G-ABC123\n'],
    [' G-ABC123'],
    ['G-abc"><script>'],
    ['G-ABC1"><script>alert(1)</script>'],
    [42],
    [undefined],
  ])('%j renders no tag and the plain policy', async (value) => {
    setId(value);
    for (const url of ['/blog', `/blog/${SLUG}`, '/releases/2.1.0', '/']) {
      const r = await get(s, url);
      expect(r.statusCode, url).toBe(200);
      expectPlain(r, url);
      expect(r.body).not.toContain('<script>alert');
    }
  });

  it('a hook result without the field is off', async () => {
    hook = { mode: 'value', value: {} };
    expectPlain(await get(s, '/blog'), '/blog');
  });

  it('the tag helper refuses an invalid ID and a page without a head', () => {
    expect(withAnalyticsTag('<html><head></head></html>', 'G-abc"><x>')).toBeNull();
    expect(withAnalyticsTag('<html><body></body></html>', ID)).toBeNull();
    expect(withAnalyticsTag('<head><title>a</title></head><p></head></p>', ID)).toBe(
      `<head><title>a</title>${TAG}</head><p></head></p>`,
    );
  });
});

describe('per request', () => {
  it('follows the hook on the next request, without a restart, and the ETag follows', async () => {
    const seen: Array<string | undefined> = [];
    const etags = new Set<string>();
    for (const value of [null, 'G-AAAA1111', 'G-BBBB2222', null]) {
      setId(value);
      const r = await get(s, `/blog/${SLUG}`);
      const landing = await get(s, '/');
      seen.push(/data-measurement-id="([^"]+)"/.exec(r.body)?.[1]);
      expect(/data-measurement-id="([^"]+)"/.exec(landing.body)?.[1]).toBe(seen.at(-1));
      etags.add(String(r.headers.etag));
    }
    expect(seen).toEqual([undefined, 'G-AAAA1111', 'G-BBBB2222', undefined]);
    expect(etags.size).toBe(3);
  });
});

describe('fail closed', () => {
  it('a hook that throws gives the page without analytics and a 200', async () => {
    hook = { mode: 'throw' };
    for (const url of ['/blog', `/blog/${SLUG}`, '/releases', '/']) {
      const r = await get(s, url);
      expect(r.statusCode, url).toBe(200);
      expectPlain(r, url);
    }
  });

  it('a hook that never answers gives the page without analytics after the timeout', async () => {
    hook = { mode: 'hang' };
    const started = Date.now();
    const r = await get(s, '/blog');
    expect(r.statusCode).toBe(200);
    expectPlain(r, '/blog');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('createExtensionHost', () => {
  it('allows one analytics provider and only path-like pages', () => {
    const a = async () => null;
    expect(() =>
      createExtensionHost([
        { name: 'a', publicAnalytics: a },
        { name: 'b', publicAnalytics: a },
      ]),
    ).toThrow(/only one server extension may provide public analytics/);
    expect(() => createExtensionHost([{ name: 'a', publicAnalyticsPages: ['pricing'] }])).toThrow(
      /not a path/,
    );
    expect(() =>
      createExtensionHost([{ name: 'a', publicAnalyticsPages: [42 as unknown as string] }]),
    ).toThrow(/not a path/);
    const host = createExtensionHost([
      { name: 'a', publicAnalyticsPages: ['/'] },
      { name: 'b', publicAnalyticsPages: ['/pricing'] },
    ]);
    expect([...host.analyticsPages]).toEqual(['/', '/pricing']);
    expect(createExtensionHost().analyticsPages.size).toBe(0);
  });
});

describe('analytics.js', () => {
  function run(
    o: {
      id?: string | null;
      gpc?: boolean;
      dnt?: string;
      winDnt?: string;
      search?: string;
      noCurrentScript?: boolean;
      twice?: boolean;
    } = {},
  ) {
    const el = {
      getAttribute: (n: string) => (n === 'data-measurement-id' ? (o.id === undefined ? ID : o.id) : null),
    };
    const appended: Array<{ src?: string; async?: boolean }> = [];
    const window: Record<string, unknown> = {
      navigator: { globalPrivacyControl: o.gpc, doNotTrack: o.dnt },
      doNotTrack: o.winDnt,
      location: { origin: 'https://site.example', pathname: '/blog/a-post', search: o.search ?? '' },
    };
    const document = {
      currentScript: o.noCurrentScript ? null : el,
      querySelector: (sel: string) => (sel === 'script[data-measurement-id]' ? el : null),
      createElement: () => ({}),
      head: { appendChild: (e: { src?: string }) => appended.push(e) },
    };
    const sandbox = { window, document, URLSearchParams, Date, encodeURIComponent };
    runInNewContext(ANALYTICS_JS, sandbox);
    if (o.twice) runInNewContext(ANALYTICS_JS, sandbox);
    const layer = (window.dataLayer as IArguments[] | undefined) ?? [];
    return {
      layer,
      calls: layer.map((a) => Array.from(a)),
      appended,
      isArgs: layer.map((a) => !Array.isArray(a)),
    };
  }

  it('sets the consent defaults first, configures without signals, loads gtag.js once', () => {
    const r = run({ search: '?utm_source=news&token=secret&utm_campaign=dec&page=2' });
    expect(r.isArgs.every(Boolean)).toBe(true); // `arguments` objects, which gtag.js needs (not arrays)
    expect(r.calls.map((c) => c[0])).toEqual(['consent', 'js', 'config']);
    expect(r.calls[0]).toEqual([
      'consent',
      'default',
      {
        analytics_storage: 'granted',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      },
    ]);
    expect(r.calls[2]?.[1]).toBe(ID);
    expect(r.calls[2]?.[2]).toEqual({
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      page_location: 'https://site.example/blog/a-post?utm_source=news&utm_campaign=dec',
    });
    // no explicit page_view event: config sends the one page_view
    expect(r.calls.some((c) => c.includes('page_view'))).toBe(false);
    expect(r.appended).toEqual([{ async: true, src: `https://www.googletagmanager.com/gtag/js?id=${ID}` }]);
  });

  it('drops the whole query when there is no utm parameter, and finds its tag without currentScript', () => {
    const r = run({ search: '?token=abc', noCurrentScript: true });
    expect(r.calls[2]?.[2]).toMatchObject({ page_location: 'https://site.example/blog/a-post' });
  });

  it('runs once per page even when included twice', () => {
    const r = run({ twice: true });
    expect(r.calls.filter((c) => c[0] === 'config')).toHaveLength(1);
    expect(r.appended).toHaveLength(1);
  });

  it.each([
    ['Global Privacy Control', { gpc: true }],
    ['Do Not Track (navigator)', { dnt: '1' }],
    ['Do Not Track (window)', { winDnt: '1' }],
    ['an invalid ID', { id: 'G-abc' }],
    ['no ID', { id: null }],
  ])('does nothing at all with %s', (_what, o) => {
    const r = run(o);
    expect(r.layer).toHaveLength(0);
    expect(r.appended).toHaveLength(0);
  });
});
