import { z } from 'zod';
import { EXECUTABLE_EXTENSIONS, executableMagic } from '../attachments/index.ts';
import { engineOf, joinRef, MAX_KEPT_URL, scanCss, scanHtml, scanJs, splitRef } from './refs.ts';

/**
 * Web-game uploads: the files of a game made as a web page, checked before a project is made from them
 * (docs/investigations/APP-4 section 3, APP-16). Browser-safe: limits, the allow-list, one plain sentence per refusal,
 * the name checks and the summary. The in-memory reader (zip) is Node only: `@aom/shared/uploads/read`.
 *
 * Separate from card attachments on purpose: widening what a game may hold never widens what a card may hold.
 */

export const GAME_UPLOAD_LIMITS = {
  /** One request body, one loose file, one expanded entry. */
  maxFileBytes: 20 * 1024 * 1024,
  /** All stored parts of one upload, as sent. */
  maxUploadBytes: 100 * 1024 * 1024,
  /** All accepted files, expanded. */
  maxExpandedBytes: 200 * 1024 * 1024,
  /** Zip entries in one central directory, and files in the whole upload. */
  maxFiles: 2000,
  maxDepth: 16,
  maxPathBytes: 240,
  maxNameChars: 200,
  /** The unpack ratio is only judged once an entry has grown past this many bytes. */
  ratioFromBytes: 1024 * 1024,
  maxRatio: 100,
  /**
   * References to the game's own files, and apart from them internet addresses, kept in the scans of one upload and
   * checked in its summary; past this the rest are not kept and the summary says it stopped.
   */
  maxCheckedRefs: 20_000,
  /** An upload no project uses is removed this many days after its last file. */
  keepDays: 14,
} as const;
export type GameUploadLimits = { -readonly [K in keyof typeof GAME_UPLOAD_LIMITS]: number };

export const gameLimits = (over?: Partial<GameUploadLimits>): GameUploadLimits => ({
  ...GAME_UPLOAD_LIMITS,
  ...over,
});

export const GAME_FILE_GROUPS = [
  'page',
  'script',
  'style',
  'data',
  'picture',
  'sound',
  'font',
  'video',
] as const;
export type GameFileGroup = (typeof GAME_FILE_GROUPS)[number];
export interface GameFileKind {
  group: GameFileGroup;
  mime: string;
  text: boolean;
}

const kind = (group: GameFileGroup, mime: string, text = false): GameFileKind => ({ group, mime, text });

/** What a web game may hold (APP-4 3.2). Anything else is left out. */
export const GAME_FILE_KINDS: Record<string, GameFileKind> = {
  html: kind('page', 'text/html', true),
  htm: kind('page', 'text/html', true),
  js: kind('script', 'text/javascript', true),
  mjs: kind('script', 'text/javascript', true),
  css: kind('style', 'text/css', true),
  json: kind('data', 'application/json', true),
  txt: kind('data', 'text/plain', true),
  md: kind('data', 'text/markdown', true),
  csv: kind('data', 'text/csv', true),
  xml: kind('data', 'application/xml', true),
  png: kind('picture', 'image/png'),
  jpg: kind('picture', 'image/jpeg'),
  jpeg: kind('picture', 'image/jpeg'),
  gif: kind('picture', 'image/gif'),
  webp: kind('picture', 'image/webp'),
  svg: kind('picture', 'image/svg+xml', true),
  ico: kind('picture', 'image/x-icon'),
  bmp: kind('picture', 'image/bmp'),
  avif: kind('picture', 'image/avif'),
  mp3: kind('sound', 'audio/mpeg'),
  m4a: kind('sound', 'audio/mp4'),
  aac: kind('sound', 'audio/aac'),
  ogg: kind('sound', 'audio/ogg'),
  oga: kind('sound', 'audio/ogg'),
  wav: kind('sound', 'audio/wav'),
  opus: kind('sound', 'audio/opus'),
  woff: kind('font', 'font/woff'),
  woff2: kind('font', 'font/woff2'),
  ttf: kind('font', 'font/ttf'),
  otf: kind('font', 'font/otf'),
  mp4: kind('video', 'video/mp4'),
  webm: kind('video', 'video/webm'),
};

/** The game picker's `accept`: every extension plus the MIME types (phones filter by MIME type) and zip. */
export const GAME_UPLOAD_ACCEPT: string = [
  ...Object.keys(GAME_FILE_KINDS).map((e) => `.${e}`),
  '.zip',
  ...new Set(Object.values(GAME_FILE_KINDS).map((k) => k.mime)),
  'application/zip',
  'application/x-zip-compressed',
].join(',');

export const GAME_SERVER_CODE = new Set(['php', 'py', 'rb', 'pl', 'cgi', 'asp', 'aspx', 'jsp']);
export const GAME_ARCHIVES = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);

