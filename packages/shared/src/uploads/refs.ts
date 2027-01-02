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

/**
 * A relative reference split once into how many folders it climbs (`ups`) and what it names below that (`rest`), so
 * that `resolveRef(dir, raw)` is `[...dir.slice(0, dir.length - ups), ...rest]` when `dir` has at least `ups` folders
 * and the result is not empty, else null. `absolute` references start at the top whatever the folder.
 */
export function splitRef(raw: string): { absolute: boolean; ups: number; rest: string[] } {
  const absolute = raw.startsWith('/');
  const rest: string[] = [];
  let ups = 0;
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (rest.length) rest.pop();
      else ups++;
    } else rest.push(seg);
  }
  return { absolute, ups, rest };
}

/** `resolveRef(dir, raw)` from `splitRef(raw)` and the folder's path (`dir.join('/')`) and folder count. */
export function joinRef(dirPath: string, dirLength: number, ref: ReturnType<typeof splitRef>): string | null {
  const { absolute, ups, rest } = ref;
  if (absolute || dirLength === 0) return ups > 0 || !rest.length ? null : rest.join('/');
  if (dirLength < ups || (dirLength === ups && !rest.length)) return null;
  let cut = dirPath.length;
  for (let i = 0; i < ups; i++) cut = dirPath.lastIndexOf('/', cut - 1);
  const base = cut <= 0 ? '' : dirPath.slice(0, cut);
  if (!rest.length) return base;
  return base ? `${base}/${rest.join('/')}` : rest.join('/');
}

/** The same as GAME_UPLOAD_LIMITS.maxPathBytes and maxDepth (checked by a test; index.ts imports this file). */
export const REF_MAX_BYTES = 240;
export const REF_MAX_DEPTH = 16;
/** Internet addresses and library names are kept this long at most; the summary shows no more. */
export const MAX_KEPT_URL = 200;

const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

/**
 * A relative reference as a file keeps it: written out once as the folders it climbs and the name below them
 * (`./img/../a.png` is `a.png`, `x/../../a.png` is `../a.png`, `/img/a.png` stays), never with the file's own folder
 * in front, so a short reference stays short wherever the file is. `splitRef` of it gives what `splitRef` of the
 * reference gives. A name below longer than any kept path can be is cut and ends in `…`: it could not be found before
 * and still cannot (the result stays longer than a kept path). Climbing more folders than any path has stays a climb
 * past the top.
 */
