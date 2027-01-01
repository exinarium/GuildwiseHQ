import type { GameExternal, GameExternalKind } from './index.ts';

/**
 * What a page, style sheet or script of a web game refers to (APP-4 3.6): its own files, things on the internet, its
 * title and whether it saves progress. Simple linear patterns only (bounded quantifiers, no nesting): the input is
 * untrusted and may be up to 20 MB.
 */

const LIBRARIES = ['phaser', 'pixi', 'p5', 'three', 'howler', 'jquery', 'gsap', 'tone', 'react', 'vue'];
const ENGINES = ['phaser', 'pixi', 'p5', 'three', 'howler'];
const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
const FONT_EXT = /\.(woff2?|ttf|otf)$/i;
const IGNORED = /^(data:|blob:|#|mailto:|tel:|javascript:|about:)/i;
const SCHEME = /^[a-z][a-z0-9+.-]{0,30}:/i;

/** Resolves a relative reference against a folder by string work on segments; null when it climbs above the top. */
export function resolveRef(dir: readonly string[], raw: string): string | null {
  const out = raw.startsWith('/') ? [] : [...dir];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length ? out.join('/') : null;
}

const fileNameOf = (url: string): string => {
  const clean = url.replace(/[?#].*$/, '');
  return (clean.slice(clean.lastIndexOf('/') + 1) || clean).toLowerCase();
};

/** The library a script or style on the internet is: a known name, else its file name. */
function libraryOf(url: string): string {
  const name = fileNameOf(url);
  const known = LIBRARIES.find(
    (l) =>
      name === `${l}.js` || name.startsWith(`${l}.`) || name.startsWith(`${l}-`) || name.startsWith(`${l}@`),
  );
  if (known) return known;
  const inPath = LIBRARIES.find((l) => new RegExp(`/${l}(@[^/]*)?/`, 'i').test(url));
  return inPath ?? name;
}

/** A game engine by file name (`phaser.min.js`, `pixi-7.js`), kept or on the internet. */
export function engineOf(pathOrUrl: string): string | null {
  const name = fileNameOf(pathOrUrl);
  if (!name.endsWith('.js')) return null;
  return (
    ENGINES.find((e) => name === `${e}.js` || name.startsWith(`${e}.`) || name.startsWith(`${e}-`)) ?? null
  );
}

type Found = { refs: string[]; external: GameExternal[] };

function add(found: Found, dir: readonly string[], raw: string, kind: GameExternalKind): void {
  const ref = raw.trim();
  if (!ref || IGNORED.test(ref)) return;
  if (/^(https?:)?\/\//i.test(ref)) {
    const url = ref.startsWith('//') ? `https:${ref}` : ref;
    const host = (/^https?:\/\/([^/?#:]{1,253})/i.exec(url)?.[1] ?? '').toLowerCase();
    const k: GameExternalKind =
      kind !== 'link' && (FONT_HOSTS.has(host) || FONT_EXT.test(fileNameOf(url))) ? 'font' : kind;
    found.external.push({
      url,
      host,
      kind: k,
      library: k === 'script' || k === 'style' ? libraryOf(url) : null,
    });
    return;
  }
  if (SCHEME.test(ref)) return;
  let clean = ref.replace(/[?#].*$/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep it as written
  }
  if (!clean) return;
  found.refs.push(resolveRef(dir, clean) ?? clean);
}

// Each pattern's bounded runs stop at the character that begins its next possible match (`<` for a tag, `(` for
// `url(`), so a failed try never scans past the next start and a whole file is read in linear time.
const TAG = /<(script|link|img|audio|video|source|a|object|iframe|embed)\b([^<>]{0,4000})>/gi;
const ATTR =
  /(?:^|\s)(src|href|poster|data)\s{0,20}=\s{0,20}(?:"([^"]{0,2000})"|'([^']{0,2000})'|([^\s"'>]{1,2000}))/gi;
const URL_FN = /url\(\s{0,20}(?:"([^"(]{0,2000})"|'([^'(]{0,2000})'|([^()"'\s]{0,2000}))\s{0,20}\)/gi;
const SAVES = /\b(localStorage|indexedDB)\b/;

function tagKind(tag: string, attrs: string, value: string): GameExternalKind {
  switch (tag) {
    case 'script':
      return 'script';
    case 'link':
      return /rel\s*=\s*["']?[^"'>]{0,100}stylesheet/i.test(attrs) || /\.css$/i.test(fileNameOf(value))
        ? 'style'
        : 'image';
    case 'img':
      return 'image';
    case 'a':
      return 'link';
    default:
      return 'media';
  }
}

function scanUrls(found: Found, text: string, dir: readonly string[]): void {
  for (const m of text.matchAll(URL_FN)) {
    const v = m[1] ?? m[2] ?? m[3] ?? '';
    add(found, dir, v, FONT_EXT.test(fileNameOf(v)) ? 'font' : 'image');
  }
}

export function scanHtml(
  text: string,
  dir: readonly string[],
): Found & { page: { title: string | null; viewport: boolean; canvas: boolean }; saves: boolean } {
  const found: Found = { refs: [], external: [] };
  for (const t of text.matchAll(TAG)) {
    const tag = (t[1] ?? '').toLowerCase();
    const attrs = t[2] ?? '';
    for (const a of attrs.matchAll(ATTR)) {
      const v = a[2] ?? a[3] ?? a[4] ?? '';
      add(found, dir, v, tagKind(tag, attrs, v));
    }
  }
  scanUrls(found, text, dir);
  const title = /<title[^<>]{0,200}>([^<]{0,500})<\/title>/i.exec(text)?.[1]?.trim() || null;
  return {
    ...found,
    page: {
      title,
      viewport: /<meta\b[^<>]{0,500}name\s{0,20}=\s{0,20}["']?viewport/i.test(text),
      canvas: /<canvas\b/i.test(text),
    },
    saves: SAVES.test(text),
  };
}

export function scanCss(text: string, dir: readonly string[]): Found {
  const found: Found = { refs: [], external: [] };
  scanUrls(found, text, dir);
  for (const m of text.matchAll(/@import\s{1,20}(?:"([^"]{0,2000})"|'([^']{0,2000})')/gi))
    add(found, dir, m[1] ?? m[2] ?? '', 'style');
  return found;
}

const ASSET_LITERAL =
  /["'`]([\w\-./ ]{1,240}\.(?:png|jpe?g|gif|webp|svg|avif|mp3|m4a|aac|ogg|oga|wav|opus|woff2?|ttf|otf|mp4|webm|json|css|js))["'`]/gi;

export function scanJs(
  text: string,
  dir: readonly string[],
): Found & { looseRefs: string[]; saves: boolean } {
  const found: Found = { refs: [], external: [] };
  const explicit = new Set<string>();
  // `import "x"` and `... from "x"` as two patterns: no run of names before `from` to scan back and forth over.
  for (const m of text.matchAll(
    /\bimport\s{0,20}["']([^"'\n]{1,2000})["']|(?<=[\w$}*][ \t\r\n]{0,20})\bfrom\s{0,20}["']([^"'\n]{1,2000})["']/g,
  )) {
    const v = m[1] ?? m[2] ?? '';
    explicit.add(v);
    add(found, dir, v, 'script');
  }
  for (const m of text.matchAll(/\bfetch\(\s{0,20}["'`]([^"'`\n]{1,2000})["'`]/g)) {
    explicit.add(m[1] ?? '');
    add(found, dir, m[1] ?? '', 'fetch');
  }
  const looseRefs = new Set<string>();
  for (const m of text.matchAll(ASSET_LITERAL)) {
    const v = m[1] ?? '';
    if (explicit.has(v) || v.startsWith('/')) continue;
    looseRefs.add(v);
  }
  return { ...found, looseRefs: [...looseRefs], saves: SAVES.test(text) };
}
