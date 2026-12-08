import { inflateSync } from 'node:zlib';

/**
 * PNG -> JPEG for the Instagram Reel cover (Meta takes JPEG covers only). Self-contained: the PNG is decoded with
 * node's zlib and re-encoded as a baseline JPEG (4:4:4, the standard tables). Only our own composed PNGs reach it
 * (content-addressed rows of blog_cover_assets), and the decoder still refuses anything outside 8-bit, non-interlaced
 * greyscale/RGB/RGBA of a bounded size.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SIDE = 4096;

export interface RgbImage {
  width: number;
  height: number;
  /** width * height * 3 bytes, row by row. */
  rgb: Uint8Array;
}

/** Decodes an 8-bit, non-interlaced PNG (greyscale, grey+alpha, RGB, RGBA) to RGB. Alpha is composited on white. */
export function decodePng(png: Buffer): RgbImage {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Buffer[] = [];
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    const start = pos + 8;
    if (start + len + 4 > png.length) throw new Error('truncated PNG');
    const data = png.subarray(start, start + len);
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('bad PNG header');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      colorType = data[9] as number;
      if (depth !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0)
        throw new Error('unsupported PNG');
      if (![0, 2, 4, 6].includes(colorType)) throw new Error('unsupported PNG colour type');
      if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE)
        throw new Error('unsupported PNG size');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos = start + len + 4;
  }
  if (colorType < 0 || idat.length === 0) throw new Error('incomplete PNG');
  const channels = colorType === 0 ? 1 : colorType === 4 ? 2 : colorType === 2 ? 3 : 4;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error('truncated PNG data');

  const rgb = new Uint8Array(width * height * 3);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i] as number;
      const a = i >= channels ? (cur[i - channels] as number) : 0;
      const b = prev[i] as number;
      const c = i >= channels ? (prev[i - channels] as number) : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new Error('bad PNG filter');
      }
      cur[i] = v & 0xff;
    }
    for (let px = 0; px < width; px++) {
      const o = (y * width + px) * 3;
      const s = px * channels;
      let r: number;
      let g: number;
      let bl: number;
      let alpha = 255;
      if (channels <= 2) {
        r = g = bl = cur[s] as number;
        if (channels === 2) alpha = cur[s + 1] as number;
      } else {
        r = cur[s] as number;
        g = cur[s + 1] as number;
        bl = cur[s + 2] as number;
        if (channels === 4) alpha = cur[s + 3] as number;
      }
      if (alpha !== 255) {
        const k = alpha / 255;
        r = Math.round(r * k + 255 * (1 - k));
        g = Math.round(g * k + 255 * (1 - k));
        bl = Math.round(bl * k + 255 * (1 - k));
      }
      rgb[o] = r;
      rgb[o + 1] = g;
      rgb[o + 2] = bl;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, rgb };
}

// ---- baseline JPEG encoder

/** Zig-zag position k -> natural (row-major) index. */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7,
  14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
];

const LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22,
  29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103,
  121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

// The standard (ITU T.81 Annex K) luminance Huffman tables, used for all three components.
const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
export const AC_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71,
  0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
  0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37,
  0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83,
  0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3,
  0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

type Code = { code: number; len: number };

/** Canonical Huffman codes (T.81 Annex C) for a BITS/HUFFVAL pair, indexed by symbol. */
function huffmanCodes(bits: number[], vals: number[]): Code[] {
  const out: Code[] = [];
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < (bits[len - 1] as number); i++) {
      out[vals[k++] as number] = { code, len };
      code++;
    }
    code <<= 1;
  }
  return out;
}

const DC_CODES = huffmanCodes(DC_BITS, DC_VALS);
const AC_CODES = huffmanCodes(AC_BITS, AC_VALS);

function scaledTable(base: number[], quality: number): number[] {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const scale = q < 50 ? 5000 / q : 200 - 2 * q;
  return base.map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
}

// cos table for the 8x8 DCT: COS[u * 8 + x] = C(u)/2 * cos((2x + 1) u pi / 16)
const COS = new Float64Array(64);
for (let u = 0; u < 8; u++) {
  for (let x = 0; x < 8; x++) {
    COS[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
}

class BitWriter {
  private buf = Buffer.alloc(64 * 1024);
  private len = 0;
  private acc = 0;
  private n = 0;

  byte(b: number): void {
    if (this.len >= this.buf.length) {
      const next = Buffer.alloc(this.buf.length * 2);
      this.buf.copy(next);
      this.buf = next;
    }
    this.buf[this.len++] = b;
  }
  bytes(bs: number[]): void {
    for (const b of bs) this.byte(b);
  }
  bits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((value >> i) & 1);
      this.n++;
      if (this.n === 8) {
        this.byte(this.acc);
        if (this.acc === 0xff) this.byte(0); // byte stuffing
        this.acc = 0;
        this.n = 0;
      }
    }
  }
  flush(): void {
    if (this.n > 0) this.bits(0xff >> this.n, 8 - this.n); // pad with ones
  }
  result(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.len));
  }
}

