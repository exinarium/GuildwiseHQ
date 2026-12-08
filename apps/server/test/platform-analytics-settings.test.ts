import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useReleaseSource } from '../src/blog/releases.ts';
import { ANALYTICS_KEYS, activeMeasurementId, analyticsSettings } from '../src/commands/platform-settings.ts';
import type { ServerExtension } from '../src/extension.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { bearer, blogContent, makeKey } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok } from './helpers/world.ts';

/**
 * The Google Analytics platform settings: a switch (off by default) and a Measurement ID (unset by default). Super
 * admin only, validated, audited per change, readable by a server extension; the core alone never loads anything.
 */
const SLUG = 'analytics-settings-article';
const CHANGELOG = `# Changelog\n\n## [Unreleased]\n\n## [2.1.0] - 2026-03-10\n\n### Added\n\n- A board.\n`;
const ID = 'G-ABC123XYZ';
const PUBLIC = ['/blog', `/blog/${SLUG}`, '/releases', '/releases/2.1.0', '/'];

let t: TestApp;
let sa: { id: string; email: string; cookie: string };

const get = () => ok<any>(t.req('GET', '/api/platform/settings', { cookie: sa.cookie }));
const patch = (body: unknown) => t.req('PATCH', '/api/platform/settings', { cookie: sa.cookie, body });
const auditRows = () =>
  q(
    `SELECT summary, actor_user_id, details FROM platform_audit_log
     WHERE action = 'PlatformAnalyticsSettingChanged' ORDER BY seq`,
  );
const clear = async () => {
  await q(
    `DELETE FROM platform_settings WHERE key LIKE 'analytics.%' OR key IN ('support_email', 'notify_new_orgs')`,
  );
  await q(`DELETE FROM platform_audit_log WHERE action = 'PlatformAnalyticsSettingChanged'`);
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'analytics-settings-'));
  mkdirSync(join(dir, 'entries'));
  writeFileSync(join(dir, 'CHANGELOG.md'), CHANGELOG);
  useReleaseSource({ changelogPath: join(dir, 'CHANGELOG.md'), entriesDir: join(dir, 'entries') });
  t = await createTestApp();
  sa = await t.superAdminSession();
});
afterAll(async () => {
  await t.close();
  useReleaseSource(null);
  await closeAdminPool();
});
beforeEach(async () => {
  await clear();
  // every write needs a fresh step-up: start each case with a new super admin session
  sa = await t.superAdminSession();
});

describe('defaults', () => {
  it('reads off and no ID on an installation that never set them', async () => {
    expect(await get()).toMatchObject({ analyticsEnabled: false, analyticsMeasurementId: null });
  });

  it('the accessors return off / null by default', async () => {
    expect(await analyticsSettings(t.app.ctx)).toEqual({ enabled: false, measurementId: null });
    expect(await activeMeasurementId(t.app.ctx)).toBeNull();
  });
});

describe('saving', () => {
  it('saves a trimmed valid ID and the switch; a following GET returns them', async () => {
    const r = await patch({ analyticsMeasurementId: `  ${ID} `, analyticsEnabled: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: ID });
    expect(await get()).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: ID });
    expect(await activeMeasurementId(t.app.ctx)).toBe(ID);
  });

  it.each(['UA-12345-1', 'G-abc', 'G-123', 'G-ABCDEFGHIJKLMNOPQ', 'G-ABC 123'])(
    'refuses %s with a 400 and saves nothing',
    async (bad) => {
      await ok(patch({ analyticsMeasurementId: 'G-KEEP1234' }));
      const r = await patch({ analyticsMeasurementId: bad, analyticsEnabled: true });
      expect(r.status).toBe(400);
      expect(await get()).toMatchObject({ analyticsEnabled: false, analyticsMeasurementId: 'G-KEEP1234' });
    },
  );

  it('refuses turning on without an ID (also with an empty ID)', async () => {
    for (const body of [{ analyticsEnabled: true }, { analyticsEnabled: true, analyticsMeasurementId: '' }]) {
      const r = await patch(body);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('analytics_id_required');
    }
    expect(await get()).toMatchObject({ analyticsEnabled: false, analyticsMeasurementId: null });
    expect(await auditRows()).toEqual([]);
  });

  it('refuses clearing the ID while on; switching off and clearing in one change works', async () => {
    await ok(patch({ analyticsMeasurementId: ID, analyticsEnabled: true }));
    const r = await patch({ analyticsMeasurementId: '' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('analytics_id_required');
    expect(await get()).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: ID });
    await ok(patch({ analyticsEnabled: false, analyticsMeasurementId: '' }));
    expect(await get()).toMatchObject({ analyticsEnabled: false, analyticsMeasurementId: null });
    expect(await q(`SELECT 1 FROM platform_settings WHERE key = $1`, [ANALYTICS_KEYS.measurementId])).toEqual(
      [],
    );
  });

  it('a refused analytics change saves nothing else in the same request', async () => {
    const support = uniqueEmail('analytics-support');
    const r = await patch({ supportEmail: support, notifyNewOrgs: true, analyticsEnabled: true });
    expect(r.status).toBe(400);
    expect(await get()).toMatchObject({ supportEmail: null, notifyNewOrgs: false, analyticsEnabled: false });
  });

  it('leaves the other settings working as before', async () => {
    const support = uniqueEmail('analytics-other');
    await ok(patch({ supportEmail: support, notifyNewOrgs: true }));
    expect(await get()).toMatchObject({
      supportEmail: support,
      notifyNewOrgs: true,
      analyticsEnabled: false,
      analyticsMeasurementId: null,
    });
    expect(await auditRows()).toEqual([]);
  });
});

