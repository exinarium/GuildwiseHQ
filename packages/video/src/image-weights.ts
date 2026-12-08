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

/**
 * huggingface.co/stabilityai/stable-diffusion-xl-base-1.0, the fp16 variant (diffusers layout).
 *
 * The revision and the SHA-256 of each file must be approved by the owner before they are pinned here; they are never
 * copied from a mirror or guessed. Until then the list is empty and image jobs stay off (`imagePinsReady` is false).
 * URL form: https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/<revision>/<path>. Files:
 * model_index.json, scheduler/scheduler_config.json, text_encoder{,_2}/{config.json,model.fp16.safetensors},
 * tokenizer{,_2}/{vocab.json,merges.txt,special_tokens_map.json,tokenizer_config.json},
 * unet/{config.json,diffusion_pytorch_model.fp16.safetensors}, vae/{config.json,diffusion_pytorch_model.fp16.safetensors}.
 * Only safetensors, JSON and text: never .bin, .ckpt or .pt (pickle can run code).
 */
export const IMAGE_MODEL: ImageModelPins = {
  id: 'sdxl-base-1.0',
  revision: '',
  files: [],
};

/** Files that may be pinned: weights only as safetensors, everything else plain JSON or text. */
const ALLOWED_FILE = /\.(safetensors|json|txt)$/;
const PATH_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9._-]+)*$/;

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
