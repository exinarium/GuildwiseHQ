import { readFileSync, statSync } from 'node:fs';
import type { VideoScene } from '@aom/shared';
import { assetPath } from './assets.ts';

export type Orientation = 'landscape' | 'portrait';

export const SIZES: Record<Orientation, { width: number; height: number }> = {
  landscape: { width: 1920, height: 1080 },
  portrait: { width: 1080, height: 1920 },
};

export const THUMB_SIZE = { width: 1280, height: 720 };

/** Pictures the image scenes may show, as local file paths. Missing ones fall back to the logo. */
export interface SceneImages {
  cover?: string;
  release?: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

function dataUrl(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase() ?? 'png';
  return `data:${MIME[ext] ?? 'application/octet-stream'};base64,${readFileSync(file).toString('base64')}`;
}

const logoUrl = (): string => dataUrl(assetPath('logo-mark.svg'));

const page = (orient: Orientation | 'thumb', body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${readFileSync(assetPath('templates/scene.css'), 'utf8')}</style></head><body class="${orient}">${body}</body></html>`;

const brand = (): string => `<div class="brand"><img src="${logoUrl()}" alt="">Guildwise HQ</div>`;

/** The geometry of the help video well in the branded frame (pixels of the full frame). */
export function clipBox(orient: Orientation): { x: number; y: number; w: number; h: number; strip: number } {
  return orient === 'landscape'
    ? { x: 160, y: 140, w: 1600, h: 900, strip: 100 }
    : { x: 40, y: 640, w: 1000, h: 562, strip: 220 };
}

/** The branded frame a help video clip is overlaid on (the clip goes into the well). */
export function clipFrameHtml(orient: Orientation, title: string): string {
  const b = clipBox(orient);
  return page(
    orient,
    `<style>:root{--strip:${b.strip}px}</style>
<div class="strip"><small>Guildwise HQ</small>${esc(title)}</div>
<div class="well" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px"></div>`,
  );
}

/** Languages that are not worth a label on a code card: plain text has no language to name. */
const PLAIN_LANGS = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'none']);
/** The language label of a code card, or '' when it is plain text (the card then shows no label). */
export const codeLangLabel = (lang: string): string =>
  PLAIN_LANGS.has(lang.trim().toLowerCase()) ? '' : lang.trim();

/** HTML of a (non clip) scene card. */
export function sceneHtml(scene: VideoScene, orient: Orientation, images: SceneImages = {}): string {
  switch (scene.type) {
    case 'title':
      return page(
        orient,
        `<div class="kicker">Guildwise HQ</div><h1>${esc(scene.heading)}</h1>${scene.sub ? `<div class="sub">${esc(scene.sub)}</div>` : ''}${brand()}`,
      );
    case 'points':
      return page(
        orient,
        `<h2>${esc(scene.heading)}</h2><ul>${scene.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>${brand()}`,
      );
    case 'quote':
      return page(orient, `<div class="quote">${esc(scene.text)}</div>${brand()}`);
    case 'code':
      return page(
        orient,
        `${codeLangLabel(scene.lang) ? `<div class="lang">${esc(scene.lang)}</div>` : ''}<pre>${esc(scene.code)}</pre>${brand()}`,
      );
    case 'image': {
      const file =
        scene.src === 'cover' ? images.cover : scene.src === 'release' ? images.release : undefined;
      if (!file)
        return page(
          orient,
          `<div class="center" style="display:flex;flex-direction:column;align-items:center"><img class="logo-big" src="${logoUrl()}" alt=""><h1>Guildwise HQ</h1>${scene.caption ? `<div class="sub">${esc(scene.caption)}</div>` : ''}</div>`,
        );
      return page(
        orient,
        `<div class="image" style="background-image:url('${dataUrl(file)}')"></div>${scene.caption ? `<div class="caption">${esc(scene.caption)}</div>` : ''}${brand()}`,
      );
    }
    case 'outro':
      return page(
        orient,
        `<div class="center" style="display:flex;flex-direction:column;align-items:center"><img class="logo-big" src="${logoUrl()}" alt=""><h1>${esc(scene.heading ?? 'Guildwise HQ')}</h1><div class="sub">${esc(scene.sub ?? 'Open source. Link in the description.')}</div></div>`,
      );
    case 'clip':
      throw new Error('clip scenes use clipFrameHtml');
  }
}

/** The 1280x720 thumbnail. */
export function thumbnailHtml(title: string, kicker: string): string {
  return page('thumb', `<div class="kicker">${esc(kicker)}</div><h1>${esc(title)}</h1>${brand()}`);
}

// ---------------------------------------------------------------------------------------------
// Composed images: a background picture under a brand overlay (headline, kicker, Guildwise mark).
// ---------------------------------------------------------------------------------------------

