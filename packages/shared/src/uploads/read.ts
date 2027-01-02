import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  checkGameFile,
  classifyGamePath,
  type GameFileRefusal,
  type GamePartRefusal,
  type GamePartScan,
  type GameScannedFile,
  type GameUploadLimits,
  type GameUploadSummary,
  gameExtension,
  gameFileFacts,
  gameLimits,
  gameRefBudget,
  keepGameRefsWithin,
  summarizeGameScans,
} from './index.ts';

/**
 * The one reader of web-game uploads (APP-4 3.4, APP-16): a single HTML file, the files of a folder or a zip, all read
 * in memory. Node only (zlib, crypto); not part of the browser-safe index. Nothing is ever written anywhere: names from
 * the upload are strings that are checked and stored, never used as a path.
 *
 * A zip is read in two passes over the bytes in memory. Pass 1 reads only the central directory: the entry count,
 * every name, type, link, password, packing, duplicate and overlap is checked before any data is unpacked. Pass 2
 * unpacks the entries still accepted, one at a time, with the output capped at the smallest limit that applies.
 */

export type GamePart = { path: string; bytes: Uint8Array };
export type ReadOptions = { limits?: Partial<GameUploadLimits> };
/** Called with every accepted file and its bytes, in scan order (only `readGamePartFiles` listens). */
type OnFile = (path: string, bytes: Uint8Array) => void;
export type GamePartResult = { ok: true; scan: GamePartScan } | { ok: false; reason: GamePartRefusal };

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const isZip = (b: Uint8Array): boolean => b[0] === 0x50 && b[1] === 0x4b;

/** One part (a loose file or a zip), in memory. Never throws for bad input. */
export async function scanGamePart(part: GamePart, opts: ReadOptions = {}): Promise<GamePartResult> {
  return scanPart(part, opts);
}

/**
 * The accepted files of one part with their bytes: the same passes and checks as `scanGamePart`, so it gives exactly
 * the files that part's scan lists. Used where the files are put in place after they were accepted.
 */
export async function readGamePartFiles(
  part: GamePart,
  opts: ReadOptions = {},
): Promise<
  { ok: true; files: { path: string; bytes: Uint8Array }[] } | { ok: false; reason: GamePartRefusal }
> {
  const files: { path: string; bytes: Uint8Array }[] = [];
  const r = await scanPart(part, opts, (path, bytes) => files.push({ path, bytes }));
  return r.ok ? { ok: true, files } : r;
}

async function scanPart(part: GamePart, opts: ReadOptions, onFile?: OnFile): Promise<GamePartResult> {
  const limits = gameLimits(opts.limits);
  const bytes = part.bytes;
  if (bytes.byteLength === 0) return { ok: false, reason: 'empty_file' };
  if (bytes.byteLength > limits.maxFileBytes) return { ok: false, reason: 'file_too_large' };
  const name = classifyGamePath(part.path, limits);
  const topLevel = !part.path.includes('/');
  if (!name.ok && name.code === 'git_folder') return { ok: false, reason: 'git_folder' };
  if (gameExtension(part.path) === 'zip' && topLevel && (name.ok || name.code === 'nested_archive')) {
    if (!isZip(bytes)) return { ok: false, reason: 'zip_unreadable' };
    try {
      return readZip(bytes, limits, onFile);
    } catch {
      return { ok: false, reason: 'zip_unreadable' };
    }
  }
  const scan: GamePartScan = {
    kind: 'file',
    files: [],
    leftOut: [],
    bytes: bytes.byteLength,
    expandedBytes: 0,
  };
  if (!name.ok) {
    scan.leftOut.push({ path: name.path, reason: name.code as GameFileRefusal });
    return { ok: true, scan };
  }
  if (name.folder) return { ok: true, scan };
  const checked = checkGameFile(name.path, bytes);
  if (!checked.ok) {
    scan.leftOut.push({ path: name.path, reason: checked.code });
    return { ok: true, scan };
  }
  const facts = gameFileFacts(name.path, checked.kind, checked.text, bytes.byteLength, sha256(bytes));
  if (keepGameRefsWithin(facts, gameRefBudget([], limits))) scan.refsCut = true;
  scan.files.push(facts);
  onFile?.(name.path, bytes);
  scan.expandedBytes = bytes.byteLength;
  return { ok: true, scan };
}

