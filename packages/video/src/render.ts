import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import {
  buildDescription,
  speakable,
  VIDEO_LIMITS,
  type VideoScene,
  type VideoScript,
  VideoScriptSchema,
} from '@aom/shared';
import { joinWavs, writeSilentWav } from './audio.ts';
import { renderPngs } from './browser.ts';
import { ass, chunkCaption, srt } from './captions.ts';
import {
  DEFAULT_ENCODE_THREADS,
  findFfmpeg,
  MP4_MUX_ARGS,
  probeDurationAsync,
  RENDER_ENCODERS,
  resolveEncodeThreads,
  vtt,
  x264ThreadArgs,
} from './ffmpeg.ts';
import { EncoderSession, nvencSegmentVideoArgs, nvencVideoArgs, type RenderEncoderUsed } from './gpu.ts';
import { browserJobsFor, type SceneJob } from './jobs.ts';
import { clipBox, type Orientation, type SceneImages, SIZES } from './scenes.ts';
import { renderThumbnail } from './thumbnail.ts';
import {
  buildTimeline,
  fitClip,
  streamDurations,
  type Timeline,
  XFADE_SECONDS,
  xfadeOffsets,
} from './timeline.ts';
import { type Spoken, speakAsync, VOICE_LABEL, voiceAvailable } from './voice.ts';

export type ClipScene = Extract<VideoScene, { type: 'clip' }>;

/** A range of a help video (MP4 file, seconds) a clip scene resolved to. */
export interface ResolvedClip {
  file: string;
  from: number;
  to: number;
  /** Shown in the strip above the clip. */
  title: string;
}

export type ClipResolver = (scene: ClipScene) => ResolvedClip | Promise<ResolvedClip>;

/** The step a render is in (reported through `onStep`). */
export type RenderStep = 'voice' | 'pictures' | 'thumbnail' | 'segments' | 'encode' | 'finish';

export interface RenderOptions {
  /** Where the artifacts go (created). */
  outDir: string;
  /** Scratch space for PNGs and segments; default `<outDir>/.work`, removed afterwards unless keepWork. */
  workDir?: string;
  keepWork?: boolean;
  /** Resolves clip scenes; without it a script with clips cannot be rendered. */
  clips?: ClipResolver;
  images?: SceneImages;
  /** Speak silence instead of failing when the Kokoro voice is not installed (smoke tests only). */
  silentFallback?: boolean;
  crf?: number;
  fps?: number;
  /**
   * libx264 threads of every encode: default DEFAULT_ENCODE_THREADS, never more than the host's cores. Bounds the
   * encoder's memory whatever the core count.
   */
  encodeThreads?: number;
  /** Names the render in the log, e.g. `post <id> render <id>`. */
  renderLabel?: string;
  log?: (line: string) => void;
  /**
   * Encode the video with NVENC through this GPU ffmpeg (from `detectEncoder`). Absent: the CPU path, exactly as before.
   * An NVENC encode that fails is retried on the CPU and the rest of the render stays there (R19 runtime fallback).
   */
  gpu?: { bin: string } | null;
  /** Called once when an NVENC encode failed and the render went on on the CPU, with the reason. */
  onGpuFailure?: (reason: string) => void;
  /** Called at the start of each step. */
  onStep?: (step: RenderStep) => void;
  /**
   * A local picture (PNG, JPEG or WebP) for the generated thumbnail of a long video. Absent or unusable: the plain
   * template thumbnail, exactly as before.
   */
  thumbnailBackground?: string | null;
}

export interface RenderArtifacts {
  video: string;
  captionsVtt: string;
  captionsSrt: string;
  thumb: string | null;
  script: string;
  description: string;
  log: string;
}

export interface RenderResult {
  artifacts: RenderArtifacts;
  /** The YouTube description text (also in artifacts.description). */
  descriptionText: string;
  durationSeconds: number;
  bytes: number;
  width: number;
  height: number;
  timeline: Timeline;
  /** Speech was synthesized with this voice, or 'silent placeholder'. */
  voice: string;
  /** Seconds the render took. */
  renderSeconds: number;
  /** The encoder the video was made with. */
  encoder: RenderEncoderUsed;
}