export function storedRef(raw: string): string {
  const { absolute, ups, rest } = splitRef(raw);
  let below = rest.join('/');
  if (below.length > REF_MAX_BYTES || utf8Length(below) > REF_MAX_BYTES)
    below = `${[...below].slice(0, REF_MAX_BYTES).join('')}…`;
  const climb = `${absolute ? '/' : ''}${'../'.repeat(Math.min(ups, REF_MAX_DEPTH + 1))}`;
  return `${climb}${below}` || '.';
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

/** At most this many distinct references and internet addresses are kept per file: the summary shows a few anyway. */
export const MAX_REFS_PER_FILE = 1000;

type Found = { refs: string[]; external: GameExternal[]; seen: Set<string> };

const newFound = (): Found => ({ refs: [], external: [], seen: new Set() });
const foundOf = ({ refs, external }: Found) => ({ refs, external });

function add(found: Found, raw: string, kind: GameExternalKind): void {
  const ref = raw.trim();
  if (!ref || IGNORED.test(ref)) return;
  // each reference once per file (and kind), and no more than the cap: work and storage stay bounded
  const key = `${kind} ${ref}`;
  if (found.seen.has(key)) return;
  if (found.refs.length + found.external.length >= MAX_REFS_PER_FILE) return;
  found.seen.add(key);
  if (/^(https?:)?\/\//i.test(ref)) {
    const url = ref.startsWith('//') ? `https:${ref}` : ref;
    const host = (/^https?:\/\/([^/?#:]{1,253})/i.exec(url)?.[1] ?? '').toLowerCase();
    const k: GameExternalKind =
      kind !== 'link' && (FONT_HOSTS.has(host) || FONT_EXT.test(fileNameOf(url))) ? 'font' : kind;
    found.external.push({
      url: url.slice(0, MAX_KEPT_URL),
      host,
      kind: k,
      library: k === 'script' || k === 'style' ? libraryOf(url).slice(0, MAX_KEPT_URL) : null,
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
  found.refs.push(storedRef(clean));
}

// Each pattern's bounded runs stop at the character that begins its next possible match (`<` for a tag, `(` or
// the same quote for `url(`), so a failed try never scans past the next start and a whole file is read in linear time.
const TAG = /<(script|link|img|audio|video|source|a|object|iframe|embed)\b([^<>]{0,4000})>/gi;
const ATTR =
  /(?:^|\s)(src|href|poster|data)\s{0,20}=\s{0,20}(?:"([^"]{0,2000})"|'([^']{0,2000})'|([^\s"'>]{1,2000}))/gi;
// A quoted value may hold `(` (`url("image (1).png")`): its run stops at the closing quote, and a run of one quote
// kind ends at the next start that uses the same quote, so the total work stays linear.
const URL_FN = /url\(\s{0,20}(?:"([^"\n]{0,2000})"|'([^'\n]{0,2000})'|([^()"'\s]{0,2000}))\s{0,20}\)/gi;
const SAVES = /\b(localStorage|indexedDB)\b/;

/** The kind of what a tag loads; `stylesheet` is whether a `<link>` says rel=stylesheet, worked out once per tag. */
function tagKind(tag: string, stylesheet: boolean, value: string): GameExternalKind {
  switch (tag) {
    case 'script':
      return 'script';
    case 'link':
      return stylesheet || /\.css$/i.test(fileNameOf(value)) ? 'style' : 'image';
    case 'img':
      return 'image';
    case 'a':
      return 'link';
    default:
      return 'media';
  }
}

function scanUrls(found: Found, text: string): void {
  for (const m of text.matchAll(URL_FN)) {
    const v = m[1] ?? m[2] ?? m[3] ?? '';
    add(found, v, FONT_EXT.test(fileNameOf(v)) ? 'font' : 'image');
  }
}

export function scanHtml(text: string): Omit<Found, 'seen'> & {
  page: { title: string | null; viewport: boolean; canvas: boolean };
  saves: boolean;
} {
  const found = newFound();
  for (const t of text.matchAll(TAG)) {
    const tag = (t[1] ?? '').toLowerCase();
    const attrs = t[2] ?? '';
    const stylesheet = tag === 'link' && /rel\s{0,20}=\s{0,20}["']?[^"'<>]{0,100}stylesheet/i.test(attrs);
    for (const a of attrs.matchAll(ATTR)) {
      const v = a[2] ?? a[3] ?? a[4] ?? '';
      add(found, v, tagKind(tag, stylesheet, v));
    }
  }
  scanUrls(found, text);
  const title = /<title[^<>]{0,200}>([^<]{0,500})<\/title>/i.exec(text)?.[1]?.trim() || null;
  return {
    ...foundOf(found),
    page: {
      title,
      viewport: /<meta\b[^<>]{0,500}name\s{0,20}=\s{0,20}["']?viewport/i.test(text),
      canvas: /<canvas\b/i.test(text),
    },
    saves: SAVES.test(text),
  };
}

export function scanCss(text: string): Omit<Found, 'seen'> {
  const found = newFound();
  scanUrls(found, text);
  for (const m of text.matchAll(/@import\s{1,20}(?:"([^"]{0,2000})"|'([^']{0,2000})')/gi))
    add(found, m[1] ?? m[2] ?? '', 'style');
  return foundOf(found);
}

const ASSET_LITERAL =
  /["'`]([\w\-./ ]{1,240}\.(?:png|jpe?g|gif|webp|svg|avif|mp3|m4a|aac|ogg|oga|wav|opus|woff2?|ttf|otf|mp4|webm|json|css|js))["'`]/gi;

export function scanJs(text: string): Omit<Found, 'seen'> & { looseRefs: string[]; saves: boolean } {
  const found = newFound();
  const explicit = new Set<string>();
  // `import "x"` and `... from "x"` as two patterns: no run of names before `from` to scan back and forth over.
  for (const m of text.matchAll(
    /\bimport\s{0,20}["']([^"'\n]{1,2000})["']|(?<=[\w$}*][ \t\r\n]{0,20})\bfrom\s{0,20}["']([^"'\n]{1,2000})["']/g,
  )) {
    const v = m[1] ?? m[2] ?? '';
    explicit.add(v);
    add(found, v, 'script');
  }
  for (const m of text.matchAll(/\bfetch\(\s{0,20}["'`]([^"'`\n]{1,2000})["'`]/g)) {
    explicit.add(m[1] ?? '');
    add(found, m[1] ?? '', 'fetch');
  }
  const looseRefs = new Set<string>();
  for (const m of text.matchAll(ASSET_LITERAL)) {
    const v = m[1] ?? '';
    if (explicit.has(v) || v.startsWith('/')) continue;
    if (looseRefs.size >= MAX_REFS_PER_FILE) break;
    looseRefs.add(v);
  }
  return { ...foundOf(found), looseRefs: [...looseRefs], saves: SAVES.test(text) };
}
