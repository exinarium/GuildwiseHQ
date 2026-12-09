import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageFailRequestSchema } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureWeights,
  IMAGE_MODEL,
  type ImageModelPins,
  imageModelVersion,
  imagePinsReady,
  modelDir,
  pinProblems,
  reportedFileName,
  verifyWeights,
  WeightsNotPinned,
  WeightsRefused,
} from '../src/index.ts';

const REV = 'a'.repeat(40);
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const UNET = Buffer.from('unet weights '.repeat(100));
const CONFIG = Buffer.from('{"a":1}');

const pins: ImageModelPins = {
  id: 'sdxl-base-1.0',
  revision: REV,
  files: [
    {
      path: 'unet/config.json',
      url: `https://models.example/r/${REV}/unet/config.json`,
      sha256: sha(CONFIG),
      bytes: CONFIG.length,
    },
    {
      path: 'unet/diffusion_pytorch_model.fp16.safetensors',
      url: `https://models.example/r/${REV}/unet/diffusion_pytorch_model.fp16.safetensors`,
      sha256: sha(UNET),
      bytes: UNET.length,
    },
  ],
};

function fakeFetch(
  bodies: Record<string, Buffer>,
  seen: { url: string; init?: RequestInit }[] = [],
): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    const b = bodies[url];
    if (!b) return new Response('nope', { status: 404 });
    return new Response(b, { status: 200 });
  }) as unknown as typeof fetch;
}

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weights-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('pins', () => {
  it('the built-in pins are refused until owner-approved values are in place (empty digests never pass)', () => {
    expect(IMAGE_MODEL.files.length === 0 || imagePinsReady()).toBe(true);
    if (!imagePinsReady()) expect(pinProblems(IMAGE_MODEL).length).toBeGreaterThan(0);
  });

  it('rejects empty or malformed digests, pickle files and URLs off the pinned revision', () => {
    expect(pinProblems(pins)).toEqual([]);
    const bad: ImageModelPins = {
      ...pins,
      files: [
        { path: 'a.json', url: `https://x/${REV}/a.json`, sha256: '', bytes: 1 },
        { path: 'b.ckpt', url: `https://x/${REV}/b.ckpt`, sha256: 'f'.repeat(64), bytes: 1 },
        { path: 'c.json', url: 'https://x/main/c.json', sha256: 'F'.repeat(64), bytes: 1 },
      ],
    };
    const p = pinProblems(bad).join('\n');
    expect(p).toMatch(/a.json: sha256/);
    expect(p).toMatch(/b.ckpt: only/);
    expect(p).toMatch(/c.json: url is not at the pinned revision/);
    expect(p).toMatch(/c.json: sha256/);
  });

  it('the reported name and version match the server fail schema', () => {
    const body = {
      attempt: 1,
      message: 'weights refused',
      reason: 'weights_refused',
      weights: {
        file: reportedFileName('unet/diffusion_pytorch_model.fp16.safetensors'),
        version: imageModelVersion(pins),
      },
    };
    expect(body.weights).toEqual({
      file: 'unet.diffusion_pytorch_model.fp16.safetensors',
      version: `sdxl-base-1.0+${'a'.repeat(12)}`,
    });
    expect(ImageFailRequestSchema.safeParse(body).success).toBe(true);
    expect(
      ImageFailRequestSchema.safeParse({
        ...body,
        weights: { ...body.weights, version: imageModelVersion() },
      }).success,
    ).toBe(true);
  });

  it('nothing is downloaded or loaded without complete pins', async () => {
    await expect(ensureWeights(dir, { pins: { ...pins, files: [] }, fetch: fakeFetch({}) })).rejects.toThrow(
      WeightsNotPinned,
    );
    await expect(verifyWeights(dir, { pins: { ...pins, revision: '' } })).rejects.toThrow(WeightsNotPinned);
  });
});