/** The one entry point for a single HTML file, a folder (several parts) or a zip: scans every part, then summarizes. */
export async function readGameUpload(
  parts: GamePart[],
  opts: ReadOptions = {},
): Promise<{ summary: GameUploadSummary | null; refused: { path: string; reason: GamePartRefusal }[] }> {
  const scans: GamePartScan[] = [];
  const refused: { path: string; reason: GamePartRefusal }[] = [];
  for (const p of parts) {
    const r = await scanGamePart(p, opts);
    if (r.ok) scans.push(r.scan);
    else refused.push({ path: p.path, reason: r.reason });
  }
  const s = summarizeGameScans(scans, opts.limits);
  if (!s.ok) return { summary: null, refused: [...refused, { path: '', reason: s.reason }] };
  return { summary: s.summary, refused };
}

class PartRefused extends Error {
  constructor(readonly reason: GamePartRefusal) {
    super(reason);
  }
}

const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** A zip entry name: UTF-8 when the flag says so, else the Info-ZIP Unicode path field, else CP437. Not validated here. */
function decodeName(flags: number, raw: Uint8Array, extra: DataView, extraBytes: Uint8Array): string | null {
  if (flags & 0x800) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return null;
    }
  }
  let i = 0;
  while (i + 4 <= extraBytes.byteLength) {
    const id = extra.getUint16(i, true);
    const len = extra.getUint16(i + 2, true);
    if (id === 0x7075 && len >= 5 && i + 4 + len <= extraBytes.byteLength && extraBytes[i + 4] === 1) {
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(extraBytes.subarray(i + 9, i + 4 + len));
      } catch {
        return null;
      }
    }
    i += 4 + len;
  }
  let s = '';
  for (const b of raw) s += b < 0x80 ? String.fromCharCode(b) : (CP437[b - 0x80] ?? '?');
  return s;
}

type Entry = {
  name: string | null;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
  nameLength: number;
  mode: number;
};

function centralDirectory(b: Uint8Array, limits: GameUploadLimits): { entries: Entry[]; cdOffset: number } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.byteLength - 22; i >= Math.max(0, b.byteLength - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new PartRefused('zip_unreadable');
  const count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  // Zip64 and split archives are not read (no game needs them at these sizes).
  if (count === 0xffff || cdOffset === 0xffffffff || v.getUint16(eocd + 4, true) !== 0)
    throw new PartRefused('zip_unreadable');
  if (count > limits.maxFiles) throw new PartRefused('too_many_files');
  if (cdOffset + cdSize > eocd) throw new PartRefused('zip_unreadable');
  const entries: Entry[] = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || v.getUint32(p, true) !== 0x02014b50) throw new PartRefused('zip_unreadable');
    const flags = v.getUint16(p + 8, true);
    const nameLength = v.getUint16(p + 28, true);
    const extraLength = v.getUint16(p + 30, true);
    const commentLength = v.getUint16(p + 32, true);
    const end = p + 46 + nameLength + extraLength + commentLength;
    if (end > eocd) throw new PartRefused('zip_unreadable');
    const raw = b.subarray(p + 46, p + 46 + nameLength);
    const extraBytes = b.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength);
    entries.push({
      name: decodeName(
        flags,
        raw,
        new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength),
        extraBytes,
      ),
      flags,
      method: v.getUint16(p + 10, true),
      compressedSize: v.getUint32(p + 20, true),
      size: v.getUint32(p + 24, true),
      nameLength,
      mode: (v.getUint32(p + 38, true) >>> 16) & 0o170000,
      offset: v.getUint32(p + 42, true),
    });
    p = end;
  }
  return { entries, cdOffset };
}

/** Two entries whose data share bytes (the overlapping-entry zip bomb), or data that runs into the directory. */
function overlaps(b: Uint8Array, entries: Entry[], cdOffset: number): boolean {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i] as Entry;
    const next = sorted[i + 1]?.offset ?? cdOffset;
    if (sorted[i + 1] && a.offset === next) return true;
    // The data starts after the local header's own name and extra field, which may differ from the directory's.
    const header =
      a.offset + 30 <= b.byteLength
        ? 30 + v.getUint16(a.offset + 26, true) + v.getUint16(a.offset + 28, true)
        : 30 + a.nameLength;
    if (a.offset + header + a.compressedSize > next) return true;
  }
  return false;
}