/** Files a computer adds by itself (macOS, Windows). */
export function isGameSystemFile(segment: string): boolean {
  const s = segment.toLowerCase();
  return (
    segment === '__MACOSX' ||
    s === '.ds_store' ||
    segment.startsWith('._') ||
    s === 'thumbs.db' ||
    s === 'desktop.ini'
  );
}

/** Refusals that keep nothing of the file or zip that was sent (HTTP 422 `game_upload_refused`). */
export const GAME_PART_REFUSALS = [
  'empty_file',
  'file_too_large',
  'upload_too_large',
  'too_many_files',
  'expanded_too_large',
  'zip_unreadable',
  'zip_overlap',
  'zip_size_lie',
  'git_folder',
] as const;
export type GamePartRefusal = (typeof GAME_PART_REFUSALS)[number];

/** Refusals of one file; the rest of the upload goes on and the file is listed under Left out. */
export const GAME_FILE_REFUSALS = [
  'path_outside',
  'path_absolute',
  'path_bad_characters',
  'path_too_deep',
  'path_too_long',
  'name_too_long',
  'link',
  'duplicate',
  'entry_too_large',
  'entry_ratio',
  'nested_archive',
  'encrypted',
  'unsupported_packing',
  'hidden',
  'system',
  'program',
  'server_code',
  'executable_content',
  'content_mismatch',
  'binary_text',
  'not_utf8',
  'wasm',
  'package_scripts',
  'type_not_allowed',
  'empty_entry',
] as const;
export type GameFileRefusal = (typeof GAME_FILE_REFUSALS)[number];
export type GameRefusal = GamePartRefusal | GameFileRefusal;

const MAX_SHOWN_PATH = 120;
const shown = (p?: string): string => {
  const s = p ?? '';
  return s.length > MAX_SHOWN_PATH ? `${s.slice(0, MAX_SHOWN_PATH - 1)}…` : s;
};

type SentenceArgs = { path?: string; ext?: string };
const fileSentence =
  (rest: string) =>
  (p: SentenceArgs): string =>
    `"${shown(p.path)}" ${rest}`;

/** One plain sentence per refusal, for a person who does not write code. The web shows the server's sentence. */
export const GAME_REFUSALS: Record<
  GameRefusal,
  { scope: 'part' | 'file'; sentence: (p: SentenceArgs) => string }