/** The three outputs of one composition. */
export const COMPOSITION_SIZES = {
  hero: { width: 1200, height: 630 }, // blog hero and og:image
  square: { width: 1080, height: 1080 }, // Instagram
  video: { width: 1280, height: 720 }, // YouTube
} as const;
export type CompositionSize = keyof typeof COMPOSITION_SIZES;

/**
 * The 2.0 brand palette (docs/design/ui/design-system.md). The template reads these through CSS
 * variables, so the contrast test and the rendered pixels share one source.
 */
export const COMPOSITION_PALETTE = {
  ink: '#0D1220', // plain background and scrim colour
  headline: '#FFFFFF',
  kicker: '#D4F24A', // lime
  wordmark: '#B4BDD0',
  scrimMinAlpha: 0.8, // minimum scrim opacity behind any text (0.7 would fail AA for the wordmark)
} as const;

/**
 * Length limits, in graphemes. HEADLINE_MAX is 90: the longest headline still fits every size
 * (the hero in 4 lines, the square in 6 lines, the video frame in 4 lines) in Liberation Sans Bold
 * and DejaVu Sans Bold. Longer text is cut at a word boundary and ends with an ellipsis.
 */
export const HEADLINE_MAX = 90;
export const KICKER_MAX = 32;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Normalises whitespace and shortens text to at most `max` graphemes, cutting at a word boundary
 * and ending with an ellipsis. Clamp before escaping, so a cut never lands inside an entity.
 */
export function clampText(text: string, max: number): string {
  const clean = text
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const parts = Array.from(graphemes.segment(clean), (s) => s.segment);
  if (parts.length <= max) return clean;
  if (max <= 0) return '';
  let head = parts.slice(0, max - 1).join('');
  const space = head.lastIndexOf(' ');
  if (space > 0) head = head.slice(0, space);
  head = head.replace(/[\s,;:.\-–—]+$/u, '');
  return `${head}…`;
}

/** A validated background: produced only by readBackground, never from a caller string. */
export interface BackgroundImage {
  readonly dataUrl: string;
  readonly mime: 'image/png' | 'image/jpeg' | 'image/webp';
}

/** Largest background file accepted (bytes). */
export const BACKGROUND_MAX_BYTES = 15 * 1024 * 1024;

function sniffImage(b: Buffer): BackgroundImage['mime'] | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
  return null;
}

/**
 * Reads a local background picture (PNG, JPEG or WebP, recognised by its bytes, never by its name).
 * Returns null for anything else (no path, missing, not a file, too big, SVG or unknown bytes):
 * the composition then uses the plain brand background.
 */
export function readBackground(file: string | null | undefined): BackgroundImage | null {
  if (!file) return null;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size === 0 || st.size > BACKGROUND_MAX_BYTES) return null;
    const bytes = readFileSync(file);
    if (bytes.length > BACKGROUND_MAX_BYTES) return null;
    const mime = sniffImage(bytes);
    if (!mime) return null;
    return { mime, dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
  } catch {
    return null;
  }
}

/** The page's own policy: nothing but inline styles and data: images and fonts may load. */
const COMPOSITION_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The CSS variables of the composition, generated from COMPOSITION_PALETTE. */
export function compositionVars(): string {
  const p = COMPOSITION_PALETTE;
  const [r, g, b] = hexToRgb(p.ink);
  return `:root{--ink:${p.ink};--headline:${p.headline};--kicker:${p.kicker};--wordmark:${p.wordmark};--scrim:rgba(${r},${g},${b},${p.scrimMinAlpha})}`;
}

/**
 * HTML of one composed image: the background (or plain ink) under a scrim panel that holds the
 * Guildwise mark, the kicker and the headline. Loads nothing remote; text goes only into element content.
 */
export function compositionHtml(
  size: CompositionSize,
  text: { headline: string; kicker: string },
  background: BackgroundImage | null,
): string {
  const headline = esc(clampText(text.headline, HEADLINE_MAX));
  const kicker = esc(clampText(text.kicker, KICKER_MAX));
  const css = readFileSync(assetPath('templates/composition.css'), 'utf8');
  const bg = background ? `<img class="bg" src="${background.dataUrl}" alt="">` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${COMPOSITION_CSP}"><style>${compositionVars()}</style><style>${css}</style></head><body class="compose compose-${size}">${bg}<div class="panel"><div class="head"><img class="mark" src="${logoUrl()}" alt=""><span class="wordmark">Guildwise HQ</span>${kicker ? `<span class="kicker">${kicker}</span>` : ''}</div><h1>${headline}</h1></div></body></html>`;
}
