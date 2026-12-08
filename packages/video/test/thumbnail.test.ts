import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type VideoScript, VideoScriptSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { PngJob, PngResult } from '../src/browser.ts';
import { thumbnailJob } from '../src/jobs.ts';
import { compositionHtml, readBackground } from '../src/scenes.ts';
import { jpegSize, renderThumbnail, THUMB_MAX_BYTES, thumbnailTitle } from '../src/thumbnail.ts';

const LONG = JSON.parse(readFileSync(new URL('./fixtures/agents-long.json', import.meta.url), 'utf8'));

/** The smallest bytes jpegSize reads: SOI, an APP0 segment, then SOF0 with the size. */
function fakeJpeg(width: number, height: number, pad = 0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(pad), Buffer.from([0xff, 0xd9])]);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const script = (over: Partial<VideoScript> = {}): VideoScript =>
  ({ ...(LONG as unknown as VideoScript), kind: 'article', ...over }) as VideoScript;

function setup(bgBytes: Buffer | null = Buffer.concat([PNG_SIG, Buffer.alloc(64, 7)])) {
  const dir = mkdtempSync(join(tmpdir(), 'thumb-test-'));
  let bg: string | null = null;
  if (bgBytes) {
    bg = join(dir, 'bg.png');
    writeFileSync(bg, bgBytes);
  }
  const out = join(dir, 'out');
  return { dir, bg, out };
}

