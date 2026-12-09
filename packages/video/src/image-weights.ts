import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { Readable } from 'node:stream';

/**
 * Pinned weights of the local image model. Each file has a pinned download URL and an owner-approved SHA-256. Files are
 * downloaded once into a cache on the worker host (never into an image or the repository), verified after the download
 * and again before every load. A file that does not match is refused: deleted after a download, moved to quarantine
 * before a load, and never loaded.
 */

export interface WeightPin {
  /** Path inside the model repository, for example `unet/diffusion_pytorch_model.fp16.safetensors`. */
  path: string;
  url: string;
  sha256: string;
  bytes: number;
}

export interface ImageModelPins {
  id: string;
  /** The 40-hex commit of the model repository the files are pinned at. */
  revision: string;
  files: readonly WeightPin[];
}

const SDXL_REVISION = '462165984030d82259a11f4367a4eed129e94a7b';

function sdxl(path: string, bytes: number, sha256: string): WeightPin {
  return {
    path,
    url: `https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/${SDXL_REVISION}/${path}`,
    sha256,
    bytes,
  };
}

/**
 * huggingface.co/stabilityai/stable-diffusion-xl-base-1.0, the fp16 variant (diffusers layout).
 *
 * The revision and the SHA-256 of each file are pinned below as approved by the owner; they were taken from
 * huggingface.co itself, never from a mirror or guessed. Changing any value needs the owner's approval again.
 * URL form: https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/<revision>/<path>. Files:
 * model_index.json, scheduler/scheduler_config.json, text_encoder{,_2}/{config.json,model.fp16.safetensors},
 * tokenizer{,_2}/{vocab.json,merges.txt,special_tokens_map.json,tokenizer_config.json},
 * unet/{config.json,diffusion_pytorch_model.fp16.safetensors}, vae/{config.json,diffusion_pytorch_model.fp16.safetensors}.
 * Only safetensors, JSON and text: never .bin, .ckpt or .pt (pickle can run code).
 */
export const IMAGE_MODEL: ImageModelPins = {
  id: 'sdxl-base-1.0',
  revision: SDXL_REVISION,
  files: [
    sdxl('model_index.json', 609, '6d7b93508390ab91ac5bfbe4aeb4dc2d83f7bb1b05fb069d714b5b0c75f70d44'),
    sdxl(
      'scheduler/scheduler_config.json',
      479,
      'af3e45a949aff8b8341ab8b811429ec03fee857a700a1d9477363e4fff9666e2',
    ),
    sdxl('text_encoder/config.json', 565, '39b8b2e4b1949e36969caa425b6c81c68bace99198dd9078ce05d16ad401fe7f'),
    sdxl(
      'text_encoder/model.fp16.safetensors',
      246144152,
      '660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd',
    ),
    sdxl(
      'text_encoder_2/config.json',
      575,
      'a892d1c3a69a7e9247a24de2bc1d5891e3109a54696e53be20093af671072c34',
    ),
    sdxl(
      'text_encoder_2/model.fp16.safetensors',
      1389382176,
      'ec310df2af79c318e24d20511b601a591ca8cd4f1fce1d8dff822a356bcdb1f4',
    ),
    sdxl('tokenizer/vocab.json', 1059962, 'e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349'),
    sdxl('tokenizer/merges.txt', 524619, '9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a'),
    sdxl(
      'tokenizer/special_tokens_map.json',
      472,
      'c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac',
    ),
    sdxl(
      'tokenizer/tokenizer_config.json',
      737,
      '19d7b034cb0cc3ce9766c2231373ab8aa8991fc72e2c8f76558bfaae3de0d563',
    ),
    sdxl(
      'tokenizer_2/vocab.json',
      1059962,
      'e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349',
    ),
    sdxl(
      'tokenizer_2/merges.txt',
      524619,
      '9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a',
    ),
    sdxl(
      'tokenizer_2/special_tokens_map.json',
      460,
      'f118ab3a983206e4f32583448de6bd6aae4ee21869135cef1f5848a753cdaab6',
    ),
    sdxl(
      'tokenizer_2/tokenizer_config.json',
      725,
      'c9d23941f76a41cbd50eda9290f57be7828f0a7a677939e9ef181f7e12bd1bdf',
    ),
    sdxl('unet/config.json', 1680, '30ebc70750223e59006f7f2b4e1e6c102570aa19a9c4ae3e1fbe7591332dbae6'),
    sdxl(
      'unet/diffusion_pytorch_model.fp16.safetensors',
      5135149760,
      '83e012a805b84c7ca28e5646747c90a243c65c8ba4f070e2d7ddc9d74661e139',
    ),
    sdxl('vae/config.json', 642, '0b331c8ac22ded5f9997a144a575c1d113d6169aff262c353f39015bd24a6264'),
    sdxl(
      'vae/diffusion_pytorch_model.fp16.safetensors',
      167335342,
      'bcb60880a46b63dea58e9bc591abe15f8350bde47b405f9c38f4be70c6161e68',
    ),
  ],
};

