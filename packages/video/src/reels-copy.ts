import { randomUUID } from 'node:crypto';
import { rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ReelsCheck } from '@aom/shared';
import { findFfmpeg, RENDER_ENCODERS, resolveEncodeThreads, runFfmpegAsync } from './ffmpeg.ts';
import { mp4TrackDurations } from './mp4-duration.ts';
import { checkReelsFile, ffmpegInfo, parseStreamInfo } from './reels.ts';

/**
 * The strict Reels copy sent to Instagram when it refused the original with `ProcessingFailedError`. It uses only what the
 * publisher's static ffmpeg has (libx264, aac, and the filters null/anull/format/aformat/aresample/scale): no `fps`,
 * `apad` or `trim` filter, so the frame rate is `-r 30 -fps_mode cfr`, the colour tags are encoder options and the audio
 * is cut to the video length with `-t`.
 */
export const REELS_COPY = {
  /**
   * Under 10 MB (decimal: stricter than MiB). Instagram processed files above about 11 MB unreliably (Dec 2026), so the
   * copy aims under 10 MB: the video bitrate is capped for the clip's length.
   */
  maxBytes: 10_000_000,
  /** Aim at 90 % of the limit so single-pass ABR overshoot stays under it. */
  budget: 0.9,
  /** MP4 container overhead. */
  overhead: 0.02,
  audioKbps: 128,
  sampleRate: 48_000,
  channels: 2,
  fps: 30,
  /** A closed GOP of 2 s. */
  gopFrames: 60,
  profile: 'high',
  level: '4.0',
  minVideoKbps: 300,
  maxVideoKbps: 8_000,
  /** Level 4.0 fits 1080x1920 at 30 fps; larger sources are scaled down. */
  box: { w: 1080, h: 1920 },
  encodeTimeoutMs: 8 * 60_000,
} as const;

/** The video kbps so that (video + audio) * duration * (1 + overhead) stays within `maxBytes * budget`. */
export function reelsCopyVideoKbps(durationS: number, c: typeof REELS_COPY = REELS_COPY): number {
  const totalBps = (c.maxBytes * c.budget * 8) / Math.max(durationS, 1) / (1 + c.overhead);
  return Math.max(c.minVideoKbps, Math.min(c.maxVideoKbps, Math.floor(totalBps / 1000 - c.audioKbps)));
}

export interface ReelsCopyArgsInput {
  src: string;
  dest: string;
  videoKbps: number;
  durationS: number;
  width: number | null;
  height: number | null;
  threads?: number;
}

/** The ffmpeg arguments (runFfmpegAsync adds `-hide_banner -loglevel error -y`). One `-x264-params` string only. */
export function reelsCopyArgs(o: ReelsCopyArgsInput): string[] {
  const c = REELS_COPY;
  const n = resolveEncodeThreads(o.threads);
  const k = Math.round(o.videoKbps);
  const landscape = o.width !== null && o.height !== null && o.width > o.height;
  const box = landscape ? { w: c.box.h, h: c.box.w } : c.box;
  const tooBig = o.width !== null && o.height !== null && (o.width > box.w || o.height > box.h);
  return [
    '-i',
    o.src,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'libx264',
    '-profile:v',
    c.profile,
    '-level:v',
    c.level,
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'medium',
    '-b:v',
    `${k}k`,
    '-maxrate',
    `${Math.round(k * 1.5)}k`,
    '-bufsize',
    `${k * 2}k`,
    '-r',
    String(c.fps),
    '-fps_mode',
    'cfr',
    '-g',
    String(c.gopFrames),
    '-keyint_min',
    String(c.gopFrames),
    '-sc_threshold',
    '0',
    '-bf',
    '0',
    '-flags',
    '+cgop',
    '-threads',
    String(n),
    '-x264-params',
    `threads=${n}:keyint=${c.gopFrames}:min-keyint=${c.gopFrames}:scenecut=0:bframes=0:open-gop=0`,
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    ...(tooBig
      ? [
          '-vf',
          `scale=${box.w}:${box.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,format=yuv420p`,
        ]
      : []),
    '-c:a',
    'aac',
    '-profile:a',
    'aac_low',
    '-b:a',
    `${c.audioKbps}k`,
    '-ar',
    String(c.sampleRate),
    '-ac',
    String(c.channels),
    '-af',
    'aresample=async=1:first_pts=0',
    '-t',
    o.durationS.toFixed(3),
    '-movflags',
    '+faststart',
    '-use_editlist',
    '0',
    '-f',
    'mp4',
    o.dest,
  ];
}

export interface ReelsCopyResult {
  file: string;
  bytes: number;
  durationS: number;
  videoKbps: number;
  passes: 1 | 2;
  /** bytes < maxBytes */
  sizeOk: boolean;
  audioVideoDeltaS: number | null;
  warnings: string[];
  check: ReelsCheck;
}

export async function makeReelsCopy(
  src: string,
  dest: string,
  o: { bin?: string; run?: typeof runFfmpegAsync } = {},
): Promise<ReelsCopyResult> {
  const bin = o.bin ?? findFfmpeg(RENDER_ENCODERS);
  const run = o.run ?? runFfmpegAsync;
  const info = parseStreamInfo(await ffmpegInfo(bin, src));
  if (!info.durationS || !info.video) throw new Error(`cannot read the video streams of ${src}`);
  const durationS = info.durationS;
  const tmp = join(dirname(dest), `.push-igcopy-${randomUUID()}.tmp`);
  const encode = (videoKbps: number) =>
    run(
      reelsCopyArgs({
        src,
        dest: tmp,
        videoKbps,
        durationS,
        width: info.video?.width ?? null,
        height: info.video?.height ?? null,
      }),
      { bin, timeoutMs: REELS_COPY.encodeTimeoutMs },
    );
  const warnings: string[] = [];
  try {
    let videoKbps = reelsCopyVideoKbps(durationS);
    let passes: 1 | 2 = 1;
    await encode(videoKbps);
    let bytes = (await stat(tmp)).size;
    if (bytes >= REELS_COPY.maxBytes) {
      const next = Math.max(
        REELS_COPY.minVideoKbps,
        Math.floor((videoKbps * REELS_COPY.maxBytes * REELS_COPY.budget) / bytes),
      );
      passes = 2;
      videoKbps = next;
      await encode(videoKbps);
      bytes = (await stat(tmp)).size;
    }
    const sizeOk = bytes < REELS_COPY.maxBytes;
    if (!sizeOk) warnings.push(`still ${(bytes / 1e6).toFixed(1)} MB after ${passes} encode(s)`);
    await rename(tmp, dest);
    const t = await mp4TrackDurations(dest).catch(() => ({ video: null, audio: null }));
    const audioVideoDeltaS = t.video !== null && t.audio !== null ? Math.abs(t.audio - t.video) : null;
    if (audioVideoDeltaS !== null && audioVideoDeltaS > 0.1)
      warnings.push(`audio and video differ by ${audioVideoDeltaS.toFixed(2)} s`);
    const check = await checkReelsFile(dest, { bin });
    return { file: dest, bytes, durationS, videoKbps, passes, sizeOk, audioVideoDeltaS, warnings, check };
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
