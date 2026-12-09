import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { draftFromRelease, getRelease, useReleaseSource } from '../src/blog/releases.ts';
import {
  getSocialPost,
  reviseSocialPost,
  socialPostStream,
  submitSocialPost,
} from '../src/commands/social-posts.ts';
import { withTx } from '../src/db/tx.ts';
import { socialPostProjectors } from '../src/projections/social-posts.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';

let t: TestApp;
let dir: string;
const today = new Date().toISOString().slice(0, 10);
const writer = { system: 'blog-writer' as const };
const brief = {
  subject: 'A lighthouse above a calm sea',
  visualMetaphor: 'A steady beam guiding small boats',
  mood: 'calm',
  compositionNotes: 'Wide shot, horizon on the lower third',
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'social-art-'));
  mkdirSync(join(dir, 'entries'));
  const versions = ['7.1.0', '7.2.0', '7.3.0', '7.4.0', '7.5.0', '7.6.0', '7.7.0'];
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n${versions
      .map((v) => `## [${v}] - ${today}\n\n### Added\n\n- Feature ${v} lets you do something useful.\n`)
      .join('\n')}`,
  );
  useReleaseSource({ changelogPath: join(dir, 'CHANGELOG.md'), entriesDir: join(dir, 'entries') });
  t = await createTestApp();
});
afterAll(async () => {
  useReleaseSource(null);
  rmSync(dir, { recursive: true, force: true });
  await t.close();
  await closeAdminPool();
});

function contentOf(version: string) {
  const release = getRelease(version);
  if (!release) throw new Error(`fixture release ${version} missing`);
  return draftFromRelease(release);
}
const submit = (version: string, artDirection?: unknown) =>
  submitSocialPost(
    t.app.ctx,
    {
      kind: 'release',
      ref: version,
      content: contentOf(version),
      ...(artDirection === undefined ? {} : { artDirection }),
    },
    writer,
    'in_review',
  );
const submitted = async (id: string) =>
  (await t.app.ctx.store.read(socialPostStream(id))).find((e) => e.event.type === 'SocialPostSubmitted')
    ?.event.payload as Record<string, unknown>;

describe('release post art direction', () => {
  it('stores a valid brief, returns it on read and carries it on the event; cover stays release', async () => {
    const r = await submit('7.1.0', brief);
    expect(r.created).toBe(true);
    expect(r.artDirectionDropped).toBeUndefined();
    expect(r.post.artDirection).toEqual(brief);
    expect((await getSocialPost(t.app.ctx, r.post.id)).artDirection).toEqual(brief);
    expect((await submitted(r.post.id)).artDirection).toEqual(brief);
    expect(r.post.content.coverKey).toBe('release');
    expect(await q(`SELECT 1 FROM image_jobs WHERE subject_id=$1`, [r.post.id])).toHaveLength(0);
  });

  it.each([
    ['a person', { ...brief, subject: 'A woman at a desk' }, /art direction asks for person/],
    ['too short', { subject: 'x' }, /art direction is not valid/],
  ])('drops a brief that is %s and still creates the post', async (_n, bad, why) => {
    const version = _n === 'a person' ? '7.2.0' : '7.3.0';
    const r = await submit(version, bad);
    expect(r.created).toBe(true);
    expect(r.artDirectionDropped?.[0]).toMatch(why);
    expect(r.post.artDirection).toBeUndefined();
    expect('artDirection' in (await submitted(r.post.id))).toBe(false);
  });

  it('a post without a brief gives exactly the old shape', async () => {
    const a = await submit('7.4.0');
    expect(Object.keys(a).sort()).toEqual(['created', 'post']);
    expect('artDirection' in a.post).toBe(false);
    expect('artDirection' in (await submitted(a.post.id))).toBe(false);
    const b = await submitSocialPost(
      t.app.ctx,
      { kind: 'release', ref: '7.4.0', content: contentOf('7.4.0'), artDirection: undefined },
      writer,
      'in_review',
    );
    expect(Object.keys(b).sort()).toEqual(['created', 'post']);
  });

  it('cleans spacing and strips extra keys in the brief', async () => {
    const r = await submit('7.5.0', {
      ...brief,
      subject: '  A lighthouse   above a calm sea ',
      palette: ['#f00'],
    });
    expect(r.post.artDirection).toEqual(brief);
    expect(JSON.stringify(await submitted(r.post.id))).not.toContain('#f00');
  });

  it('keeps the brief through a revise', async () => {
    const r = await submit('7.6.0', brief);
    const revised = await reviseSocialPost(t.app.ctx, r.post.id, { title: 'A new title for it' }, writer);
    expect(revised.title).toBe('A new title for it');
    expect(revised.artDirection).toEqual(brief);
  });

  it('an idempotent retry returns the first post and never checks or warns', async () => {
    const first = await submit('7.7.0', brief);
    const again = await submit('7.7.0', { ...brief, subject: 'A woman at a desk' });
    expect(again.created).toBe(false);
    expect(again.artDirectionDropped).toBeUndefined();
    expect(again.post.id).toBe(first.post.id);
    expect(again.post.artDirection).toEqual(brief);
  });

  it('replay rebuilds posts with and without a brief', async () => {
    const snapshot = () =>
      q(
        `SELECT id, ref, title, status, content, art_direction FROM social_posts WHERE ref LIKE '7.%' ORDER BY ref`,
      );
    const before = await snapshot();
    expect(before.some((r) => r.art_direction)).toBe(true);
    expect(before.some((r) => !r.art_direction)).toBe(true);
    // replay each stream through the projector, as a rebuild does
    for (const r of before) {
      const evs = await t.app.ctx.store.read(socialPostStream(r.id));
      await withTx(t.app.ctx.pool, async (tx) => {
        await tx.query('DELETE FROM social_posts WHERE id=$1', [r.id]);
        for (const e of evs) await socialPostProjectors[e.event.type]?.(tx, e);
      });
    }
    expect(await snapshot()).toEqual(before);
  });
});