const category = (v: number): number => {
  let a = Math.abs(v);
  let n = 0;
  while (a > 0) {
    n++;
    a >>= 1;
  }
  return n;
};

const clamp = (v: number, max: number): number => Math.max(-max, Math.min(max, v));

/** The extra bits of a coefficient of `size` bits (one's complement for negatives). */
const magnitude = (v: number, size: number): number => (v >= 0 ? v : v + (1 << size) - 1);

function segment(w: BitWriter, marker: number, body: number[]): void {
  w.bytes([0xff, marker, ((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff]);
  w.bytes(body);
}

/** Encodes RGB pixels as a baseline JFIF JPEG (YCbCr 4:4:4). */
export function encodeJpeg(img: RgbImage, quality = 90): Buffer {
  const { width, height, rgb } = img;
  if (width < 1 || height < 1 || width > 65535 || height > 65535 || rgb.length !== width * height * 3) {
    throw new Error('bad image');
  }
  const lq = scaledTable(LUMA_Q, quality);
  const cq = scaledTable(CHROMA_Q, quality);
  const w = new BitWriter();
  w.bytes([0xff, 0xd8]); // SOI
  segment(w, 0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]); // JFIF 1.01, no thumbnail
  segment(w, 0xdb, [0, ...ZIGZAG.map((i) => lq[i] as number), 1, ...ZIGZAG.map((i) => cq[i] as number)]);
  segment(w, 0xc0, [
    8,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    3,
    1,
    0x11,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ]);
  segment(w, 0xc4, [0x00, ...DC_BITS, ...DC_VALS, 0x10, ...AC_BITS, ...AC_VALS]);
  segment(w, 0xda, [3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0]);

  const block = [new Float64Array(64), new Float64Array(64), new Float64Array(64)];
  const tmp = new Float64Array(64);
  const coef = new Float64Array(64);
  const pred = [0, 0, 0];
  const tables = [lq, cq, cq];

  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      // colour conversion (JFIF), edge pixels repeated past the border, level shift by 128
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(by + y, height - 1);
        for (let x = 0; x < 8; x++) {
          const sx = Math.min(bx + x, width - 1);
          const o = (sy * width + sx) * 3;
          const r = rgb[o] as number;
          const g = rgb[o + 1] as number;
          const b = rgb[o + 2] as number;
          const i = y * 8 + x;
          (block[0] as Float64Array)[i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          (block[1] as Float64Array)[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          (block[2] as Float64Array)[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      for (let c = 0; c < 3; c++) {
        const f = block[c] as Float64Array;
        // rows: tmp[y][u] = sum_x f[y][x] COS[u][x]
        for (let y = 0; y < 8; y++) {
          for (let u = 0; u < 8; u++) {
            let s = 0;
            for (let x = 0; x < 8; x++) s += (f[y * 8 + x] as number) * (COS[u * 8 + x] as number);
            tmp[y * 8 + u] = s;
          }
        }
        // columns: coef[v][u] = sum_y tmp[y][u] COS[v][y]
        for (let v = 0; v < 8; v++) {
          for (let u = 0; u < 8; u++) {
            let s = 0;
            for (let y = 0; y < 8; y++) s += (tmp[y * 8 + u] as number) * (COS[v * 8 + y] as number);
            coef[v * 8 + u] = s;
          }
        }
        const q = tables[c] as number[];
        // DC
        const dc = clamp(Math.round((coef[0] as number) / (q[0] as number)), 2047);
        const diff = clamp(dc - (pred[c] as number), 2047);
        pred[c] = dc;
        const ds = category(diff);
        const dcCode = DC_CODES[ds] as Code;
        w.bits(dcCode.code, dcCode.len);
        if (ds) w.bits(magnitude(diff, ds), ds);
        // AC, in zig-zag order
        let run = 0;
        for (let k = 1; k < 64; k++) {
          const idx = ZIGZAG[k] as number;
          const v = clamp(Math.round((coef[idx] as number) / (q[idx] as number)), 1023);
          if (v === 0) {
            run++;
            continue;
          }
          while (run > 15) {
            const zrl = AC_CODES[0xf0] as Code;
            w.bits(zrl.code, zrl.len);
            run -= 16;
          }
          const s = category(v);
          const code = AC_CODES[(run << 4) | s] as Code;
          w.bits(code.code, code.len);
          w.bits(magnitude(v, s), s);
          run = 0;
        }
        if (run > 0) {
          const eob = AC_CODES[0x00] as Code;
          w.bits(eob.code, eob.len);
        }
      }
    }
  }
  w.flush();
  w.bytes([0xff, 0xd9]); // EOI
  return w.result();
}

/** The composed square PNG as a JPEG (Instagram Reel cover). Throws on anything but a 1080x1080 PNG. */
export function pngToJpeg(png: Buffer, quality = 90): Buffer {
  const img = decodePng(png);
  if (img.width !== 1080 || img.height !== 1080) throw new Error('unexpected cover size');
  return encodeJpeg(img, quality);
}
