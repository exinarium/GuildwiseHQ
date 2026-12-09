import { describe, expect, it } from 'vitest';
import { REELS_COPY, reelsCopyArgs, reelsCopyVideoKbps } from '../src/reels-copy.ts';

const base = { src: 'in.mp4', dest: 'out.tmp', videoKbps: 1400, durationS: 50, width: 1080, height: 1920 };
const pair = (a: string[], k: string) => a[a.indexOf(k) + 1];

describe('reelsCopyArgs', () => {
  const a = reelsCopyArgs(base);
  it('encodes H.264 High 4.0 yuv420p at 30 fps CFR', () => {
    expect(pair(a, '-c:v')).toBe('libx264');
    expect(pair(a, '-profile:v')).toBe('high');
    expect(pair(a, '-level:v')).toBe('4.0');
    expect(pair(a, '-pix_fmt')).toBe('yuv420p');
    expect(pair(a, '-r')).toBe('30');
    expect(pair(a, '-fps_mode')).toBe('cfr');
    expect(pair(a, '-b:v')).toBe('1400k');
  });
  it('uses a closed 60-frame GOP and no B-frames, in one x264-params string', () => {
    expect(pair(a, '-g')).toBe('60');
    expect(pair(a, '-bf')).toBe('0');
    expect(pair(a, '-flags')).toBe('+cgop');
    expect(a.filter((x) => x === '-x264-params')).toHaveLength(1);
    expect(pair(a, '-x264-params')).toContain('keyint=60:min-keyint=60:scenecut=0:bframes=0:open-gop=0');
  });
  it('tags bt709', () => {
    expect(pair(a, '-color_primaries')).toBe('bt709');
    expect(pair(a, '-color_trc')).toBe('bt709');
    expect(pair(a, '-colorspace')).toBe('bt709');
  });
  it('writes AAC LC 48 kHz stereo 128k, cut to the video length, faststart, as mp4', () => {
    expect(pair(a, '-c:a')).toBe('aac');
    expect(pair(a, '-profile:a')).toBe('aac_low');
    expect(pair(a, '-b:a')).toBe('128k');
    expect(pair(a, '-ar')).toBe('48000');
    expect(pair(a, '-ac')).toBe('2');
    expect(pair(a, '-t')).toBe('50.000');
    expect(pair(a, '-movflags')).toBe('+faststart');
    expect(pair(a, '-f')).toBe('mp4');
    expect(a.at(-1)).toBe('out.tmp');
  });
  it('uses no filter the publisher build lacks, and scales only above the box', () => {
    expect(a).not.toContain('-vf');
    expect(a.join(' ')).not.toMatch(/\b(fps|apad|trim|atrim|setparams)\b=/);
    const big = reelsCopyArgs({ ...base, width: 2160, height: 3840 });
    expect(pair(big, '-vf')).toMatch(/^scale=1080:1920:/);
    const wide = reelsCopyArgs({ ...base, width: 3840, height: 2160 });
    expect(pair(wide, '-vf')).toMatch(/^scale=1920:1080:/);
  });
});

describe('reelsCopyVideoKbps', () => {
  it('keeps the file under 10 MB for typical short lengths', () => {
    expect(REELS_COPY.maxBytes).toBe(10_000_000);
    for (const d of [30, 49.8, 51.4, 60, 90]) {
      const k = reelsCopyVideoKbps(d);
      const bytes = ((k + REELS_COPY.audioKbps) * 1000 * d * (1 + REELS_COPY.overhead)) / 8;
      expect(bytes).toBeLessThan(10_000_000);
    }
  });
  it('is about 1.25 Mbit/s for a 51 s short and respects the floor and the cap', () => {
    expect(reelsCopyVideoKbps(51.4)).toBeGreaterThan(1150);
    expect(reelsCopyVideoKbps(51.4)).toBeLessThan(1350);
    expect(reelsCopyVideoKbps(60)).toBeLessThan(1100);
    expect(reelsCopyVideoKbps(100_000)).toBe(REELS_COPY.minVideoKbps);
    expect(reelsCopyVideoKbps(1)).toBe(REELS_COPY.maxVideoKbps);
  });
});