describe('download', () => {
  it('downloads each file once with no authorization header, read-only, under <id>/<revision>', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const f = fakeFetch({ [pins.files[0]!.url]: CONFIG, [pins.files[1]!.url]: UNET }, seen);
    await ensureWeights(dir, { pins, fetch: f });
    const root = modelDir(dir, pins);
    expect(root).toBe(join(dir, 'sdxl-base-1.0', REV));
    expect(readFileSync(join(root, 'unet/config.json'))).toEqual(CONFIG);
    for (const s of seen) expect(JSON.stringify(s.init?.headers ?? {})).not.toMatch(/authorization/i);
    await ensureWeights(dir, { pins, fetch: f });
    expect(seen).toHaveLength(2);
    expect(await verifyWeights(dir, { pins })).toBe(root);
  });

  it('a download that does not match its digest is deleted and refused', async () => {
    const f = fakeFetch({
      [pins.files[0]!.url]: CONFIG,
      [pins.files[1]!.url]: Buffer.from('x'.repeat(UNET.length)),
    });
    const logs: string[] = [];
    const e = await ensureWeights(dir, { pins, fetch: f, log: (l) => logs.push(l) }).catch((x) => x);
    expect(e).toBeInstanceOf(WeightsRefused);
    expect((e as WeightsRefused).phase).toBe('download');
    expect(existsSync(join(modelDir(dir, pins), pins.files[1]!.path))).toBe(false);
    expect(existsSync(join(dir, '.partial', reportedFileName(pins.files[1]!.path)))).toBe(false);
    expect(logs.some((l) => l.includes('weights refused') && l.includes(sha(UNET)))).toBe(true);
  });
});

describe('verify before every load', () => {
  it('a tampered file is refused, moved to quarantine and never loaded', async () => {
    const root = modelDir(dir, pins);
    mkdirSync(join(root, 'unet'), { recursive: true });
    writeFileSync(join(root, 'unet/config.json'), CONFIG);
    const tampered = Buffer.from(UNET);
    tampered[0] = 0;
    writeFileSync(join(root, pins.files[1]!.path), tampered);
    let loaded = false;
    const load = async () => {
      await verifyWeights(dir, { pins });
      loaded = true;
    };
    const e = await load().catch((x) => x);
    expect(e).toBeInstanceOf(WeightsRefused);
    expect((e as WeightsRefused).phase).toBe('load');
    expect((e as WeightsRefused).file).toBe(pins.files[1]!.path);
    expect(loaded).toBe(false);
    expect(existsSync(join(root, pins.files[1]!.path))).toBe(false);
    expect(readFileSync(join(dir, 'quarantine', reportedFileName(pins.files[1]!.path)))).toEqual(tampered);
  });
});

describe('the pinned SDXL base 1.0 model', () => {
  const PATHS = [
    'model_index.json',
    'scheduler/scheduler_config.json',
    'text_encoder/config.json',
    'text_encoder/model.fp16.safetensors',
    'text_encoder_2/config.json',
    'text_encoder_2/model.fp16.safetensors',
    'tokenizer/vocab.json',
    'tokenizer/merges.txt',
    'tokenizer/special_tokens_map.json',
    'tokenizer/tokenizer_config.json',
    'tokenizer_2/vocab.json',
    'tokenizer_2/merges.txt',
    'tokenizer_2/special_tokens_map.json',
    'tokenizer_2/tokenizer_config.json',
    'unet/config.json',
    'unet/diffusion_pytorch_model.fp16.safetensors',
    'vae/config.json',
    'vae/diffusion_pytorch_model.fp16.safetensors',
  ];

  it('has no pin problems and image jobs may turn on', () => {
    expect(pinProblems(IMAGE_MODEL)).toEqual([]);
    expect(imagePinsReady()).toBe(true);
    expect(IMAGE_MODEL.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  it('lists exactly the 18 files of the diffusers fp16 layout', () => {
    expect(IMAGE_MODEL.files.map((f) => f.path).sort()).toEqual([...PATHS].sort());
  });

  it('pins every file at the revision, with a digest and a size', () => {
    for (const f of IMAGE_MODEL.files) {
      expect(f.url).toBe(
        `https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/${IMAGE_MODEL.revision}/${f.path}`,
      );
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isInteger(f.bytes) && f.bytes > 0).toBe(true);
      expect(f.path).toMatch(/\.(safetensors|json|txt)$/);
    }
  });

  it('reports the model version from the revision', () => {
    expect(imageModelVersion()).toBe(`sdxl-base-1.0+${IMAGE_MODEL.revision.slice(0, 12)}`);
  });
});