const WORDS_PER_SECOND = 2.4;

/**
 * The arguments of the final encode: the scene segments cross-faded (`filter`), the narration, H.264 high + AAC 48 kHz
 * stereo, written as an MP4 with the index first and no edit lists (`MP4_MUX_ARGS`; Meta's Reels spec forbids edit lists).
 * The encoder runs `threads` threads (default DEFAULT_ENCODE_THREADS). Every scene segment is its own input with its own
 * H.264 decoder, so each decoder gets one thread: left to pick from the core count, their frame threads were most of the
 * encode's peak memory (scenes x cores).
 */
export function encodeArgs(o: {
  segments: readonly string[];
  audio: string;
  filter: string;
  crf: number;
  fps: number;
  seconds: number;
  out: string;
  threads?: number;
  /** `nvenc`: the NVENC video arguments instead of libx264 (audio and mux unchanged). */
  encoder?: 'nvenc';
}): string[] {
  const video =
    o.encoder === 'nvenc'
      ? [...nvencVideoArgs({ crf: o.crf, fps: o.fps }), '-r', String(o.fps)]
      : [
          '-c:v',
          'libx264',
          '-profile:v',
          'high',
          '-preset',
          'medium',
          '-crf',
          String(o.crf),
          '-pix_fmt',
          'yuv420p',
          '-r',
          String(o.fps),
          ...x264ThreadArgs(o.threads ?? DEFAULT_ENCODE_THREADS),
        ];
  return [
    ...o.segments.flatMap((f) => ['-threads', '1', '-i', f]),
    '-i',
    o.audio,
    '-filter_complex',
    o.filter,
    '-map',
    '[vout]',
    '-map',
    `${o.segments.length}:a`,
    ...video,
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-t',
    o.seconds.toFixed(3),
    ...MP4_MUX_ARGS,
    o.out,
  ];
}

/** The arguments of one scene segment's encode (video only, H.264 veryfast CRF 12), after its inputs and filter. */
export function segmentEncodeArgs(o: {
  fps: number;
  frames: number;
  out: string;
  threads: number;
  /** `nvenc`: NVENC preset p4, constant quality 12, instead of libx264. */
  encoder?: 'nvenc';
}): string[] {
  if (o.encoder === 'nvenc')
    return [
      '-an',
      ...nvencSegmentVideoArgs(),
      '-pix_fmt',
      'yuv420p',
      '-r',
      String(o.fps),
      '-frames:v',
      String(o.frames),
      o.out,
    ];
  return [
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '12',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(o.fps),
    ...x264ThreadArgs(o.threads),
    '-frames:v',
    String(o.frames),
    o.out,
  ];
}

/**
 * Renders a script to a finished MP4 plus captions, thumbnail (long videos), description and render log:
 * speak every cue, cut the scenes to the audio, cross fade, encode H.264/AAC with fast start. Shorts are
 * 1080x1920 with big burned-in captions.
 */
