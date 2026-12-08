import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCoverJpegFile } from '../src/blog/cover.ts';
import { AC_VALS, decodePng, encodeJpeg, pngToJpeg } from '../src/blog/cover-jpeg.ts';
import { storeCoverAsset } from '../src/commands/blog-cover.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool } from './helpers/db.ts';
import { coverImages, solidPng } from './helpers/png.ts';

/** The SOF0 frame header of a JPEG: [height, width, components]. */
function sof0(jpeg: Buffer): [number, number, number] | null {
  let i = 2;
  while (i + 4 < jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1] as number;
    const len = jpeg.readUInt16BE(i + 2);
    if (marker === 0xc0) return [jpeg.readUInt16BE(i + 5), jpeg.readUInt16BE(i + 7), jpeg[i + 9] as number];
    if (marker === 0xda) return null;
    i += 2 + len;
  }
  return null;
}

/** An RGBA PNG whose rows use every filter type (a hand-made PNG, not from a library). */
function filteredRgbaPng(width: number, height: number): { png: Buffer; rgb: Uint8Array } {
  const raw: number[] = [];
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    raw.push(0); // stored unfiltered; the decoder's filters are checked against the filtered PNGs below
    for (let x = 0; x < width; x++) {
      const px = [(x * 37) & 0xff, (y * 59) & 0xff, ((x + y) * 13) & 0xff, 255];
      raw.push(...px);
      rgb.set(px.slice(0, 3), (y * width + x) * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return { png: pngOf(ihdr, applyFilters(Buffer.from(raw), width * 4, 4)), rgb };
}

/** Re-filters unfiltered scanlines with filter (y mod 5): None, Sub, Up, Average, Paeth. */
function applyFilters(raw: Buffer, stride: number, bpp: number): Buffer {
  const rows = raw.length / (stride + 1);
  const out = Buffer.alloc(raw.length);
  for (let y = 0; y < rows; y++) {
    const f = y % 5;
    const at = (yy: number, i: number) => (yy < 0 || i < 0 ? 0 : (raw[yy * (stride + 1) + 1 + i] as number));
    out[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const x = at(y, i);
      const a = at(y, i - bpp);
      const b = at(y - 1, i);
      const c = at(y - 1, i - bpp);
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * (stride + 1) + 1 + i] = (x - pred) & 0xff;
    }
  }
  return out;
}

function pngOf(ihdr: Buffer, raw: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]); // CRC is not checked
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('PNG decode and JPEG encode (the Reel cover)', () => {
  it('decodes RGB and RGBA PNGs, every scanline filter included', () => {
    const solid = decodePng(solidPng(9, 5, [52, 70, 217]));
    expect([solid.width, solid.height]).toEqual([9, 5]);
    expect([...solid.rgb.subarray(0, 6)]).toEqual([52, 70, 217, 52, 70, 217]);
    const { png, rgb } = filteredRgbaPng(23, 17);
    const d = decodePng(png);
    expect([d.width, d.height]).toEqual([23, 17]);
    expect(Buffer.from(d.rgb).equals(Buffer.from(rgb))).toBe(true);
  });

  it('refuses what is not an 8-bit, non-interlaced PNG of a bounded size', () => {
    expect(() => decodePng(Buffer.from('GIF89a not a png at all, padded to length....'))).toThrow(
      'not a PNG',
    );
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(10, 0);
    ihdr.writeUInt32BE(10, 4);
    ihdr[8] = 16;
    ihdr[9] = 2;
    expect(() => decodePng(pngOf(ihdr, Buffer.alloc(10)))).toThrow('unsupported PNG');
    ihdr[8] = 8;
    ihdr.writeUInt32BE(5000, 0);
    expect(() => decodePng(pngOf(ihdr, Buffer.alloc(10)))).toThrow('unsupported PNG size');
    // more data than the header allows is refused, not inflated without limit
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    expect(() => decodePng(pngOf(ihdr, Buffer.alloc(100_000)))).toThrow();
  });

  it('writes a baseline JFIF JPEG of the same size (SOI, SOF0, EOI)', () => {
    const jpeg = encodeJpeg(decodePng(filteredRgbaPng(37, 21).png), 90);
    expect([...jpeg.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
    expect(jpeg.subarray(6, 10).toString('latin1')).toBe('JFIF');
    expect(sof0(jpeg)).toEqual([21, 37, 3]);
    expect([...jpeg.subarray(-2)]).toEqual([0xff, 0xd9]);
  });

  it('the AC Huffman table holds every baseline symbol once', () => {
    const all = new Set([0x00, 0xf0]);
    for (let r = 0; r < 16; r++) for (let s = 1; s <= 10; s++) all.add((r << 4) | s);
    expect(AC_VALS).toHaveLength(162);
    expect(new Set(AC_VALS)).toEqual(all);
  });

  it('pngToJpeg takes only the 1080x1080 square', () => {
    const imgs = coverImages([1, 2, 3]);
    expect(sof0(pngToJpeg(imgs['1080x1080']))).toEqual([1080, 1080, 3]);
    expect(() => pngToJpeg(imgs['1200x630'])).toThrow('unexpected cover size');
  });

  it('parses only <64 hex>-1080x1080.jpg', () => {
    const k = 'ab'.repeat(32);
    expect(parseCoverJpegFile(`${k}-1080x1080.jpg`)).toEqual({ assetKey: k });
    for (const bad of [
      `${k}-1200x630.jpg`,
      `${k}-1080x1080.JPG`,
      `${k.toUpperCase()}-1080x1080.jpg`,
      `${k}-1080x1080.jpg.png`,
      `${k}-1080x1080.jpeg`,
      `../${k}-1080x1080.jpg`,
      `${k.slice(2)}-1080x1080.jpg`,
      '',
    ])
      expect(parseCoverJpegFile(bad)).toBeNull();
  });
});

/** Records `key` as the current composed image of a new blog post. */
async function composedPost(t: TestApp, key: string): Promise<void> {
  const slug = `jpeg-${randomUUID().slice(0, 8)}`;
  await t.app.ctx.pool.query(
    `INSERT INTO blog_posts (id, slug, content, title, summary, status, content_hash, created_at, updated_at, cover_composed)
     VALUES ($1, $2, $3, 'An article', 'A summary', 'published', 'h', now(), now(), $4)`,
    [
      randomUUID(),
      slug,
      JSON.stringify({ body: 'Body', coverImage: { defaultKey: 'default' } }),
      JSON.stringify({ assetKey: key, backgroundKey: null, title: 'An article' }),
    ],
  );
}

describe('GET /blog/cover/g/<key>-1080x1080.jpg', () => {
  let t: TestApp;
  let key: string;
  beforeAll(async () => {
    t = await createTestApp();
    key = await storeCoverAsset(t.app.ctx, coverImages([90, 120, 60]));
    await composedPost(t, key);
  });
  afterAll(async () => {
    await t.close();
    await closeAdminPool();
  });
  const get = (url: string) => t.app.inject({ method: 'GET', url });

  it('serves the square as JPEG with the same headers as the PNG', async () => {
    const r = await get(`/blog/cover/g/${key}-1080x1080.jpg`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/jpeg');
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(r.headers.etag).toBe(`"${key}-1080x1080-jpg"`);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(r.headers['content-disposition']).toBe('inline');
    expect(sof0(r.rawPayload)).toEqual([1080, 1080, 3]);
    // a second fetch is the same bytes (from the cache)
    expect((await get(`/blog/cover/g/${key}-1080x1080.jpg`)).rawPayload.equals(r.rawPayload)).toBe(true);
  });

  it('the PNG answers as before', async () => {
    const r = await get(`/blog/cover/g/${key}-1080x1080.png`);
    expect([r.statusCode, r.headers['content-type'], r.headers.etag]).toEqual([
      200,
      'image/png',
      `"${key}-1080x1080"`,
    ]);
    expect(r.rawPayload.equals(coverImages([90, 120, 60])['1080x1080'])).toBe(true);
  });

  it('answers 404 for an unknown key, another size, and odd names', async () => {
    for (const url of [
      `/blog/cover/g/${'ef'.repeat(32)}-1080x1080.jpg`,
      `/blog/cover/g/${key}-1200x630.jpg`,
      `/blog/cover/g/${key}-1280x720.jpg`,
      `/blog/cover/g/${key}-1080x1080.JPG`,
      `/blog/cover/g/${key.toUpperCase()}-1080x1080.jpg`,
      `/blog/cover/g/${key}-1080x1080.jpg.png`,
      `/blog/cover/g/..%2F${key}-1080x1080.jpg`,
      `/blog/cover/g/x/${key}-1080x1080.jpg`,
    ])
      expect([url, (await get(url)).statusCode]).toEqual([url, 404]);
  });

  it("answers 404 for a stored square that is no post's composed image (a generated background)", async () => {
    const generated = await storeCoverAsset(t.app.ctx, coverImages([10, 200, 30]));
    expect((await get(`/blog/cover/g/${generated}-1080x1080.jpg`)).statusCode).toBe(404);
    // the PNG of the same key is served as before
    expect((await get(`/blog/cover/g/${generated}-1080x1080.png`)).statusCode).toBe(200);
  });
});

describe('GET /blog/cover/g/<key>-1080x1080.jpg with rate limits on', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ env: { AOM_RATE_LIMIT: 'true' } });
  });
  afterAll(async () => {
    await t.close();
    await closeAdminPool();
  });
  const get = (url: string) => t.app.inject({ method: 'GET', url });

  it('limits the encodes (cache misses) per address; cached copies still answer', async () => {
    const key = await storeCoverAsset(t.app.ctx, coverImages([40, 50, 60]));
    await composedPost(t, key);
    expect((await get(`/blog/cover/g/${key}-1080x1080.jpg`)).statusCode).toBe(200);
    // misses for other keys use up the per-address allowance (10 a minute, the first fetch included)
    const unknown = (i: number) => `/blog/cover/g/${i.toString(16).padStart(64, 'a')}-1080x1080.jpg`;
    for (let i = 0; i < 9; i++) expect((await get(unknown(i))).statusCode).toBe(404);
    const limited = await get(unknown(99));
    expect([limited.statusCode, limited.headers['retry-after']]).toEqual([429, '60']);
    // the cached square is no encode, so it still answers
    expect((await get(`/blog/cover/g/${key}-1080x1080.jpg`)).statusCode).toBe(200);
    // the PNG route is not limited
    expect((await get(`/blog/cover/g/${key}-1080x1080.png`)).statusCode).toBe(200);
  });
});