/** Files that may be pinned: weights only as safetensors, everything else plain JSON or text. */
const ALLOWED_FILE = /\.(safetensors|json|txt)$/;
const PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/;

/** Problems with a pin set (empty when it may be used). Empty or malformed digests are refused. */
export function pinProblems(pins: ImageModelPins): string[] {
  const p: string[] = [];
  if (!/^[0-9a-f]{40}$/.test(pins.revision)) p.push('revision is not a 40-hex commit');
  if (pins.files.length === 0) p.push('no files are pinned');
  const seen = new Set<string>();
  for (const f of pins.files) {
    if (!PATH_RE.test(f.path) || f.path.includes('..')) p.push(`${f.path}: bad path`);
    if (!ALLOWED_FILE.test(f.path))
      p.push(`${f.path}: only .safetensors, .json and .txt files may be pinned`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) p.push(`${f.path}: sha256 is not 64 lowercase hex`);
    if (!Number.isInteger(f.bytes) || f.bytes <= 0) p.push(`${f.path}: bytes must be a positive integer`);
    if (!f.url.startsWith('https://')) p.push(`${f.path}: url must be https`);
    if (pins.revision && !f.url.includes(`/${pins.revision}/`))
      p.push(`${f.path}: url is not at the pinned revision`);
    if (seen.has(f.path)) p.push(`${f.path}: pinned twice`);
    seen.add(f.path);
    if (reportedFileName(f.path).length > 120) p.push(`${f.path}: name too long`);
  }
  return p;
}

/** True when the built-in pins are complete and well-formed (owner-approved values are in place). */
export const imagePinsReady = (pins: ImageModelPins = IMAGE_MODEL) => pinProblems(pins).length === 0;

/** The version string sent to the server: `sdxl-base-1.0+<first 12 hex of the revision>` (^[A-Za-z0-9._+-]{1,60}$). */
export const imageModelVersion = (pins: ImageModelPins = IMAGE_MODEL) =>
  `${pins.id}+${pins.revision.slice(0, 12) || 'unpinned'}`;

/** A pin path as a plain file name for the server: `unet/x.safetensors` -> `unet.x.safetensors`. */
export const reportedFileName = (path: string) => path.replaceAll('/', '.');

export class WeightsRefused extends Error {
  constructor(
    readonly file: string,
    readonly expected: string,
    readonly actual: string,
    readonly phase: 'download' | 'load',
  ) {
    super(`weights refused: ${file}`);
    this.name = 'WeightsRefused';
  }
}

/** The pins are not complete (no owner-approved digests yet): image jobs stay off. */
export class WeightsNotPinned extends Error {
  constructor(readonly problems: string[]) {
    super(`image model weights are not pinned (${problems[0] ?? 'unknown'})`);
    this.name = 'WeightsNotPinned';
  }
}

export interface WeightsDeps {
  fetch?: typeof fetch;
  log?: (l: string) => void;
  pins?: ImageModelPins;
}

/** Where the files of `pins` live in the cache: `<dir>/<id>/<revision>`. */
export function modelDir(dir: string, pins: ImageModelPins = IMAGE_MODEL): string {
  return join(dir, pins.id, pins.revision);
}

function checkDir(dir: string): void {
  if (!isAbsolute(dir)) throw new Error('the weight cache must be an absolute path');
}

function pinsOrThrow(pins: ImageModelPins): void {
  const p = pinProblems(pins);
  if (p.length) throw new WeightsNotPinned(p);
}

function fileOf(dir: string, pins: ImageModelPins, pin: WeightPin): string {
  const root = modelDir(dir, pins);
  const f = normalize(join(root, pin.path));
  if (!f.startsWith(`${root}/`)) throw new Error(`${pin.path}: outside the cache`);
  return f;
}