> = {
  empty_file: { scope: 'part', sentence: () => 'This file is empty.' },
  file_too_large: {
    scope: 'part',
    sentence: () =>
      'This file is larger than 20 MB. Please send the game as separate files, or make it smaller.',
  },
  upload_too_large: {
    scope: 'part',
    sentence: () => 'Together your files are larger than 100 MB, the most one game can have.',
  },
  too_many_files: {
    scope: 'part',
    sentence: () => 'Your game has more than 2,000 files, more than an app on a phone can use.',
  },
  expanded_too_large: {
    scope: 'part',
    sentence: () => 'Unpacked, your files come to more than 200 MB, which is too big for an app on a phone.',
  },
  zip_unreadable: {
    scope: 'part',
    sentence: () => 'This zip could not be opened; it may be damaged. Please make the zip again.',
  },
  zip_overlap: {
    scope: 'part',
    sentence: () =>
      'This zip is built the way harmful zips hide a huge amount of data in a small file, so it was not opened.',
  },
  zip_size_lie: {
    scope: 'part',
    sentence: () =>
      'A file in this zip is bigger than the zip says, which is a sign of a damaged or harmful zip, so it was not opened.',
  },
  git_folder: {
    scope: 'part',
    sentence: () =>
      'Your files contain a hidden .git folder, which can hold settings that run programs, so nothing was kept. Please send the game without it.',
  },
  path_outside: {
    scope: 'file',
    sentence: fileSentence('tries to point outside your game folder, so it was left out.'),
  },
  path_absolute: {
    scope: 'file',
    sentence: fileSentence(
      'points to a fixed place on a computer instead of your game folder, so it was left out.',
    ),
  },
  path_bad_characters: {
    scope: 'file',
    sentence: fileSentence('has characters that a file name cannot have, so it was left out.'),
  },
  path_too_deep: {
    scope: 'file',
    sentence: fileSentence('is inside more than 16 folders, so it was left out.'),
  },
  path_too_long: {
    scope: 'file',
    sentence: fileSentence('has a path longer than 240 characters, so it was left out.'),
  },
  name_too_long: {
    scope: 'file',
    sentence: fileSentence('has a name longer than 200 characters, so it was left out.'),
  },
  link: {
    scope: 'file',
    sentence: fileSentence('is a shortcut to somewhere else, not a real file, so it was left out.'),
  },
  duplicate: {
    scope: 'file',
    sentence: fileSentence(
      'is in your files twice (capital and small letters count as the same), so only the first was kept.',
    ),
  },
  entry_too_large: {
    scope: 'file',
    sentence: fileSentence('is larger than 20 MB when unpacked, so it was left out.'),
  },
  entry_ratio: {
    scope: 'file',
    sentence: fileSentence(
      'grows more than 100 times bigger when unpacked, which is how harmful zips fill up a computer, so it was left out.',
    ),
  },
  nested_archive: {
    scope: 'file',
    sentence: fileSentence(
      'is a packed file inside your files; packed files inside packed files are not opened.',
    ),
  },
  encrypted: { scope: 'file', sentence: fileSentence('is locked with a password, so it could not be read.') },
  unsupported_packing: {
    scope: 'file',
    sentence: fileSentence(
      "is packed in a way we cannot read. Please make the zip again with your computer's normal Compress.",
    ),
  },
  hidden: {
    scope: 'file',
    sentence: fileSentence('is a hidden settings file that a game does not need, so it was left out.'),
  },
  system: {
    scope: 'file',
    sentence: fileSentence('is a file your computer adds by itself; your game does not need it.'),
  },
  program: { scope: 'file', sentence: fileSentence('is a program, and programs cannot be uploaded.') },
  server_code: {
    scope: 'file',
    sentence: fileSentence('is code for a web server; an app on a phone cannot run it, so it was left out.'),
  },
  executable_content: {
    scope: 'file',
    sentence: fileSentence('is really a program inside, whatever its name says, so it was left out.'),
  },
  content_mismatch: {
    scope: 'file',
    sentence: (p) =>
      `"${shown(p.path)}" is not really a .${p.ext ?? ''} file: what is inside does not match its name, so it was left out.`,
  },
  binary_text: {
    scope: 'file',
    sentence: fileSentence('should be text but holds other data, so it was left out.'),
  },
  not_utf8: {
    scope: 'file',
    sentence: fileSentence(
      'is not saved as standard text (UTF-8). Open it, save it again as UTF-8 and add it again.',
    ),
  },
  wasm: {
    scope: 'file',
    sentence: fileSentence(
      'is a WebAssembly file, as game engines like Godot or Unity make; these are not supported yet.',
    ),
  },
  package_scripts: {
    scope: 'file',
    sentence: fileSentence('lists commands to run on a computer, which an upload may not have.'),
  },
  type_not_allowed: {
    scope: 'file',
    sentence: (p) =>
      p.ext
        ? `"${shown(p.path)}": .${p.ext} files are not used by web games here, so it was left out.`
        : `"${shown(p.path)}" has no file type, so it was left out.`,
  },
  empty_entry: { scope: 'file', sentence: fileSentence('is empty, so it was left out.') },
};

export const gameRefusalSentence = (code: GameRefusal, p: SentenceArgs = {}): string =>
  GAME_REFUSALS[code].sentence(p);

export const gameExtension = (path: string): string => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

export type GamePathCheck =
  | { ok: true; path: string; segments: string[]; folder: boolean }
  | { ok: false; code: GameFileRefusal };

/**
 * A name or relative path from an upload, checked as a string only (never a file system path): refuses absolute paths,
 * `.`/`..`, bad characters and the depth and length limits. A trailing `/` is a folder entry.
 */
export function checkGamePath(raw: string, limits: GameUploadLimits = GAME_UPLOAD_LIMITS): GamePathCheck {
  if (/^[/~]/.test(raw) || raw.startsWith('\\\\') || /^[A-Za-z]:/.test(raw))
    return { ok: false, code: 'path_absolute' };
  if (hasUnpairedSurrogate(raw)) return { ok: false, code: 'path_bad_characters' };
  for (const ch of raw) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '\\' || c < 0x20 || c === 0x7f) return { ok: false, code: 'path_bad_characters' };
  }
  let name = raw.normalize('NFC');
  const folder = name.endsWith('/');
  if (folder) name = name.slice(0, -1);
  const segments = name.split('/');
  for (const s of segments) if (s === '.' || s === '..') return { ok: false, code: 'path_outside' };
  if (segments.some((s) => s === '')) return { ok: false, code: 'path_bad_characters' };
  if (segments.some((s) => [...s].length > limits.maxNameChars)) return { ok: false, code: 'name_too_long' };
  const path = segments.join('/');
  if (utf8Length(path) > limits.maxPathBytes) return { ok: false, code: 'path_too_long' };
  if (segments.length - 1 > limits.maxDepth) return { ok: false, code: 'path_too_deep' };
  return { ok: true, path, segments, folder };
}

export type GamePathClass =
  | { ok: true; path: string; ext: string; kind: GameFileKind; folder: false }
  | { ok: true; path: string; folder: true }
  | { ok: false; code: GameRefusal; path: string; ext: string };