/** A fake renderPngs: `jpeg` decides what the locked (generated) job writes; the template writes a PNG. */
function fakeRender(jpeg: (job: PngJob) => Buffer | Error | { blocked: string[]; bytes: Buffer }) {
  const jobs: PngJob[] = [];
  const fn = async (js: PngJob[]): Promise<PngResult[]> => {
    const { mkdirSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    return js.map((job) => {
      jobs.push(job);
      mkdirSync(dirname(job.out), { recursive: true });
      if (!job.locked) {
        writeFileSync(job.out, PNG_SIG);
        return { out: job.out, blockedRequests: [] };
      }
      const r = jpeg(job);
      if (r instanceof Error) {
        writeFileSync(job.out, 'partial');
        throw r;
      }
      if (Buffer.isBuffer(r)) {
        writeFileSync(job.out, r);
        return { out: job.out, blockedRequests: [] };
      }
      writeFileSync(job.out, r.bytes);
      return { out: job.out, blockedRequests: r.blocked };
    });
  };
  return { fn, jobs };
}

describe('thumbnailTitle', () => {
  it.each([
    [
      { title: 'A very long title about running agents overnight', thumbnailTitle: 'Agents at night' },
      'Agents at night',
    ],
    [{ title: 'Hire your first agent' }, 'Hire your first agent'],
    [{ title: 'Five words are just right' }, 'Five words are just right'],
    [{ title: 'How small teams use agents for the boring work' }, 'How small teams use agents'],
    [{ title: 'Run your agents with the night shift today' }, 'Run your agents'],
    [
      { title: 'Agents, reviews, budgets, approvals, and more besides' },
      'Agents, reviews, budgets, approvals',
    ],
    [{ title: '  Spaces   between   words  ' }, 'Spaces between words'],
  ])('%j -> %s', (s, want) => {
    const got = thumbnailTitle(s);
    expect(got).toBe(want);
    expect(got.split(' ').length).toBeLessThanOrEqual(5);
    // whole words only: every word (bar trailing punctuation) is a word of the source
    const short = (s as { thumbnailTitle?: string }).thumbnailTitle ?? '';
    const src = `${s.title} ${short}`.split(/\s+/);
    for (const w of got.split(' ')) expect(src.some((x) => x.startsWith(w))).toBe(true);
  });

  it('a title over 5 words never cuts a word', () => {
    const t = thumbnailTitle({
      title: 'Extraordinarily comprehensive documentation regarding infrastructure automation pipelines',
    });
    expect(t).toBe('Extraordinarily comprehensive documentation regarding infrastructure');
  });

  it('the script schema takes a short title of at most 5 words and parses scripts without one', () => {
    const base = LONG as unknown as VideoScript;
    expect(VideoScriptSchema.safeParse(base).success).toBe(true);
    expect(VideoScriptSchema.safeParse({ ...base, thumbnailTitle: 'Agents at night' }).success).toBe(true);
    expect(
      VideoScriptSchema.safeParse({ ...base, thumbnailTitle: 'one two three four five six' }).success,
    ).toBe(false);
    expect(VideoScriptSchema.safeParse({ ...base, thumbnailTitle: 'x'.repeat(41) }).success).toBe(false);
  });
});

describe('jpegSize', () => {
  it('reads the size of a JPEG and refuses other bytes', () => {
    expect(jpegSize(fakeJpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(jpegSize(PNG_SIG)).toBeNull();
    expect(jpegSize(Buffer.from([0xff, 0xd8]))).toBeNull();
  });
});

describe('renderThumbnail', () => {
  it('composes the background with the short title as a locked 1280x720 JPEG', async () => {
    const { bg, out } = setup();
    const r = fakeRender(() => fakeJpeg(1280, 720));
    const s = script({ title: 'How small teams use agents for the boring work' });
    const logs: string[] = [];
    const got = await renderThumbnail(s, out, { background: bg, renderPngs: r.fn, log: (l) => logs.push(l) });
    expect(got).toEqual({ file: join(out, 'thumb.jpg'), source: 'generated' });
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]).toMatchObject({ width: 1280, height: 720, locked: true, format: 'jpeg', quality: 85 });
    expect(r.jobs[0]?.html).toBe(
      compositionHtml(
        'video',
        { headline: 'How small teams use agents', kicker: 'New article' },
        readBackground(bg),
      ),
    );
    expect(logs).toContain('thumbnail: generated');
    expect(existsSync(join(out, 'thumb.png'))).toBe(false);
  });

  it('without a background it is the single template job of before', async () => {
    const { out } = setup(null);
    const r = fakeRender(() => {
      throw new Error('not called');
    });
    const s = script();
    const got = await renderThumbnail(s, out, { renderPngs: r.fn });
    expect(got).toEqual({ file: join(out, 'thumb.png'), source: 'template' });
    expect(r.jobs).toEqual([thumbnailJob(s, join(out, 'thumb.png'))]);
  });

  it.each([
    [
      'an SVG background',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      () => fakeJpeg(1280, 720),
    ],
    ['an empty background', Buffer.alloc(0), () => fakeJpeg(1280, 720)],
    ['a failing composition', undefined, () => new Error('browser crashed')],
    [
      'a refused request',
      undefined,
      () => ({ blocked: ['https://x.test/a.png'], bytes: fakeJpeg(1280, 720) }),
    ],
    ['the wrong size', undefined, () => fakeJpeg(1280, 721)],
    ['an empty picture', undefined, () => Buffer.alloc(0)],
    ['a PNG instead of a JPEG', undefined, () => PNG_SIG],
    ['a picture over the limit', undefined, () => fakeJpeg(1280, 720, THUMB_MAX_BYTES)],
  ] as const)('falls back to the template for %s', async (_n, bgBytes, jpeg) => {
    const { bg, out } = setup(bgBytes ?? undefined);
    const r = fakeRender(jpeg as never);
    const s = script();
    const logs: string[] = [];
    const got = await renderThumbnail(s, out, { background: bg, renderPngs: r.fn, log: (l) => logs.push(l) });
    expect(got).toEqual({ file: join(out, 'thumb.png'), source: 'template' });
    expect(r.jobs.at(-1)).toEqual(thumbnailJob(s, join(out, 'thumb.png')));
    expect(existsSync(join(out, 'thumb.jpg'))).toBe(false);
    expect(logs.some((l) => l.startsWith('thumbnail: template ('))).toBe(true);
  });
});
