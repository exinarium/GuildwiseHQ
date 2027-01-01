// Makes the two binary files of the example game: a moon picture (PNG) and a short pop sound (WAV).
// Both are drawn here from numbers, so the example ships no third-party art or sound.
// Run: node make-assets.mjs (writes game/img/moon.png and game/sounds/pop.wav next to this file)
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A 64x64 crescent moon, RGBA. */
export function moonPng(size = 64) {
  const rows = [];
  const r = size * 0.45;
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      const inMoon = (x - c) ** 2 + (y - c) ** 2 <= r * r;
      const inBite = (x - c - r * 0.5) ** 2 + (y - c + r * 0.2) ** 2 <= (r * 0.85) ** 2;
      const on = inMoon && !inBite;
      row.set(on ? [255, 236, 150, 255] : [0, 0, 0, 0], 1 + x * 4);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A 0.15 s falling sine "pop", 22050 Hz, 16-bit mono. */
export function popWav(rate = 22050, seconds = 0.15) {
  const n = Math.round(rate * seconds);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const f = 880 - 500 * (i / n);
    const v = Math.sin(2 * Math.PI * f * t) * (1 - i / n) * 0.6;
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [rel, bytes] of [
    ['game/img/moon.png', moonPng()],
    ['game/sounds/pop.wav', popWav()],
  ]) {
    const to = join(here, rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes);
  }
}