function readZip(b: Uint8Array, limits: GameUploadLimits, onFile?: OnFile): GamePartResult {
  const scan: GamePartScan = { kind: 'zip', files: [], leftOut: [], bytes: b.byteLength, expandedBytes: 0 };
  // What the files of the zip refer to is kept only up to the budget of one upload: more is never checked.
  const budget = gameRefBudget([], limits);
  let cd: { entries: Entry[]; cdOffset: number };
  try {
    cd = centralDirectory(b, limits);
  } catch (err) {
    return { ok: false, reason: err instanceof PartRefused ? err.reason : 'zip_unreadable' };
  }

  // Pass 1: names, types and the shape of the zip; no data is read.
  const accepted: { entry: Entry; path: string }[] = [];
  const fileKeys = new Set<string>();
  const folderKeys = new Set<string>();
  for (const e of cd.entries) {
    if (e.name === null) {
      scan.leftOut.push({ path: '(a name that could not be read)', reason: 'path_bad_characters' });
      continue;
    }
    const c = classifyGamePath(e.name, limits);
    if (!c.ok && c.code === 'git_folder') return { ok: false, reason: 'git_folder' };
    const shown = c.path;
    if (e.mode === 0o120000) {
      scan.leftOut.push({ path: shown, reason: 'link' });
      continue;
    }
    if (!c.ok) {
      scan.leftOut.push({ path: shown, reason: c.code as GameFileRefusal });
      continue;
    }
    const key = c.path.toLowerCase();
    const segs = key.split('/');
    const prefixes = segs.slice(0, -1).map((_, i) => segs.slice(0, i + 1).join('/'));
    if (c.folder) {
      if (fileKeys.has(key)) scan.leftOut.push({ path: shown, reason: 'duplicate' });
      else folderKeys.add(key);
      continue;
    }
    if (fileKeys.has(key) || folderKeys.has(key) || prefixes.some((x) => fileKeys.has(x))) {
      scan.leftOut.push({ path: shown, reason: 'duplicate' });
      continue;
    }
    fileKeys.add(key);
    for (const x of prefixes) folderKeys.add(x);
    if (e.flags & 0x1) {
      scan.leftOut.push({ path: shown, reason: 'encrypted' });
      continue;
    }
    if (e.method !== 0 && e.method !== 8) {
      scan.leftOut.push({ path: shown, reason: 'unsupported_packing' });
      continue;
    }
    accepted.push({ entry: e, path: c.path });
  }
  if (overlaps(b, cd.entries, cd.cdOffset)) return { ok: false, reason: 'zip_overlap' };

  // Pass 2: unpack the accepted entries one by one, capped.
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (const { entry: e, path } of accepted) {
    if (e.offset + 30 > b.byteLength || v.getUint32(e.offset, true) !== 0x04034b50)
      return { ok: false, reason: 'zip_unreadable' };
    const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
    if (start + e.compressedSize > b.byteLength) return { ok: false, reason: 'zip_unreadable' };
    const packed = b.subarray(start, start + e.compressedSize);
    const remaining = limits.maxExpandedBytes - scan.expandedBytes;
    const ratioCap = Math.max(limits.ratioFromBytes, Math.max(e.compressedSize, 1) * limits.maxRatio);
    const cap = Math.min(limits.maxFileBytes, remaining, ratioCap);
    const capReason = (): GameFileRefusal | GamePartRefusal =>
      cap === remaining && remaining < limits.maxFileBytes && remaining < ratioCap
        ? 'expanded_too_large'
        : cap === limits.maxFileBytes && limits.maxFileBytes <= ratioCap
          ? 'entry_too_large'
          : 'entry_ratio';
    if (e.method === 0 && e.compressedSize !== e.size) return { ok: false, reason: 'zip_size_lie' };
    // An entry that says it is too large is left out (or ends the upload) without unpacking a byte of it.
    if (e.size > cap) {
      const r = capReason();
      if (r === 'expanded_too_large') return { ok: false, reason: r };
      scan.leftOut.push({ path, reason: r as GameFileRefusal });
      continue;
    }
    let data: Uint8Array;
    if (e.method === 0) data = packed;
    else {
      // Unpacking stops one byte past the size the entry states: more is a lie, found at the cost of that size only.
      try {
        data = inflateRawSync(packed, { maxOutputLength: e.size + 1 });
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)
          return { ok: false, reason: 'zip_size_lie' };
        return { ok: false, reason: 'zip_unreadable' };
      }
    }
    if (data.byteLength !== e.size) return { ok: false, reason: 'zip_size_lie' };
    scan.expandedBytes += data.byteLength;
    const checked = checkGameFile(path, data);
    if (!checked.ok) {
      scan.leftOut.push({ path, reason: checked.code });
      continue;
    }
    const facts: GameScannedFile = gameFileFacts(
      path,
      checked.kind,
      checked.text,
      data.byteLength,
      sha256(data),
    );
    if (keepGameRefsWithin(facts, budget)) scan.refsCut = true;
    scan.files.push(facts);
    onFile?.(path, data);
  }
  return { ok: true, scan };
}