/**
 * A refused name made safe to show and to store: control characters (NUL included) and unpaired surrogates become
 * U+FFFD, as neither text nor JSON in the database can hold them.
 */
export function safeGameName(raw: string): string {
  let out = '';
  for (const ch of raw) {
    // a string iterator yields a pair as one character and an unpaired surrogate on its own
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || c === 0x7f || (c >= 0xd800 && c <= 0xdfff) ? '�' : ch;
  }
  return out;
}

const hasUnpairedSurrogate = (s: string): boolean => {
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0xd800 && c <= 0xdfff) return true;
  }
  return false;
};

/** Name checks, then the `.git`, system and hidden rules, then the type by extension (3.4). No bytes needed. */
export function classifyGamePath(raw: string, limits: GameUploadLimits = GAME_UPLOAD_LIMITS): GamePathClass {
  const p = checkGamePath(raw, limits);
  if (!p.ok) {
    const shown = safeGameName(raw);
    return { ok: false, code: p.code, path: shown, ext: gameExtension(shown) };
  }
  const ext = gameExtension(p.path);
  if (p.segments.some((s) => s.toLowerCase() === '.git'))
    return { ok: false, code: 'git_folder', path: p.path, ext };
  if (p.segments.some(isGameSystemFile)) return { ok: false, code: 'system', path: p.path, ext };
  if (p.segments.some((s) => s.startsWith('.'))) return { ok: false, code: 'hidden', path: p.path, ext };
  if (p.folder) return { ok: true, path: p.path, folder: true };
  const byExt = typeRefusal(ext);
  if (byExt) return { ok: false, code: byExt, path: p.path, ext };
  return { ok: true, path: p.path, ext, kind: GAME_FILE_KINDS[ext] as GameFileKind, folder: false };
}

function typeRefusal(ext: string): GameFileRefusal | null {
  if (GAME_FILE_KINDS[ext]) return null;
  if (EXECUTABLE_EXTENSIONS.has(ext)) return 'program';
  if (GAME_SERVER_CODE.has(ext)) return 'server_code';
  if (GAME_ARCHIVES.has(ext)) return 'nested_archive';
  if (ext === 'wasm') return 'wasm';
  return 'type_not_allowed';
}

const at = (b: Uint8Array, sig: number[], from = 0): boolean => sig.every((v, i) => b[from + i] === v);
const ascii = (b: Uint8Array, from: number, s: string): boolean =>
  at(
    b,
    [...s].map((c) => c.charCodeAt(0)),
    from,
  );

/** Does the content look like its extension says? Magic numbers for every binary game type. */
export function gameMagicMatches(ext: string, b: Uint8Array): boolean {
  switch (ext) {
    case 'png':
      return at(b, [0x89, 0x50, 0x4e, 0x47]);
    case 'jpg':
    case 'jpeg':
      return at(b, [0xff, 0xd8, 0xff]);
    case 'gif':
      return ascii(b, 0, 'GIF8');
    case 'webp':
      return ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP');
    case 'bmp':
      return ascii(b, 0, 'BM');
    case 'ico':
      return at(b, [0, 0, 1, 0]);
    case 'avif':
      return ascii(b, 4, 'ftyp') && (ascii(b, 8, 'avif') || ascii(b, 8, 'avis'));
    case 'mp3':
      return ascii(b, 0, 'ID3') || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0);
    case 'm4a':
    case 'aac':
      return ascii(b, 4, 'ftyp') || (b[0] === 0xff && ((b[1] ?? 0) & 0xf0) === 0xf0);
    case 'ogg':
    case 'oga':
    case 'opus':
      return ascii(b, 0, 'OggS');
    case 'wav':
      return ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE');
    case 'woff':
      return ascii(b, 0, 'wOFF');
    case 'woff2':
      return ascii(b, 0, 'wOF2');
    case 'ttf':
      return at(b, [0, 1, 0, 0]) || ascii(b, 0, 'true');
    case 'otf':
      return ascii(b, 0, 'OTTO');
    case 'mp4':
      return ascii(b, 4, 'ftyp');
    case 'webm':
      return at(b, [0x1a, 0x45, 0xdf, 0xa3]);
    default:
      return true;
  }
}

export type GameFileCheck =
  | { ok: true; ext: string; kind: GameFileKind; text: string | null }
  | { ok: false; code: GameFileRefusal; ext: string };

/**
 * The content check of one file (3.2): an executable header, the magic number of binary types, text rules (no NUL,
 * pages in UTF-8, an SVG holds `<svg`), and no `package.json` with `scripts`. `bytes` may be the first 4 KB of a binary
 * type; text types need the whole file. Returns the decoded text of text types.
 */