export async function sha256Of(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const c of createReadStream(path)) h.update(c as Buffer);
  return h.digest('hex');
}

class ShortDownload extends Error {}

async function downloadOnce(
  doFetch: typeof fetch,
  pin: WeightPin,
  partial: string,
): Promise<{ sha256: string; bytes: number }> {
  // no authorization header: the worker token never goes to the model host
  const res = await doFetch(pin.url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new ShortDownload(`HTTP ${res.status}`);
  if (res.url && !res.url.startsWith('https://')) throw new Error(`${pin.path}: redirected off https`);
  const h = createHash('sha256');
  let bytes = 0;
  const out = createWriteStream(partial, { mode: 0o600 });
  try {
    for await (const chunk of Readable.fromWeb(res.body as never)) {
      const b = chunk as Buffer;
      bytes += b.length;
      if (bytes > pin.bytes) throw new Error(`${pin.path}: larger than pinned`);
      h.update(b);
      if (!out.write(b)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
  if (bytes < pin.bytes)
    throw new ShortDownload(`${pin.path}: short download (${bytes} of ${pin.bytes} bytes)`);
  return { sha256: h.digest('hex'), bytes };
}

/**
 * Downloads every missing file (network allowed) and verifies each new file. Never called while generating. Throws
 * WeightsNotPinned without the approved pins, WeightsRefused when a download does not match its pin.
 */
export async function ensureWeights(dir: string, deps: WeightsDeps = {}): Promise<void> {
  const pins = deps.pins ?? IMAGE_MODEL;
  const log = deps.log ?? (() => {});
  const doFetch = deps.fetch ?? fetch;
  checkDir(dir);
  pinsOrThrow(pins);
  const partialDir = join(dir, '.partial');
  await mkdir(partialDir, { recursive: true });
  for (const pin of pins.files) {
    const target = fileOf(dir, pins, pin);
    if (existsSync(target)) continue;
    const partial = join(partialDir, reportedFileName(pin.path));
    log(`image model: downloading ${pin.path} (${pin.bytes} bytes)`);
    let got: { sha256: string; bytes: number } | undefined;
    for (let attempt = 0; attempt < 2 && !got; attempt++) {
      await rm(partial, { force: true });
      try {
        got = await downloadOnce(doFetch, pin, partial);
      } catch (e) {
        await rm(partial, { force: true });
        // one retry, only on a network error or a short file
        if (attempt === 0 && (e instanceof ShortDownload || e instanceof TypeError)) continue;
        throw e;
      }
    }
    if (!got) throw new Error(`${pin.path}: download failed`);
    if (got.sha256 !== pin.sha256) {
      await rm(partial, { force: true });
      log(`image model: weights refused: ${pin.path} expected ${pin.sha256} got ${got.sha256}`);
      throw new WeightsRefused(pin.path, pin.sha256, got.sha256, 'download');
    }
    await mkdir(dirname(target), { recursive: true });
    await chmod(partial, 0o444);
    await rename(partial, target);
  }
}

/**
 * Hashes every pinned file before a load. The first mismatch (or a missing file) is moved to `<dir>/quarantine/` and
 * throws WeightsRefused: it is never loaded. Returns the model directory to load from.
 */
export async function verifyWeights(dir: string, deps: WeightsDeps = {}): Promise<string> {
  const pins = deps.pins ?? IMAGE_MODEL;
  const log = deps.log ?? (() => {});
  checkDir(dir);
  pinsOrThrow(pins);
  for (const pin of pins.files) {
    const f = fileOf(dir, pins, pin);
    let actual = 'missing';
    if (existsSync(f)) {
      const size = (await stat(f)).size;
      actual = size === pin.bytes ? await sha256Of(f) : `size ${size}`;
    }
    if (actual === pin.sha256) continue;
    if (existsSync(f)) {
      const q = join(dir, 'quarantine');
      await mkdir(q, { recursive: true });
      const dest = join(q, reportedFileName(pin.path));
      await rm(dest, { force: true }); // only the newest copy per path
      await rename(f, dest);
    }
    log(`image model: weights refused: ${pin.path} expected ${pin.sha256} got ${actual}`);
    throw new WeightsRefused(pin.path, pin.sha256, actual, 'load');
  }
  return modelDir(dir, pins);
}
