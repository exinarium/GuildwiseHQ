import { describe, expect, it } from 'vitest';
import {
  IMAGE_CANDIDATE_FILE_RE,
  IMAGE_HEARTBEAT_MS,
  IMAGE_JOB_ATTEMPT_MAX_MS,
  IMAGE_JOB_CANDIDATES,
  IMAGE_JOB_LEASE_MS,
  ImageClaimResponseSchema,
  ImageFailRequestSchema,
  RENDER_JOB_LEASE_MS,
} from '../src/index.ts';

describe('image job contract', () => {
  it('leases of their own, shorter than the video lease', () => {
    expect(IMAGE_JOB_LEASE_MS).toBe(120_000);
    expect(IMAGE_HEARTBEAT_MS * 4).toBe(IMAGE_JOB_LEASE_MS);
    expect(IMAGE_JOB_ATTEMPT_MAX_MS).toBeGreaterThan(IMAGE_JOB_LEASE_MS);
    expect(RENDER_JOB_LEASE_MS).toBe(10 * 60_000);
    expect(IMAGE_JOB_CANDIDATES).toEqual({ min: 3, max: 4, default: 4 });
  });

  it('candidate file names: c1..c4 in the three cover sizes only', () => {
    expect(IMAGE_CANDIDATE_FILE_RE.test('c1-1200x630.png')).toBe(true);
    expect(IMAGE_CANDIDATE_FILE_RE.test('c4-1080x1080.png')).toBe(true);
    expect(IMAGE_CANDIDATE_FILE_RE.test('c5-1280x720.png')).toBe(false);
    expect(IMAGE_CANDIDATE_FILE_RE.test('c1-800x600.png')).toBe(false);
    expect(IMAGE_CANDIDATE_FILE_RE.test('../c1-1200x630.png')).toBe(false);
  });

  it('a weight refusal needs the file and version, as plain names', () => {
    expect(ImageFailRequestSchema.safeParse({ attempt: 1, message: 'x' }).data?.reason).toBe('error');
    expect(
      ImageFailRequestSchema.safeParse({ attempt: 1, message: 'x', reason: 'weights_refused' }).success,
    ).toBe(false);
    const ok = {
      attempt: 1,
      message: 'x',
      reason: 'weights_refused',
      weights: { file: 'flux.gguf', version: '2026-12' },
    };
    expect(ImageFailRequestSchema.safeParse(ok).success).toBe(true);
    const path = { ...ok, weights: { file: '/models/flux.gguf', version: '2026-12' } };
    expect(ImageFailRequestSchema.safeParse(path).success).toBe(false);
  });

  it('the claim response carries the brief inline and server-relative upload links', () => {
    const r = ImageClaimResponseSchema.safeParse({
      jobId: '6f1c1a2e-6c55-4f53-9b55-8e3c1f0a1b2c',
      attempt: 1,
      leaseUntil: new Date(0).toISOString(),
      heartbeatMs: IMAGE_HEARTBEAT_MS,
      input: {
        prompt: 'a calm picture',
        style: 'brand',
        stylePrompt: 'flat',
        negativePrompt: 'text',
        candidates: 4,
        sizes: ['1200x630'],
      },
      uploadUrls: { 'c1-1200x630.png': '/api/render/image-jobs/x/files/c1-1200x630.png?sig=1' },
    });
    expect(r.success).toBe(true);
  });
});
