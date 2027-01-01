import { deflateRawSync } from 'node:zlib';

/** Builds zip bytes by hand for tests (no binary zips in the repository), with the knobs harmful zips use. */

export type ZipEntry = {
  /** The stored name (a string is written as UTF-8 bytes). */
  name: string | Uint8Array;
  data?: string | Uint8Array;
  /** 0 stored, 8 deflate (default), anything else written as is with the data stored. */
  method?: number;
  /** Set the UTF-8 name flag (default true for string names). */
  utf8?: boolean;
  /** The central directory's external attributes (e.g. a symbolic link: `(0o120777 << 16) >>> 0`). */
  externalAttrs?: number;
  /** Set the "encrypted" flag. */
  encrypted?: boolean;
  /** Write this as the unpacked size instead of the real one. */
  declaredSize?: number;
};

export type ZipTweak = {
  /** Every entry points at the first entry's data (the overlapping-entry zip bomb). */
  sharedData?: boolean;
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = (CRC_TABLE[(c ^ x) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const bytesOf = (d: string | Uint8Array | undefined): Uint8Array =>
  typeof d === 'string' ? new TextEncoder().encode(d) : (d ?? new Uint8Array());

export function makeZip(entries: ZipEntry[], tweak: ZipTweak = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let firstOffset = 0;
  entries.forEach((e, i) => {
    const name = typeof e.name === 'string' ? Buffer.from(e.name, 'utf8') : Buffer.from(e.name);
    const raw = bytesOf(e.data);
    const method = e.method ?? 8;
    const packed = method === 8 ? deflateRawSync(raw) : Buffer.from(raw);
    const flags = ((e.utf8 ?? typeof e.name === 'string') ? 0x800 : 0) | (e.encrypted ? 1 : 0);
    const crc = crc32(raw);
    const size = e.declaredSize ?? raw.byteLength;
    const shared = tweak.sharedData && i > 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.byteLength, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const here = shared ? firstOffset : offset;
    if (!shared) {
      locals.push(local, name, packed);
      if (i === 0) firstOffset = offset;
      offset += 30 + name.byteLength + packed.byteLength;
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.byteLength, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(e.externalAttrs ?? (0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(here, 42);
    centrals.push(central, name);
  });
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}