describe('who may read and change them', () => {
  it('a signed-in user who is not a super admin and an anonymous caller get 404 on GET and PATCH', async () => {
    const member = await t.userSession(uniqueEmail('analytics-member'));
    for (const cookie of [member.cookie, undefined]) {
      const opts = cookie ? { cookie } : {};
      const g = await t.req('GET', '/api/platform/settings', opts);
      expect(g.status).toBe(404);
      expect(JSON.stringify(g.body)).not.toContain('analytics');
      const p = await t.req('PATCH', '/api/platform/settings', {
        ...opts,
        body: { analyticsMeasurementId: ID },
      });
      expect(p.status).toBe(404);
    }
    expect(await analyticsSettings(t.app.ctx)).toEqual({ enabled: false, measurementId: null });
  });

  it('a stale super admin session must step up first, and nothing is saved', async () => {
    t.clock.advance(601_000);
    const r = await patch({ analyticsMeasurementId: ID });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('step_up_required');
    expect(await analyticsSettings(t.app.ctx)).toEqual({ enabled: false, measurementId: null });
  });
});

describe('audit', () => {
  it('writes one entry per changed field naming the actor and the old and new value', async () => {
    await ok(patch({ analyticsMeasurementId: 'G-AAAA1111' }));
    let rows = await auditRows();
    expect(rows).toEqual([
      {
        summary: 'Google Analytics Measurement ID set to G-AAAA1111',
        actor_user_id: sa.id,
        details: { key: 'analyticsMeasurementId', before: null, after: 'G-AAAA1111' },
      },
    ]);
    await ok(patch({ analyticsEnabled: true }));
    rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      summary: 'Google Analytics turned on',
      actor_user_id: sa.id,
      details: { key: 'analyticsEnabled', before: false, after: true },
    });
    // a repeat of the current values writes nothing
    await ok(patch({ analyticsEnabled: true, analyticsMeasurementId: 'G-AAAA1111' }));
    expect(await auditRows()).toHaveLength(2);
    await ok(patch({ analyticsMeasurementId: 'G-BBBB2222' }));
    expect((await auditRows())[2]).toMatchObject({
      summary: 'Google Analytics Measurement ID changed from G-AAAA1111 to G-BBBB2222',
      details: { before: 'G-AAAA1111', after: 'G-BBBB2222' },
    });
    // both fields in one change: two entries
    await ok(patch({ analyticsEnabled: false, analyticsMeasurementId: '' }));
    const last = (await auditRows()).slice(3);
    expect(last.map((r) => r.summary).sort()).toEqual([
      'Google Analytics Measurement ID cleared (was G-BBBB2222)',
      'Google Analytics turned off',
    ]);
    const events = await q(
      `SELECT stream_id, payload FROM events WHERE type = 'PlatformAnalyticsSettingChanged' ORDER BY seq DESC LIMIT 1`,
    );
    expect(events[0]?.stream_id).toBe('platform-settings');
    expect(events[0]?.payload.by).toBe(sa.id);
  });
});

