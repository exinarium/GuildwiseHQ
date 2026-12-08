import { join } from 'node:path';
import type { VideoScript } from '@aom/shared';
import { type PngJob, renderPngs } from './browser.ts';
import type { ClipResolver, ResolvedClip } from './render.ts';
import {
  COMPOSITION_SIZES,
  type CompositionSize,
  clipFrameHtml,
  compositionHtml,
  type Orientation,
  readBackground,
  type SceneImages,
  SIZES,
  sceneHtml,
  THUMB_SIZE,
  thumbnailHtml,
} from './scenes.ts';
import type { Timeline } from './timeline.ts';

export interface SceneJob {
  png: PngJob;
  clip?: ResolvedClip;
}

/** One picture job per timeline segment (a branded frame for clips, a scene card otherwise). */
export async function browserJobsFor(
  tl: Timeline,
  orient: Orientation,
  work: string,
  images: SceneImages | undefined,
  clips: ClipResolver | undefined,
): Promise<SceneJob[]> {
  const { width, height } = SIZES[orient];
  const jobs: SceneJob[] = [];
  for (const [i, seg] of tl.segments.entries()) {
    const out = join(work, `scene-${String(i).padStart(3, '0')}.png`);
    if (seg.scene.type === 'clip') {
      if (!clips) throw new Error('the script has clip scenes but no clip resolver was given');
      const clip = await clips(seg.scene);
      jobs.push({ png: { html: clipFrameHtml(orient, clip.title), width, height, out }, clip });
    } else jobs.push({ png: { html: sceneHtml(seg.scene, orient, images), width, height, out } });
  }
  return jobs;
}

export const KICKER = { article: 'New article', release: "What's new", tutorial: 'Tutorial' } as const;

export function thumbnailJob(script: VideoScript, out: string): PngJob {
  return { html: thumbnailHtml(script.title, KICKER[script.kind]), out, ...THUMB_SIZE };
}

export interface CompositionInput {
  headline: string;
  kicker: string;
  /** A local PNG, JPEG or WebP file; anything else (or nothing) gives the plain brand background. */
  background?: string | null;
}

export interface ComposedImages {
  /** One PNG per size: <outDir>/composed-<width>x<height>.png. */
  files: Record<CompositionSize, string>;
  background: 'image' | 'plain';
  /** Requests the pages tried to make (refused). Always 0 for the template; the caller logs any other value. */
  blockedRequests: number;
}

const SIZE_ORDER = Object.keys(COMPOSITION_SIZES) as CompositionSize[];

/** The three locked picture jobs of one composition (the background file is read once). */
export function compositionJobs(
  input: CompositionInput,
  outDir: string,
): { jobs: PngJob[]; files: Record<CompositionSize, string>; background: 'image' | 'plain' } {
  const bg = readBackground(input.background);
  const text = { headline: input.headline, kicker: input.kicker };
  const files = {} as Record<CompositionSize, string>;
  const jobs = SIZE_ORDER.map((size): PngJob => {
    const { width, height } = COMPOSITION_SIZES[size];
    const out = join(outDir, `composed-${width}x${height}.png`);
    files[size] = out;
    return { html: compositionHtml(size, text, bg), width, height, out, locked: true };
  });
  return { jobs, files, background: bg ? 'image' : 'plain' };
}

/** Renders the composition in all three sizes (one browser launch). */
export async function renderComposition(input: CompositionInput, outDir: string): Promise<ComposedImages> {
  const { jobs, files, background } = compositionJobs(input, outDir);
  const results = await renderPngs(jobs);
  const blockedRequests = results.reduce((n, r) => n + r.blockedRequests.length, 0);
  return { files, background, blockedRequests };
}
