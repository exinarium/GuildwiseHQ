import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLOG_COVER_SIZES } from '@aom/shared';
import type { CandidateFiles, RuntimeProcess } from '@aom/video';
import { solidPng } from './png.ts';

/** Writes `count` candidates (c1..cN, every cover size, a distinct solid colour each) into `outDir`. */
export function coverPngs(outDir: string, count: number, seed = 0): CandidateFiles[] {
  const out: CandidateFiles[] = [];
  for (let index = 1; index <= count; index++) {
    const rgb: [number, number, number] = [
      (40 * index + seed) % 256,
      (90 + 17 * seed) % 256,
      200 - index * 10,
    ];
    const files: Record<string, string> = {};
    for (const size of BLOG_COVER_SIZES) {
      const [w, h] = size.split('x').map(Number) as [number, number];
      const name = `c${index}-${size}.png`;
      writeFileSync(join(outDir, name), solidPng(w, h, rgb));
      files[size] = name;
    }
    out.push({ index, files });
  }
  return out;
}

/**
 * A stand-in for the model process: reports a blocked network, loads at once and writes `count` solid-colour
 * candidates per job. `beforeResult` runs inside each generate (tests use it to move the server clock).
 */
export function stubRuntime(o: { count?: number; beforeResult?: () => Promise<void> } = {}) {
  const seen = { spawned: 0, generated: 0, stopped: 0 };
  const spawn = (): RuntimeProcess => {
    seen.spawned++;
    return {
      hello: async () => ({ net: 'blocked' }),
      load: async () => ({ seconds: 0 }),
      generate: async (req, onCandidate) => {
        seen.generated++;
        await o.beforeResult?.();
        for (const c of coverPngs(req.outDir, o.count ?? req.seeds.length, seen.generated)) onCandidate(c);
        return {};
      },
      stop: async () => {
        seen.stopped++;
      },
    };
  };
  return { spawn, seen };
}
