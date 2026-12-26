import { randomUUID } from 'node:crypto';
import {
  applyRepoFindingsPolicy,
  PR_REVIEW_REPO_SETTINGS_DEFAULT,
  PR_REVIEW_REPO_SETTINGS_TODAY,
  type PrReviewRepoSettings,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sameJson } from '../src/commands/pr-review-repo-settings.ts';
import { type AdvisoryFinding, buildAdvisoryPost } from '../src/review/advisory-post.ts';
import { loadPrReviewRepoSettings } from '../src/review/repo-settings.ts';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * GWP-389: per-repository PR review settings. The pure part (the advisory post with the repository's kinds and
 * REVIEW.md) runs anywhere; the routes need the test database (127.0.0.1:5433).
 */

const spec = {
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
  projectRepoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d4',
  remoteUrlNormalized: 'github.com/acme/toy',
  prNumber: 7,
  baseRef: 'main',
};
const round = {
  roundId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  summary: 'Adds GBP.',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
};
const finding = (i: number, kind: AdvisoryFinding['kind']): AdvisoryFinding => ({
  findingId: `019e3f6a-7b1c-7a2d-8c3e-01234567${String(i).padStart(4, '0')}`,
  path: `src/f${i}.ts`,
  line: 3,
  anchored: true,
  severity: 'medium',
  title: `${kind} ${i}`,
  body: 'b',
  kind,
  secondOpinion: false,
  secondOpinionReason: null,
});

describe('the advisory post with repository settings', () => {
  const list = [
    ...[0, 1, 2].map((i) => finding(i, 'defect')),
    ...[3, 4, 5].map((i) => finding(i, 'bloat')),
    ...[6, 7].map((i) => finding(i, 'test')),
  ];

  it('no options is byte-identical to today', () => {
    const today = buildAdvisoryPost(round, spec, list);
    expect(buildAdvisoryPost(round, spec, list, undefined, {})).toEqual(today);
    expect(today.summary).toContain('**Checked:** defects, scope, bloat, tests.');
  });

  it('bloat off: no bloat finding posted, bloat left out of the summary; REVIEW.md named', () => {
    const settings: PrReviewRepoSettings = {
      ...PR_REVIEW_REPO_SETTINGS_TODAY,
      postedKinds: ['defect', 'criteria', 'scope', 'test'],
      capPerKind: { test: 1 },
    };
    const { ordered } = applyRepoFindingsPolicy(list, 500, settings);
    const post = buildAdvisoryPost(round, spec, ordered, undefined, {
      kinds: settings.postedKinds,
      houseRules: { source: 'head', truncated: false, changed: false },
    });
    const titles = post.findings.map((f) => f.finding.title);
    expect(titles.some((t) => t.includes('bloat'))).toBe(false);
    expect(titles.filter((t) => t.includes('· test]'))).toHaveLength(1);
    expect(titles.filter((t) => t.includes('· defect]'))).toHaveLength(3);
    expect(post.summary).toContain('**Checked:** defects, scope, tests, house rules from REVIEW.md.');
    expect(post.summary).toContain('**Findings by kind:** defect 3 · criteria 0 · scope 0 · test 1');
    expect(post.summary).not.toMatch(/bloat/i);
  });

  it('sameJson ignores key order and undefined keys', () => {
    expect(sameJson({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameJson({ a: 1, x: undefined }, { a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJson(null, {})).toBe(false);
  });
});

describe('the settings routes', () => {
  let w: World;
  const url = () => `/api/projects/${w.projectId}/repos/${w.repoId}/pr-review-settings`;
  const owner = (method: string, path: string, body?: unknown) =>
    w.t.req(method, path, { cookie: w.owner.cookie, body });
  const events = async () =>
    Number(
      (
        await w.t.app.ctx.pool.query(
          `SELECT count(*)::int AS n FROM events WHERE type='ProjectRepoPrReviewSettingsSet' AND project_id=$1`,
          [w.projectId],
        )
      ).rows[0].n,
    );

  beforeAll(async () => {
    w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  });
  afterAll(async () => {
    await w?.t.close();
    await closeAdminPool();
  });

  it('a repository without settings reads back null and today', async () => {
    const got = await ok<any>(owner('GET', url()));
    expect(got).toEqual({ repoId: w.repoId, stored: null, effective: PR_REVIEW_REPO_SETTINGS_TODAY });
    const detail = await ok<any>(owner('GET', `/api/projects/${w.projectId}`));
    expect(detail.repos.find((r: any) => r.id === w.repoId).prReviewSettings).toBeNull();
    expect(await loadPrReviewRepoSettings(w.t.app.ctx.pool, w.repoId)).toBeNull();
  });

  it('saves, reads back, skips an unchanged save and resets', async () => {
    const settings = {
      ...PR_REVIEW_REPO_SETTINGS_DEFAULT,
      postedKinds: ['defect', 'test'],
      capPerKind: { defect: 2 },
      model: 'opus',
      effort: 'high',
    };
    const before = await events();
    const put = await owner('PUT', url(), { settings });
    expect(put.status).toBe(200);
    expect(put.body.repos.find((r: any) => r.id === w.repoId).prReviewSettings).toEqual(settings);
    expect((await ok<any>(owner('GET', url()))).stored).toEqual(settings);
    expect(await loadPrReviewRepoSettings(w.t.app.ctx.pool, w.repoId)).toEqual(settings);
    expect((await owner('PUT', url(), { settings })).status).toBe(200);
    expect(await events()).toBe(before + 1);
    expect((await owner('PUT', url(), { settings: null })).status).toBe(200);
    expect((await ok<any>(owner('GET', url()))).stored).toBeNull();
  });

  it.each([
    ['unknown kind', { postedKinds: ['style'] }, /unknown finding kind "style"/],
    ['negative cap', { capPerKind: { bloat: -1 } }, /capPerKind\.bloat: the cap cannot be negative/],
    ['unknown model', { model: 'gpt-x' }, /model: unknown model "gpt-x"/],
    ['effort not offered', { model: 'haiku', effort: 'low' }, /this model has no effort setting/],
  ])('refuses %s with a clear message', async (_n, patch, message) => {
    const res = await owner('PUT', url(), { settings: { ...PR_REVIEW_REPO_SETTINGS_TODAY, ...patch } });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(message);
  });

  it('404 for a repository of another project, 403 for a member who is not an owner', async () => {
    const other = await owner(
      'PUT',
      `/api/projects/${w.projectId}/repos/${randomUUID()}/pr-review-settings`,
      {
        settings: null,
      },
    );
    expect(other.status).toBe(404);
    const member = await w.t.userSession(`member-${randomUUID().slice(0, 6)}@example.test`);
    await w.t.app.ctx.pool.query(
      `INSERT INTO project_members (project_id, user_id, role, status, joined_at, direct, org_grant)
       VALUES ($1,$2,'manager','active',now(),true,false)`,
      [w.projectId, member.id],
    );
    const denied = await w.t.req('PUT', url(), { cookie: member.cookie, body: { settings: null } });
    expect(denied.status).toBe(403);
    expect((await w.t.req('GET', url(), { cookie: member.cookie })).status).toBe(200);
  });
});