export async function renderVideo(input: VideoScript, opts: RenderOptions): Promise<RenderResult> {
  const started = Date.now();
  const script = VideoScriptSchema.parse(input);
  const short = script.format === 'short';
  const orient: Orientation = short ? 'portrait' : 'landscape';
  const { width, height } = SIZES[orient];
  const fps = opts.fps ?? 30;
  const lines: string[] = [];
  const log = (m: string) => {
    const line = `[${((Date.now() - started) / 1000).toFixed(1)}s] ${m}`;
    lines.push(line);
    opts.log?.(line);
  };
  const out = opts.outDir;
  const work = opts.workDir ?? join(out, '.work');
  mkdirSync(out, { recursive: true });
  mkdirSync(work, { recursive: true });
  const ff = findFfmpeg(RENDER_ENCODERS);
  const threads = resolveEncodeThreads(opts.encodeThreads);
  log(
    `encode threads: ${threads} (asked ${opts.encodeThreads ?? 'default'}, default ${DEFAULT_ENCODE_THREADS}, ` +
      `${availableParallelism()} cores)${opts.renderLabel ? `, ${opts.renderLabel}` : ''}`,
  );
  // NVENC when the worker detected it; a failed NVENC encode is retried on the CPU, and the rest of this render stays
  // on the CPU (the caller hears it through onGpuFailure and switches the worker to cpu until restart)
  if (opts.gpu) log(`encoder: h264_nvenc (${opts.gpu.bin})`);
  const session = new EncoderSession({ gpu: opts.gpu, cpuBin: ff, log, onGpuFailure: opts.onGpuFailure });
  const encode = (cpuArgs: string[], gpuArgs: string[], cwd?: string) =>
    session.encode(cpuArgs, gpuArgs, cwd);

  // 1. speech
  const cues = script.cues.map((c) => ({ id: c.id, text: c.text, speech: c.speech ?? speakable(c.text) }));
  let spoken: Spoken[];
  let voice = VOICE_LABEL;
  if (voiceAvailable()) {
    log(`speaking ${cues.length} cues (${VOICE_LABEL})`);
    opts.onStep?.('voice');
    spoken = await speakAsync(cues);
  } else if (opts.silentFallback) {
    voice = 'silent placeholder';
    log('voice not installed: silent placeholder audio');
    spoken = cues.map((c) => {
      const file = join(work, `silence-${c.id}.wav`);
      const seconds = c.text.split(/\s+/).length / WORDS_PER_SECOND + 0.3;
      writeSilentWav(file, seconds);
      return { id: c.id, file, duration: Math.round(seconds * 24000) / 24000 };
    });
  } else
    throw new Error(
      'the voice is not installed (run e2e/video/setup-voice.sh) and no silent fallback was asked for',
    );

  // 2. timeline
  const tl = buildTimeline(
    script,
    spoken.map((s) => s.duration),
  );
  log(`timeline: ${tl.segments.length} scenes, ${tl.total.toFixed(1)}s`);
  const maxSeconds = VIDEO_LIMITS.maxSeconds[script.format];
  if (tl.total > maxSeconds)
    throw new Error(`the video would be ${Math.round(tl.total)}s; the limit is ${maxSeconds}s`);
  const audio = join(work, 'narration.wav');
  joinWavs(
    spoken.map((s) => s.file),
    VIDEO_LIMITS.cueGapSeconds,
    audio,
  );

  // 3. scene pictures
  opts.onStep?.('pictures');
  const jobs: SceneJob[] = await browserJobsFor(tl, orient, work, opts.images, opts.clips);
  log(`rendering ${jobs.length} scene pictures`);
  await renderPngs(jobs.map((j) => j.png));
  let thumbPath: string | null = null;
  if (!short) {
    opts.onStep?.('thumbnail');
    thumbPath = (await renderThumbnail(script, out, { background: opts.thumbnailBackground, log })).file;
    log('thumbnail written');
  }

  // 4. one video-only segment per scene
  opts.onStep?.('segments');
  const lens = streamDurations(tl);
  const segFiles: string[] = [];
  for (const [i, job] of jobs.entries()) {
    const seg = join(work, `seg-${String(i).padStart(3, '0')}.mp4`);
    const dur = lens[i] as number;
    const frames = Math.round(dur * fps);
    const enc = segmentEncodeArgs({ fps, frames, out: seg, threads });
    const nv = segmentEncodeArgs({ fps, frames, out: seg, threads, encoder: 'nvenc' });
    if (job.clip) {
      const b = clipBox(orient);
      const fit = fitClip(dur, job.clip.to - job.clip.from);
      const input = [
        '-loop',
        '1',
        '-framerate',
        String(fps),
        '-i',
        job.png.out,
        '-ss',
        job.clip.from.toFixed(3),
        '-t',
        fit.take.toFixed(3),
        '-i',
        job.clip.file,
        '-filter_complex',
        `[1:v]setpts=(PTS-STARTPTS)/${fit.speed.toFixed(4)},fps=${fps},scale=${b.w}:${b.h}:force_original_aspect_ratio=decrease,pad=${b.w}:${b.h}:(ow-iw)/2:(oh-ih)/2:black,tpad=stop_mode=clone:stop_duration=${(fit.freeze + 2).toFixed(3)}[c];[0:v][c]overlay=${b.x}:${b.y}:shortest=0,format=yuv420p[v]`,
        '-map',
        '[v]',
        '-t',
        dur.toFixed(3),
      ];
      await encode([...input, ...enc], [...input, ...nv]);
    } else {
      const input = [
        '-i',
        job.png.out,
        '-vf',
        `scale=${width * 2}:${height * 2}:flags=lanczos,zoompan=z='1+0.05*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps},format=yuv420p`,
      ];
      await encode([...input, ...enc], [...input, ...nv]);
    }
    segFiles.push(seg);
  }
  log(`${segFiles.length} segments encoded`);

  // 5. captions
  const captionCues = tl.cues.map((c) => ({ start: c.start, end: c.end, text: c.text }));
  const vttFile = join(out, 'captions.vtt');
  const srtFile = join(out, 'captions.srt');
  writeFileSync(vttFile, vtt(captionCues));
  writeFileSync(srtFile, srt(captionCues));
  if (short)
    writeFileSync(
      join(work, 'burn.ass'),
      ass(
        captionCues.flatMap((c) => chunkCaption(c)),
        width,
        height,
      ),
    );

  // 6. cross fade, mix, encode
  const final = join(out, short ? 'short.mp4' : 'video.mp4');
  const offs = xfadeOffsets(tl);
  const parts: string[] = [];
  let last = '[0:v]';
  offs.forEach((o, i) => {
    const label = `[x${i}]`;
    parts.push(
      `${last}[${i + 1}:v]xfade=transition=fade:duration=${XFADE_SECONDS}:offset=${o.toFixed(3)}${label}`,
    );
    last = label;
  });
  parts.push(`${last}${short ? 'ass=burn.ass,' : ''}format=yuv420p[vout]`);
  const finalOpts = {
    segments: segFiles,
    audio,
    filter: parts.join(';'),
    crf: opts.crf ?? 20,
    fps,
    seconds: tl.total,
    out: final,
    threads,
  };
  opts.onStep?.('encode');
  await encode(encodeArgs(finalOpts), encodeArgs({ ...finalOpts, encoder: 'nvenc' }), work);
  const durationSeconds = await probeDurationAsync(final, ff);
  const bytes = statSync(final).size;
  log(`encoded ${final}: ${durationSeconds.toFixed(1)}s, ${(bytes / 1e6).toFixed(1)} MB`);

  // 7. description, script, log
  opts.onStep?.('finish');
  const descriptionText = buildDescription(script, tl.chapters, durationSeconds);
  const descFile = join(out, 'description.txt');
  writeFileSync(descFile, descriptionText);
  const scriptFile = join(out, 'script.json');
  writeFileSync(scriptFile, `${JSON.stringify(script, null, 2)}\n`);
  const logFile = join(out, 'render.log');
  const renderSeconds = (Date.now() - started) / 1000;
  log(`done in ${renderSeconds.toFixed(1)}s`);
  writeFileSync(logFile, `${lines.join('\n')}\n`);
  if (!opts.keepWork && !opts.workDir) rmSync(work, { recursive: true, force: true });
  return {
    artifacts: {
      video: final,
      captionsVtt: vttFile,
      captionsSrt: srtFile,
      thumb: thumbPath,
      script: scriptFile,
      description: descFile,
      log: logFile,
    },
    descriptionText,
    durationSeconds,
    bytes,
    width,
    height,
    timeline: tl,
    voice,
    renderSeconds,
    encoder: session.used,
  };
}
