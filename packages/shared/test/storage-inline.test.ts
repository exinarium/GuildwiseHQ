import { describe, expect, it } from 'vitest';
import {
  INLINE_TYPES,
  isInlineType,
  inlineMagicMatches as magicMatches,
  STORAGE_RETRYABLE,
  StorageHealthReportSchema,
  StorageReferenceSchema,
} from '../src/storage/index.ts';

const bytes = (...parts: Array<string | number[]>): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? Array.from(p, (c) => c.charCodeAt(0)) : p)));

describe('inline types and magic bytes', () => {
  it('allows exactly the five inline types', () => {
    expect([...INLINE_TYPES].sort()).toEqual(
      ['application/pdf', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'].sort(),
    );
    expect(isInlineType('image/svg+xml')).toBe(false);
    expect(isInlineType('text/html')).toBe(false);
  });

  it('matches the signature of each inline type', () => {
    expect(magicMatches('application/pdf', bytes('%PDF-1.7\n'))).toBe(true);
    expect(magicMatches('image/png', bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(true);
    expect(magicMatches('image/jpeg', bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(magicMatches('image/gif', bytes('GIF89a..'))).toBe(true);
    expect(magicMatches('image/gif', bytes('GIF87a..'))).toBe(true);
    expect(magicMatches('image/webp', bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '))).toBe(true);
  });

  it('refuses SVG or HTML named as an image or PDF, and every other type', () => {
    expect(magicMatches('image/png', bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe(false);
    expect(magicMatches('image/jpeg', bytes('<html><script>alert(1)</script>'))).toBe(false);
    expect(magicMatches('application/pdf', bytes('<html>%PDF-'))).toBe(false);
    expect(magicMatches('image/webp', bytes('RIFF', [0, 0, 0, 0], 'WAVE'))).toBe(false);
    expect(magicMatches('image/svg+xml', bytes('<svg'))).toBe(false);
    expect(magicMatches('image/png', bytes([0x89, 0x50]))).toBe(false);
  });
});

describe('storage schema additions', () => {
  const ref = {
    v: 1,
    connectionId: '0190a000-0000-7000-8000-000000000001',
    kind: 'local',
    path: 'forms/a.pdf',
    size: 3,
    sha256: 'a'.repeat(64),
    contentType: 'application/pdf',
    writtenAt: '2027-01-01T00:00:00.000Z',
  };

  it('keeps old references as they are and accepts a scan result', () => {
    expect(StorageReferenceSchema.parse(ref)).toEqual(ref);
    expect(StorageReferenceSchema.parse({ ...ref, scan: 'clean' }).scan).toBe('clean');
    expect(() => StorageReferenceSchema.parse({ ...ref, scan: 'infected' })).toThrow();
  });

  it('accepts the scanner state in a health report', () => {
    const r = { connectionId: ref.connectionId, state: 'connected', checkedAt: ref.writtenAt };
    expect(StorageHealthReportSchema.parse(r).scan).toBeUndefined();
    expect(StorageHealthReportSchema.parse({ ...r, scan: 'unreachable' }).scan).toBe('unreachable');
  });

  it('treats a changed file as not retryable', () => {
    expect(STORAGE_RETRYABLE.changed).toBe(false);
  });
});
