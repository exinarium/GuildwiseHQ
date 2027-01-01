/** APP-21: is this a real PNG picture? Signature, IHDR first, every chunk inside the file with a right CRC, IEND last. */

import { crc32 } from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

export type PngCheck = { ok: true; width: number; height: number } | { ok: false };

export function checkPng(b: Buffer): PngCheck {
  const bad: PngCheck = { ok: false };
  if (b.length < 8 + 25 + 12 || !b.subarray(0, 8).equals(SIG)) return bad;
  let off = 8;
  let first = true;
  let width = 0;
  let height = 0;
  while (off + 12 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.subarray(off + 4, off + 8).toString('latin1');
    if (!/^[A-Za-z]{4}$/.test(type) || off + 12 + len > b.length) return bad;
    const crc = b.readUInt32BE(off + 8 + len);
    if (crc32(b.subarray(off + 4, off + 8 + len)) >>> 0 !== crc) return bad;
    if (first) {
      if (type !== 'IHDR' || len !== 13) return bad;
      width = b.readUInt32BE(off + 8);
      height = b.readUInt32BE(off + 12);
      const depth = b[off + 16] as number;
      const colour = b[off + 17] as number;
      if (width < 1 || width > 16384 || height < 1 || height > 16384) return bad;
      if (!DEPTHS[colour]?.includes(depth)) return bad;
      first = false;
    } else if (type === 'IHDR') return bad;
    off += 12 + len;
    if (type === 'IEND') return off === b.length && len === 0 ? { ok: true, width, height } : bad;
  }
  return bad;
}