export function checkGameFile(path: string, bytes: Uint8Array): GameFileCheck {
  const ext = gameExtension(path);
  const byExt = typeRefusal(ext);
  if (byExt) return { ok: false, code: byExt === 'nested_archive' ? 'nested_archive' : byExt, ext };
  const k = GAME_FILE_KINDS[ext] as GameFileKind;
  if (bytes.byteLength === 0) return { ok: false, code: 'empty_entry', ext };
  if (executableMagic(bytes)) return { ok: false, code: 'executable_content', ext };
  if (!k.text)
    return gameMagicMatches(ext, bytes)
      ? { ok: true, ext, kind: k, text: null }
      : { ok: false, code: 'content_mismatch', ext };
  if (bytes.subarray(0, 8192).includes(0)) return { ok: false, code: 'binary_text', ext };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    if (k.group === 'page') return { ok: false, code: 'not_utf8', ext };
    text = new TextDecoder('utf-8').decode(bytes);
  }
  if (ext === 'svg' && !text.slice(0, 4096).toLowerCase().includes('<svg'))
    return { ok: false, code: 'content_mismatch', ext };
  if (path.split('/').pop()?.toLowerCase() === 'package.json') {
    try {
      const j: unknown = JSON.parse(text);
      if (j && typeof j === 'object' && 'scripts' in j) return { ok: false, code: 'package_scripts', ext };
    } catch {
      // not JSON: an ordinary data file
    }
  }
  return { ok: true, ext, kind: k, text };
}

export const GameExternalKindSchema = z.enum(['script', 'style', 'font', 'image', 'media', 'fetch', 'link']);
export type GameExternalKind = z.infer<typeof GameExternalKindSchema>;
export const GameExternalSchema = z.object({
  url: z.string(),
  host: z.string(),
  kind: GameExternalKindSchema,
  library: z.string().nullable(),
});
export type GameExternal = z.infer<typeof GameExternalSchema>;

export const GameScannedFileSchema = z.object({
  path: z.string(),
  group: z.enum(GAME_FILE_GROUPS),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
  page: z.object({ title: z.string().nullable(), viewport: z.boolean(), canvas: z.boolean() }).optional(),
  /**
   * References to the game's own files, relative to this file's folder and written out once (`storedRef`): resolved
   * only in the summary, so a file deep in folders keeps short strings.
   */
  refs: z.array(z.string()),
  /** Script string literals that look like a relative asset: found next to the script or at the game's root. */
  looseRefs: z.array(z.string()).optional(),
  external: z.array(GameExternalSchema),
  saves: z.boolean(),
});
export type GameScannedFile = z.infer<typeof GameScannedFileSchema>;

export const GameLeftOutFactSchema = z.object({ path: z.string(), reason: z.enum(GAME_FILE_REFUSALS) });

/** Facts about one part (a loose file or a zip): never bytes, never whole text. Stored with the part. */
export const GamePartScanSchema = z.object({
  kind: z.enum(['file', 'zip']),
  files: z.array(GameScannedFileSchema),
  leftOut: z.array(GameLeftOutFactSchema),
  bytes: z.number().int().nonnegative(),
  expandedBytes: z.number().int().nonnegative(),
  /** Some references or internet addresses were not kept: the upload's budget for them was used up. */
  refsCut: z.boolean().optional(),
});
export type GamePartScan = z.infer<typeof GamePartScanSchema>;

export const GAME_NOTICE_CODES = [
  'missing',
  'external_library',
  'external_file',
  'external_link',
  'no_page',
  'no_start_page',
  'more',
  'not_all_checked',
] as const;
export type GameNoticeCode = (typeof GAME_NOTICE_CODES)[number];

export const GameUploadSummarySchema = z.object({
  root: z.string().nullable(),
  games: z.array(
    z.object({
      page: z.string(),
      title: z.string().nullable(),
      viewport: z.boolean(),
      canvas: z.boolean(),
      engines: z.array(z.string()),
    }),
  ),
  files: z.array(
    z.object({ path: z.string(), group: z.enum(GAME_FILE_GROUPS), size: z.number(), sha256: z.string() }),
  ),
  totals: z.object({
    files: z.number(),
    bytes: z.number(),
    expandedBytes: z.number(),
    byGroup: z.record(z.string(), z.number()),
  }),
  missing: z.array(z.object({ path: z.string(), from: z.string() })),
  external: z.array(GameExternalSchema.extend({ from: z.string() })),
  saves: z.boolean(),
  leftOut: z.array(
    z.object({
      path: z.string(),
      reason: z.enum(GAME_FILE_REFUSALS),
      sentence: z.string(),
      system: z.boolean(),
    }),
  ),
  /** Needs a look. */
  notices: z.array(z.object({ code: z.enum(GAME_NOTICE_CODES), sentence: z.string() })),
});
export type GameUploadSummary = z.infer<typeof GameUploadSummarySchema>;

