import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useReleaseSource } from '../src/blog/releases.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { bearer, blogContent, makeKey } from './helpers/blog.ts';
import { closeAdminPool } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

const SLUG = 'analytics-fixed-article';
const CHANGELOG = `# Changelog\n\n## [Unreleased]\n\n## [2.1.0] - 2026-03-10\n\n### Added\n\n- A board that shows what is waiting on you.\n\n### Fixed\n\n- A slow page.\n\n## [2.0.0] - 2026-01-15\n\n### Added\n\n- The first public release.\n`;

let t: TestApp;
let sa: { id: string; email: string; cookie: string };

const get = (app: TestApp, url: string, headers: Record<string, string> = {}) =>
  app.app.inject({ method: 'GET', url, headers });

/** Dates move with the day the test runs: everything else must be byte for byte the same. */
const MONTHS =
  'January|February|March|April|May|June|July|August|September|October|November|December';
const normalise = (body: string) =>
  body
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, '<iso>')
    .replace(new RegExp(`\\b\\d{1,2} (${MONTHS}) \\d{4}\\b`, 'g'), '<date>');
const stableHeaders = (h: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(h).filter(([k]) => !['date', 'etag', 'content-length', 'connection'].includes(k)),
  );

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
});
afterAll(async () => {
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
});