describe('the accessor for server extensions', () => {
  it('returns the ID only while on with a valid ID', async () => {
    await ok(patch({ analyticsMeasurementId: ID }));
    expect(await analyticsSettings(t.app.ctx)).toEqual({ enabled: false, measurementId: ID });
    expect(await activeMeasurementId(t.app.ctx)).toBeNull();
    await ok(patch({ analyticsEnabled: true }));
    expect(await activeMeasurementId(t.app.ctx)).toBe(ID);
  });

  it('treats a hand-edited invalid stored ID as unset', async () => {
    await q(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES ($1, 'true'::jsonb, now()), ($2, '"bad"'::jsonb, now())`,
      [ANALYTICS_KEYS.enabled, ANALYTICS_KEYS.measurementId],
    );
    expect(await analyticsSettings(t.app.ctx)).toEqual({ enabled: true, measurementId: null });
    expect(await activeMeasurementId(t.app.ctx)).toBeNull();
    expect(await get()).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: null });
  });
});

describe('the core alone loads no analytics', () => {
  it('a plain core with analytics on and a valid ID serves no Google tag', async () => {
    const k = await makeKey(t, sa.cookie, ['blog:write']);
    const created = await t.req('POST', '/api/v1/blog/posts', {
      headers: bearer(k.secret),
      body: blogContent(SLUG, { tags: ['automation'] }),
    });
    expect(created.status).toBe(201);
    await ok(t.req('POST', `/api/platform/blog/posts/${created.body.id}/publish`, { cookie: sa.cookie }));
    await ok(patch({ analyticsMeasurementId: ID, analyticsEnabled: true }));
    for (const url of PUBLIC) {
      const r = await t.app.inject({ method: 'GET', url });
      expect(r.body, url).not.toContain('googletagmanager');
      expect(r.body, url).not.toContain('analytics.js');
      expect(r.body, url).not.toContain(ID);
      expect(String(r.headers['content-security-policy'] ?? ''), url).not.toMatch(/google/);
    }
  });

  it('an extension that answers the hook from the accessor tags the pages only while on', async () => {
    const ext: ServerExtension = {
      name: 'analytics-from-settings',
      publicAnalytics: async (ctx) => {
        const id = await activeMeasurementId(ctx);
        return id ? { measurementId: id } : null;
      },
    };
    const s = await createTestApp({ reset: false, extensions: [ext] });
    try {
      const root = await s.superAdminSession();
      const set = (body: unknown) =>
        ok(s.req('PATCH', '/api/platform/settings', { cookie: root.cookie, body }));
      await set({ analyticsMeasurementId: ID });
      expect((await s.app.inject({ method: 'GET', url: '/releases' })).body).not.toContain(ID);
      await set({ analyticsEnabled: true });
      expect((await s.app.inject({ method: 'GET', url: '/releases' })).body).toContain(
        `data-measurement-id="${ID}"`,
      );
    } finally {
      await s.close();
    }
  });
});

describe('replay and restart', () => {
  it('keep the existing settings and give the new ones at their defaults', async () => {
    const support = uniqueEmail('analytics-replay');
    await q(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ('support_email', $1::jsonb, now()), ('notify_new_orgs', 'true'::jsonb, now())`,
      [JSON.stringify(support)],
    );
    expect(await get()).toMatchObject({
      supportEmail: support,
      notifyNewOrgs: true,
      analyticsEnabled: false,
      analyticsMeasurementId: null,
    });
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store, t.clock.now());
    expect(await get()).toMatchObject({
      supportEmail: support,
      notifyNewOrgs: true,
      analyticsEnabled: false,
      analyticsMeasurementId: null,
    });
  });

  it('a rebuild keeps the audit entries and the settings; a restart reads the same', async () => {
    await ok(patch({ analyticsMeasurementId: ID }));
    await ok(patch({ analyticsEnabled: true }));
    const before = await get();
    const audit = await auditRows();
    expect(audit).toHaveLength(2);
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store, t.clock.now());
    expect(await get()).toEqual(before);
    // the rebuild re-derives every analytics entry from the events (also those cleared from the table above)
    const rebuilt = await auditRows();
    expect(rebuilt.slice(-2)).toEqual(audit);
    const r = await createTestApp({ reset: false });
    try {
      const root = await r.superAdminSession();
      const after = await ok<any>(r.req('GET', '/api/platform/settings', { cookie: root.cookie }));
      expect(after).toMatchObject({ analyticsEnabled: true, analyticsMeasurementId: ID });
    } finally {
      await r.close();
    }
  });
});
