/**
 * APP-21: a strict ustar reader for what comes from git (the source) and from the broker (the results). It never
 * creates anything: it hands each entry to the caller with its type, name and data, and the caller decides.
 */

export interface TarEntry {
  /** '0' regular file, '1' hard link, '2' symlink, '5' folder, 'x'/'g' pax, 'L'/'K' GNU long names, others */
  type: string;
  name: string;
  size: number;
  linkName: string;
  /** null when the entry was larger than `maxEntryBytes` (its data skipped) */
  data: Buffer | null;
}

export interface TarReadResult {
  entries: TarEntry[];
  /** a problem that stopped the reading (a broken header, a stream past `maxTotalBytes`) */
  error: string | null;
}

function field(h: Buffer, off: number, len: number): string {
  const s = h.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z < 0 ? s : s.subarray(0, z)).toString('utf8');
}

function octal(h: Buffer, off: number, len: number): number {
  const s = field(h, off, len).trim();
  if (!/^[0-7]*$/.test(s)) return -1;
  return s === '' ? 0 : Number.parseInt(s, 8);
}

function checksumOk(h: Buffer): boolean {
  const want = octal(h, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (h[i] as number);
  return want === sum;
}

export function readTar(
  buf: Buffer,
  opts: { maxEntryBytes: (name: string) => number; maxTotalBytes: number; maxEntries: number },
): TarReadResult {
  const entries: TarEntry[] = [];
  if (buf.length > opts.maxTotalBytes) return { entries, error: 'the stream is larger than allowed' };
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) return { entries, error: null };
    if (!checksumOk(h)) return { entries, error: 'a broken header' };
    const size = octal(h, 124, 12);
    if (size < 0) return { entries, error: 'a broken size' };
    const prefix = field(h, 345, 155);
    const base = field(h, 0, 100);
    const name = prefix ? `${prefix}/${base}` : base;
    const type = field(h, 156, 1) || '0';
    const linkName = field(h, 157, 100);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) return { entries, error: 'the stream ends inside an entry' };
    if (entries.length >= opts.maxEntries) return { entries, error: 'too many entries' };
    const max = opts.maxEntryBytes(name);
    entries.push({
      type,
      name,
      size,
      linkName,
      data: size <= max ? Buffer.from(buf.subarray(dataStart, dataEnd)) : null,
    });
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return { entries, error: off === buf.length ? null : 'the stream ends inside a header' };
}

/** A small ustar writer (regular files), used to pack a test stream the same way the broker does. */
export function tarEntry(name: string, data: Buffer, type = '0', linkName = ''): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name.slice(0, 100), 0, 100, 'utf8');
  h.write('0000600\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(linkName.slice(0, 100), 157, 100, 'utf8');
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0)]);
}

export const TAR_END = Buffer.alloc(1024, 0);
