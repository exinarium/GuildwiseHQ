import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { renderPngs } from '../src/browser.ts';
import {
  BACKGROUND_MAX_BYTES,
  COMPOSITION_PALETTE,
  COMPOSITION_SIZES,
  type CompositionSize,
  clampText,
  compositionHtml,
  compositionJobs,
  HEADLINE_MAX,
  KICKER_MAX,
  readBackground,
  renderComposition,
} from '../src/index.ts';

const SIZES = Object.keys(COMPOSITION_SIZES) as CompositionSize[];
const SHORT = 'Hire your first agent';
/** A realistic headline of exactly HEADLINE_MAX graphemes, with long words in it. */
const LONG = 'Understanding asynchronous collaboration: how distributed engineering teams ship each week';
/** Well over the limit: it gets clamped. */
const OVER =
  'Understanding asynchronous collaboration: how distributed engineering teams ship releases every single week without burning out';
const KICKER = 'New article';
const TITLES = { short: SHORT, long: LONG, 'too long (clamped)': OVER } as const;

const graphemeCount = (s: string) =>
  [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length;

const work = mkdtempSync(join(tmpdir(), 'composition-'));

// ---------- tiny PNG writer/reader (node:zlib only, no image library) ----------

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** A solid-colour RGB PNG. */
function makePng(w: number, h: number, [r, g, b]: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const pngSize = (b: Buffer) => ({ width: b.readUInt32BE(16), height: b.readUInt32BE(20) });

/** RGB of one pixel of an 8-bit RGB/RGBA PNG (unfilters only the rows it needs). */
function pngPixel(b: Buffer, px: number, py: number): [number, number, number] {
  const { width } = pngSize(b);
  const colorType = b[25];
  const bpp = colorType === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let o = 8; o < b.length; ) {
    const len = b.readUInt32BE(o);
    if (b.toString('latin1', o + 4, o + 8) === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  let prev = Buffer.alloc(stride);
  let cur = prev;
  const at = (buf: Buffer, i: number) => (i >= 0 ? buf.readUInt8(i) : 0);
  for (let y = 0; y <= py; y++) {
    const f = at(raw, y * (stride + 1));
    cur = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = at(cur, i - bpp);
      const up = at(prev, i);
      const c = at(prev, i - bpp);
      let add = 0;
      if (f === 1) add = a;
      else if (f === 2) add = up;
      else if (f === 3) add = (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur.writeUInt8((at(cur, i) + add) & 255, i);
    }
    prev = cur;
  }
  const o = px * bpp;
  return [at(cur, o), at(cur, o + 1), at(cur, o + 2)];
}

const strip = (html: string) => html.replace(/data:([a-z/+]+);base64,[^"]+/g, 'data:$1;base64,…');

// ---------- WCAG 2.x contrast ----------

const rgb = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const luminance = ([r, g, b]: [number, number, number]) => {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a: [number, number, number], b: [number, number, number]) => {
  const hi = Math.max(luminance(a), luminance(b));
  const lo = Math.min(luminance(a), luminance(b));
  return (hi + 0.05) / (lo + 0.05);
};
/** Alpha compositing in sRGB, as Chromium paints a semi-transparent fill. */
const blend = (fg: [number, number, number], bg: [number, number, number], alpha: number) =>
  [0, 1, 2].map((i) => Math.round(fg[i as 0] * alpha + bg[i as 0] * (1 - alpha))) as [number, number, number];

// =====================================================================================
// Pure tests (no browser)
// =====================================================================================

describe('clampText', () => {
  it('keeps short text and normalises whitespace and control characters', () => {
    expect(clampText('  Hire   your\tfirst\nagent ', HEADLINE_MAX)).toBe(SHORT);
    expect(clampText('a\u0000b\u0007c', 10)).toBe('a b c');
  });

  it('keeps text of exactly the limit', () => {
    expect(graphemeCount(LONG)).toBe(HEADLINE_MAX);
    expect(clampText(LONG, HEADLINE_MAX)).toBe(LONG);
  });

  it('cuts longer text at a word boundary and ends it with an ellipsis', () => {
    const out = clampText(OVER, HEADLINE_MAX);
    expect(graphemeCount(out)).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(out.endsWith('…')).toBe(true);
    const body = out.slice(0, -1);
    expect(OVER.startsWith(body)).toBe(true);
    expect(OVER[body.length]).toBe(' '); // the cut is at a word boundary
    expect(body).not.toMatch(/[\s,;:.\-–—]$/);
  });

  it('cuts one very long word mid-word but still with an ellipsis', () => {
    const out = clampText('x'.repeat(200), KICKER_MAX);
    expect(out).toBe(`${'x'.repeat(KICKER_MAX - 1)}…`);
  });

  it('counts graphemes, never splitting an emoji or an accented letter', () => {
    const family = '👨‍👩‍👧‍👦';
    const out = clampText(family.repeat(40), 10);
    expect(out).toBe(`${family.repeat(9)}…`);
    expect(clampText('é'.repeat(5), 5)).toBe('é'.repeat(5));
  });

  it('clamps before escaping, so an entity is never cut', () => {
    const html = compositionHtml('hero', { headline: '&<'.repeat(60), kicker: '' }, null);
    const h1 = /<h1>(.*)<\/h1>/.exec(html)?.[1] ?? '';
    expect(h1).not.toMatch(/&(?!amp;|lt;|gt;|quot;)/);
    expect(h1).toBe(`${'&amp;&lt;'.repeat(44)}&amp;…`);
  });
});

describe('composition HTML snapshots', () => {
  for (const size of SIZES)
    for (const [name, title] of Object.entries(TITLES))
      it(`${size} with a ${name} title`, () => {
        const html = compositionHtml(size, { headline: title, kicker: KICKER }, null);
        expect(html).toContain(`<body class="compose compose-${size}">`);
        expect(html).toContain(`<h1>${clampText(title, HEADLINE_MAX)}</h1>`);
        expect(html).toContain('<span class="kicker">New article</span>');
        expect(html).toContain('<img class="mark" src="data:image/svg+xml;base64,');
        expect(strip(html)).toMatchSnapshot();
      });
});

describe('XSS', () => {
  const headline = '<script>alert(1)</script>';
  const kicker = '<img src=x onerror=alert(1)>';
  const png = join(work, 'xss-bg.png');
  writeFileSync(png, makePng(4, 4, [255, 255, 255]));

  for (const withBg of [false, true])
    it(`renders markup as text (${withBg ? 'with' : 'without'} a background)`, () => {
      const html = compositionHtml('hero', { headline, kicker }, withBg ? readBackground(png) : null);
      expect(html).toContain('<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<[^>]*onerror/i);
      expect(html.match(/<img/g)?.length).toBe(withBg ? 2 : 1);
    });

  it('keeps quotes out of attributes', () => {
    const html = compositionHtml('square', { headline: '"><b>x</b>', kicker: "'><i>y</i>" }, null);
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('&quot;&gt;&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('no remote resources', () => {
  const png = join(work, 'net-bg.png');
  writeFileSync(png, makePng(4, 4, [10, 200, 30]));
  for (const size of SIZES)
    for (const withBg of [false, true])
      it(`${size} ${withBg ? 'with' : 'without'} background loads nothing remote`, () => {
        const html = compositionHtml(
          size,
          { headline: SHORT, kicker: KICKER },
          withBg ? readBackground(png) : null,
        );
        expect(html).not.toMatch(/https?:/i);
        expect(html).not.toMatch(/(src|href)\s*=\s*["']?\/\//i);
        expect(html).not.toMatch(/url\(\s*["']?(?!data:)[^)]/i);
        expect(html).not.toMatch(/@import/i);
        expect(html).not.toMatch(/@font-face/i);
        expect(html).not.toMatch(/<link/i);
        expect(html).not.toMatch(/<script/i);
        for (const m of html.matchAll(/\s(?:src|href)="([^"]*)"/g)) expect(m[1]).toMatch(/^data:image\//);
        expect(html).toContain(
          `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">`,
        );
      });
});

describe('WCAG AA contrast', () => {
  const p = COMPOSITION_PALETTE;
  const scrimOnWhite = blend(rgb(p.ink), [255, 255, 255], p.scrimMinAlpha);
  const colours = { headline: p.headline, kicker: p.kicker, wordmark: p.wordmark };

  for (const [name, hex] of Object.entries(colours)) {
    it(`${name} on the scrim over a white background is at least 4.5:1`, () => {
      expect(contrast(rgb(hex), scrimOnWhite)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${name} on plain ink is at least 4.5:1`, () => {
      expect(contrast(rgb(hex), rgb(p.ink))).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('matches the expected ratios', () => {
    const near = (v: number, want: number) => expect(Math.abs(v - want)).toBeLessThan(0.1);
    near(contrast(rgb(p.headline), scrimOnWhite), 10.13);
    near(contrast(rgb(p.kicker), scrimOnWhite), 8.01);
    near(contrast(rgb(p.wordmark), scrimOnWhite), 5.37);
    near(contrast(rgb(p.headline), rgb(p.ink)), 18.68);
    near(contrast(rgb(p.kicker), rgb(p.ink)), 14.76);
    near(contrast(rgb(p.wordmark), rgb(p.ink)), 9.9);
  });

  it('the template uses exactly these colours', () => {
    const html = compositionHtml('video', { headline: SHORT, kicker: KICKER }, null);
    const [r, g, b] = rgb(p.ink);
    expect(html).toContain(
      `:root{--ink:${p.ink};--headline:${p.headline};--kicker:${p.kicker};--wordmark:${p.wordmark};--scrim:rgba(${r},${g},${b},${p.scrimMinAlpha})}`,
    );
    const css = readFileSync(new URL('../assets/templates/composition.css', import.meta.url), 'utf8');
    // no colour is hard-coded in the stylesheet: they all come from the palette variables
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(css).toMatch(/\.panel\s*{[^}]*background:\s*var\(--scrim\)/);
    expect(css).toMatch(/h1\s*{[^}]*color:\s*var\(--headline\)/);
  });
});

describe('background', () => {
  const dir = mkdtempSync(join(work, 'bg-'));
  const write = (name: string, data: Buffer | string) => {
    const f = join(dir, name);
    writeFileSync(f, data);
    return f;
  };
  const svg = write('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const textPng = write('fake.png', 'hello, not an image');
  const big = join(dir, 'big.png');
  const fd = openSync(big, 'w');
  writeSync(fd, makePng(1, 1, [0, 0, 0]));
  ftruncateSync(fd, BACKGROUND_MAX_BYTES + 1);
  closeSync(fd);
  const sub = join(dir, 'folder.png');
  mkdirSync(sub);

  const plain: Array<[string, string | null | undefined]> = [
    ['no path', undefined],
    ['null', null],
    ['an empty path', ''],
    ['a missing file', join(dir, 'missing.png')],
    ['a directory', sub],
    ['an SVG', svg],
    ['a .png file holding text', textPng],
    ['a file over 15 MB', big],
  ];
  for (const [name, file] of plain)
    it(`falls back to the plain brand background for ${name}`, () => {
      expect(readBackground(file)).toBeNull();
      const c = compositionJobs({ headline: SHORT, kicker: KICKER, background: file }, dir);
      expect(c.background).toBe('plain');
      expect(c.jobs).toHaveLength(3);
      for (const j of c.jobs) {
        expect(j.html).not.toContain('class="bg"');
        expect(j.html.match(/<img/g)?.length).toBe(1);
      }
    });

  it('accepts PNG, JPEG and WebP by their bytes, whatever the extension', () => {
    expect(readBackground(write('a.bin', makePng(2, 2, [1, 2, 3])))?.mime).toBe('image/png');
    expect(readBackground(write('b.png', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])))?.mime).toBe(
      'image/jpeg',
    );
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
    expect(readBackground(write('c.jpg', webp))?.mime).toBe('image/webp');
  });

  it('a valid PNG gives an image composition', () => {
    const file = write('cover.png', makePng(16, 9, [200, 50, 50]));
    const c = compositionJobs({ headline: SHORT, kicker: KICKER, background: file }, dir);
    expect(c.background).toBe('image');
    const bg = readBackground(file);
    for (const j of c.jobs) expect(j.html).toContain(`<img class="bg" src="${bg?.dataUrl}" alt="">`);
  });
});

describe('composition jobs', () => {
  it('builds three locked jobs, one per size, with stable file names', () => {
    const c = compositionJobs({ headline: SHORT, kicker: KICKER }, '/out');
    expect(c.files).toEqual({
      hero: join('/out', 'composed-1200x630.png'),
      square: join('/out', 'composed-1080x1080.png'),
      video: join('/out', 'composed-1280x720.png'),
    });
    expect(c.jobs.map((j) => [j.width, j.height, j.locked])).toEqual([
      [1200, 630, true],
      [1080, 1080, true],
      [1280, 720, true],
    ]);
  });
});

// =====================================================================================
// Browser tests (Chromium; skipped where no browser is installed, run on the devbox)
// =====================================================================================

type Browser = import('playwright-core').Browser;
let browser: Browser | null = null;
try {
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath: process.env.AOM_CHROMIUM_PATH || undefined,
    args: ['--font-render-hinting=none'],
  });
} catch {
  browser = null;
}
afterAll(async () => {
  await browser?.close();
});

const keepDir = process.env.AOM_VIDEO_COMPOSE_OUT;

/** A test-only page with JavaScript on (the production page has it off) and every request aborted. */
async function checkPage(html: string, width: number, height: number) {
  if (!browser) throw new Error('no browser');
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    bypassCSP: true,
  });
  const requests: string[] = [];
  await ctx.route('**/*', (r) => {
    requests.push(r.request().url());
    return r.abort();
  });
  const page = await ctx.newPage();
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.setContent(html, { waitUntil: 'load' });
  return { ctx, page, requests, dialogs };
}

describe.skipIf(!browser)('composition in Chromium', () => {
  const white = join(work, 'white.png');
  writeFileSync(white, makePng(64, 64, [255, 255, 255]));

  for (const size of SIZES)
    for (const [name, title] of Object.entries(TITLES))
      it(`${size} with a ${name} title shows everything, uncropped`, async () => {
        const { width, height } = COMPOSITION_SIZES[size];
        const out = join(keepDir ?? work, `${name}-${size}`);
        const res = await renderComposition({ headline: title, kicker: KICKER, background: white }, out);
        expect(res.blockedRequests).toBe(0);
        expect(res.background).toBe('image');
        expect(pngSize(readFileSync(res.files[size]))).toEqual({ width, height });

        const html = compositionHtml(size, { headline: title, kicker: KICKER }, readBackground(white));
        const { ctx, page } = await checkPage(html, width, height);
        try {
          for (const sel of ['.mark', '.wordmark', '.kicker', 'h1']) {
            const box = await page.locator(sel).boundingBox();
            expect(box, sel).not.toBeNull();
            if (!box) continue;
            expect(box.x, sel).toBeGreaterThanOrEqual(0);
            expect(box.y, sel).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width, sel).toBeLessThanOrEqual(width);
            expect(box.y + box.height, sel).toBeLessThanOrEqual(height);
          }
          // not clamped by the CSS safety net: the whole headline is laid out
          const h1 = (await page.evaluate(
            '(() => { const el = document.querySelector("h1"); return { scroll: el.scrollHeight, client: el.clientHeight }; })()',
          )) as { scroll: number; client: number };
          expect(h1.scroll).toBeLessThanOrEqual(h1.client + 1);
          expect(await page.locator('h1').textContent()).toBe(clampText(title, HEADLINE_MAX));
        } finally {
          await ctx.close();
        }
      });

  it('markup in the title and kicker stays text: no script runs, nothing is injected', async () => {
    const headline = '<script>alert(1)</script>';
    const kicker = '<img src=x onerror=alert(1)>';
    const html = compositionHtml('hero', { headline, kicker }, readBackground(white));
    const { ctx, page, dialogs, requests } = await checkPage(html, 1200, 630);
    try {
      expect(dialogs).toEqual([]);
      expect(requests).toEqual([]); // the injected <img src=x> would have asked for "x"
      expect(await page.locator('script').count()).toBe(0);
      expect(await page.locator('img').count()).toBe(2);
      expect(await page.locator('h1').textContent()).toBe(headline);
      expect(await page.locator('.kicker').textContent()).toBe(kicker);
    } finally {
      await ctx.close();
    }
    const res = await renderComposition({ headline, kicker, background: white }, join(work, 'xss'));
    expect(res.blockedRequests).toBe(0);
  });

  it('the plain composition is on the ink background in every size', async () => {
    const res = await renderComposition({ headline: SHORT, kicker: KICKER }, join(keepDir ?? work, 'plain'));
    expect(res.background).toBe('plain');
    expect(res.blockedRequests).toBe(0);
    for (const size of SIZES) {
      const png = readFileSync(res.files[size]);
      const { width, height } = COMPOSITION_SIZES[size];
      expect(pngSize(png)).toEqual({ width, height });
      expect(pngPixel(png, width - 10, 10)).toEqual(rgb(COMPOSITION_PALETTE.ink));
    }
  });

  it('the request counter of a locked job works (negative control)', async () => {
    const [res] = await renderPngs([
      {
        html: '<!doctype html><html><body><img src="http://127.0.0.1:9/x.png"></body></html>',
        width: 100,
        height: 100,
        out: join(work, 'control.png'),
        locked: true,
      },
    ]);
    expect(res?.blockedRequests).toEqual(['http://127.0.0.1:9/x.png']);
  });
});