export const GameUploadDtoSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  /** Removed after this unless a project uses it. */
  keptUntil: z.iso.datetime(),
  parts: z.array(z.object({ n: z.number().int(), path: z.string(), size: z.number().int() })),
  summary: GameUploadSummarySchema,
});
export type GameUploadDto = z.infer<typeof GameUploadDtoSchema>;

const KIND_WORDS: Record<GameExternalKind, string> = {
  script: 'a script',
  style: 'a style sheet',
  font: 'a font',
  image: 'a picture',
  media: 'a sound or video',
  fetch: 'data',
  link: 'a link',
};

const LIBRARY_NAMES: Record<string, string> = {
  phaser: 'Phaser',
  pixi: 'PixiJS',
  p5: 'p5.js',
  three: 'three.js',
  howler: 'howler.js',
  jquery: 'jQuery',
  gsap: 'GSAP',
  tone: 'Tone.js',
  react: 'React',
  vue: 'Vue',
};
export const gameLibraryName = (library: string): string => LIBRARY_NAMES[library] ?? library;

const MAX_URL = MAX_KEPT_URL;
const MAX_TITLE = 80;
/** Missing files and internet addresses named in the summary; the rest are counted in one sentence. */
export const MAX_SUMMARY_ITEMS = 50;

type Kept = GameScannedFile;

const reachKey = (ups: number, rest: string): string => `${ups}/${rest}`;

/**
 * Every `reachKey(ups, rest)` for which `resolveRef(pageDir, ref)` is a kept path for some start page, where `ref`
 * splits into `ups` and `rest` (`splitRef`). Work is files x depth x depth, whatever the number of start pages.
 */
function reachableFrom(gamePages: readonly Kept[], paths: ReadonlySet<string>): Set<string> {
  // each start page's folder and every folder above it, with how many levels above the page's folder it is
  const upsAt = new Map<string, Set<number>>();
  for (const page of gamePages) {
    const dir = page.path.split('/').slice(0, -1);
    for (let ups = 0; ups <= dir.length; ups++) {
      const key = dir.slice(0, dir.length - ups).join('/');
      const set = upsAt.get(key) ?? new Set<number>();
      set.add(ups);
      upsAt.set(key, set);
    }
  }
  const reach = new Set<string>();
  for (const path of paths) {
    const segs = path.split('/');
    for (let k = 0; k < segs.length; k++) {
      const ups = upsAt.get(segs.slice(0, k).join('/'));
      if (!ups) continue;
      const below = segs.slice(k).join('/');
      for (const u of ups) reach.add(reachKey(u, below));
    }
  }
  return reach;
}

/**
 * Combines the scans of every part of one upload into the summary (APP-4 3.6): Found (files, games), Needs a look
 * (`notices`: missing files, things loaded from the internet, no start page) and Left out. Pure; refuses the whole
 * upload only for the upload-wide limits.
 */
export function summarizeGameScans(
  scans: GamePartScan[],
  over?: Partial<GameUploadLimits>,
): { ok: true; summary: GameUploadSummary } | { ok: false; reason: GamePartRefusal } {
  const limits = gameLimits(over);
  const bytes = scans.reduce((n, s) => n + s.bytes, 0);
  const expandedBytes = scans.reduce((n, s) => n + s.expandedBytes, 0);
  if (bytes > limits.maxUploadBytes) return { ok: false, reason: 'upload_too_large' };
  if (expandedBytes > limits.maxExpandedBytes) return { ok: false, reason: 'expanded_too_large' };

  const kept: Kept[] = [];
  const leftOutFacts: { path: string; reason: GameFileRefusal }[] = [];
  const fileKeys = new Set<string>();
  const folderKeys = new Set<string>();
  for (const scan of scans) {
    leftOutFacts.push(...scan.leftOut);
    for (const f of scan.files) {
      const key = f.path.normalize('NFC').toLowerCase();
      const parts = key.split('/');
      const prefixes = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
      if (fileKeys.has(key) || folderKeys.has(key) || prefixes.some((p) => fileKeys.has(p))) {
        leftOutFacts.push({ path: f.path, reason: 'duplicate' });
        continue;
      }
      fileKeys.add(key);
      for (const p of prefixes) folderKeys.add(p);
      kept.push(f);
    }
  }
  if (kept.length + leftOutFacts.length > limits.maxFiles) return { ok: false, reason: 'too_many_files' };

  const paths = new Set(kept.map((f) => f.path));
  const first = kept[0]?.path.split('/');
  const root =
    first && first.length > 1 && kept.every((f) => f.path.startsWith(`${first[0]}/`))
      ? (first[0] as string)
      : null;
  const rel = (p: string): string => (root ? p.slice(root.length + 1) : p);
  const rootPath = root ?? '';

  const pages = kept.filter((f) => f.group === 'page');
  let gamePages: Kept[] = [];
  const atRoot = pages.find((f) => /^index\.html?$/i.test(rel(f.path)));
  if (atRoot) gamePages = [atRoot];
  else if (pages.length === 1) gamePages = pages;
  else
    gamePages = pages.filter((f) => {
      const r = rel(f.path).split('/');
      return r.length === 2 && /^index\.html?$/i.test(r[1] as string);
    });

  const engines = new Set<string>();
  for (const f of kept) {
    const e = engineOf(f.path);
    if (e) engines.add(e);
    for (const x of f.external) {
      const ex = engineOf(x.url);
      if (ex) engines.add(ex);
    }
  }
  const games = gamePages.map((f) => ({
    page: f.path,
    title: f.page?.title ? f.page.title.slice(0, MAX_TITLE) : null,
    viewport: f.page?.viewport ?? false,
    canvas: f.page?.canvas ?? false,
    engines: [...engines].map(gameLibraryName),
  }));

  const missing: { path: string; from: string }[] = [];
  const seenMissing = new Set<string>();
  const addMissing = (path: string, from: string) => {
    if (seenMissing.has(path)) return;
    seenMissing.add(path);
    if (missing.length < MAX_SUMMARY_ITEMS) missing.push({ path, from });
  };
  // A loose script reference counts as found next to the script, at the game's root or next to any start page. There
  // may be many start pages, so the start-page folders are not tried one by one: `fromPages` holds, worked out once,
  // every "levels up + name below" that reaches a kept file from some start page (see `splitRef`).
  const fromPages =
    gamePages.length > 0 && kept.some((f) => f.looseRefs?.length) ? reachableFrom(gamePages, paths) : null;
  // Each reference and internet address checked uses one of these; the summary is worked out again for every file
  // added to the upload, so the work of one request stays small whatever the files hold.
  let checksLeft = limits.maxCheckedRefs;
  const check = (): boolean => checksLeft-- > 0;
  for (const f of kept) {
    const dir = f.path.split('/').slice(0, -1);
    const dirPath = dir.join('/');
    for (const r of f.refs) {
      if (!check()) break;
      const here = joinRef(dirPath, dir.length, splitRef(r));
      if (here === null || !paths.has(here)) addMissing(here ?? r, f.path);
    }
    if (f.looseRefs?.length) {
      for (const raw of f.looseRefs) {
        if (!check()) break;
        const ref = splitRef(raw);
        const here = joinRef(dirPath, dir.length, ref);
        if (here !== null && paths.has(here)) continue;
        const atRoot = joinRef(rootPath, root ? 1 : 0, ref);
        if (atRoot !== null && paths.has(atRoot)) continue;
        if (!ref.absolute && ref.rest.length && fromPages?.has(reachKey(ref.ups, ref.rest.join('/'))))
          continue;
        addMissing(here ?? raw, f.path);
      }
    }
  }

  const external: GameUploadSummary['external'] = [];
  const seenUrl = new Set<string>();
  let urlsLeft = limits.maxCheckedRefs;
  for (const f of kept)
    for (const x of f.external) {
      if (urlsLeft-- <= 0) break;
      const url = x.url.slice(0, MAX_URL);
      if (seenUrl.has(url)) continue;
      seenUrl.add(url);
      if (external.length < MAX_SUMMARY_ITEMS) external.push({ ...x, url, from: f.path });
    }

  const byGroup: Record<string, number> = {};
  for (const f of kept) byGroup[f.group] = (byGroup[f.group] ?? 0) + 1;

  const notices: GameUploadSummary['notices'] = [];
  if (pages.length === 0)
    notices.push({ code: 'no_page', sentence: 'We did not find a web page (an .html file) in your files.' });
  else if (games.length === 0)
    notices.push({
      code: 'no_start_page',
      sentence:
        'We found several web pages but none called index.html, so we do not know which one starts the game.',
    });
  for (const m of missing)
    notices.push({
      code: 'missing',
      sentence: `"${shown(m.path)}" is used by ${shown(m.from)} but was not in your files.`,
    });
  for (const x of external) {
    if (x.kind === 'link')
      notices.push({
        code: 'external_link',
        sentence: `Has a link to a website (${x.host}); children's apps may not link out without a grown-up check.`,
      });
    else if ((x.kind === 'script' || x.kind === 'style') && x.library)
      notices.push({
        code: 'external_library',
        sentence: `Loads ${gameLibraryName(x.library)} from the internet; we will put it inside the app so it works offline.`,
      });
    else
      notices.push({
        code: 'external_file',
        sentence: `Loads ${KIND_WORDS[x.kind]} from ${x.host} on the internet; an app for children should not.`,
      });
  }
  const moreMissing = seenMissing.size - missing.length;
  if (moreMissing > 0)
    notices.push({
      code: 'more',
      sentence: `${moreMissing} more ${moreMissing === 1 ? 'file is' : 'files are'} used by the game but ${moreMissing === 1 ? 'was' : 'were'} not in your files.`,
    });
  const moreExternal = seenUrl.size - external.length;
  if (moreExternal > 0)
    notices.push({
      code: 'more',
      sentence: `The game loads ${moreExternal} more ${moreExternal === 1 ? 'thing' : 'things'} from the internet.`,
    });
  if (checksLeft < 0 || urlsLeft < 0 || scans.some((s) => s.refsCut))
    notices.push({
      code: 'not_all_checked',
      sentence: `Your files name more than ${limits.maxCheckedRefs} other files or web addresses, so we only checked the first ${limits.maxCheckedRefs}.`,
    });
  // two links to the same website read the same: say it once
  const sentences = new Set<string>();
  const shownNotices = notices.filter((n) => !sentences.has(n.sentence) && sentences.add(n.sentence));

  return {
    ok: true,
    summary: {
      root,
      games,
      files: kept.map((f) => ({ path: f.path, group: f.group, size: f.size, sha256: f.sha256 })),
      totals: { files: kept.length, bytes, expandedBytes, byGroup },
      missing,
      external,
      saves: kept.some((f) => f.saves),
      leftOut: leftOutFacts.map((l) => ({
        path: l.path,
        reason: l.reason,
        sentence: gameRefusalSentence(l.reason, { path: l.path, ext: gameExtension(l.path) }),
        system: l.reason === 'system',
      })),
      notices: shownNotices,
    },
  };
}

/** The facts of one accepted file for its scan (references for pages, styles and scripts). */
export function gameFileFacts(
  path: string,
  kindOf: GameFileKind,
  text: string | null,
  size: number,
  sha256: string,
): GameScannedFile {
  const base: GameScannedFile = {
    path,
    group: kindOf.group,
    size,
    sha256,
    refs: [],
    external: [],
    saves: false,
  };
  if (text === null) return base;
  if (kindOf.group === 'page') {
    const r = scanHtml(text);
    return { ...base, page: r.page, refs: r.refs, external: r.external, saves: r.saves };
  }
  if (kindOf.group === 'style') {
    const r = scanCss(text);
    return { ...base, refs: r.refs, external: r.external };
  }
  if (kindOf.group === 'script') {
    const r = scanJs(text);
    return { ...base, refs: r.refs, looseRefs: r.looseRefs, external: r.external, saves: r.saves };
  }
  return base;
}

/** What is left of one upload's budget of references to its own files and of internet addresses kept in its scans. */
export type GameRefBudget = { refs: number; urls: number };

/** The budget left after the scans already kept (none for a new upload or a single part). */
export function gameRefBudget(
  scans: readonly GamePartScan[] = [],
  over?: Partial<GameUploadLimits>,
): GameRefBudget {
  const limits = gameLimits(over);
  let refs = limits.maxCheckedRefs;
  let urls = limits.maxCheckedRefs;
  for (const s of scans)
    for (const f of s.files) {
      refs -= f.refs.length + (f.looseRefs?.length ?? 0);
      urls -= f.external.length;
    }
  return { refs: Math.max(0, refs), urls: Math.max(0, urls) };
}

/**
 * Keeps in the file only the references and internet addresses that fit in what is left of the budget, and takes them
 * from it. True when some were not kept (the part then says so with `refsCut`, and the summary with `not_all_checked`).
 */
export function keepGameRefsWithin(file: GameScannedFile, budget: GameRefBudget): boolean {
  let cut = false;
  const take = <T>(list: T[], key: keyof GameRefBudget): T[] => {
    if (list.length <= budget[key]) {
      budget[key] -= list.length;
      return list;
    }
    cut = true;
    const keptPart = list.slice(0, budget[key]);
    budget[key] = 0;
    return keptPart;
  };
  file.refs = take(file.refs, 'refs');
  if (file.looseRefs) file.looseRefs = take(file.looseRefs, 'refs');
  file.external = take(file.external, 'urls');
  return cut;
}

/** The part with every file kept within the budget (which it uses up); marks the part when something was not kept. */
export function keepGameScanWithin(scan: GamePartScan, budget: GameRefBudget): GamePartScan {
  let cut = scan.refsCut ?? false;
  const files = scan.files.map((f) => {
    const copy = { ...f };
    if (keepGameRefsWithin(copy, budget)) cut = true;
    return copy;
  });
  return cut ? { ...scan, files, refsCut: true } : { ...scan, files };
}
