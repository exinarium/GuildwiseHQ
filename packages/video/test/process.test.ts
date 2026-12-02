import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EncoderSession, ProcessError, runFfmpegAsync, runProcess, writeSilentWav } from '../src/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'proc-test-'));

/** An executable that burns a CPU for `ms` and then runs `after` (shell). */
function fake(name: string, ms: number, after = ''): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    `#!/bin/sh\n"${process.execPath}" -e "const e=Date.now()+${ms};while(Date.now()<e);"\n${after}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

/** Counts the ticks of a 100 ms timer on this event loop while `work` runs. */
async function ticksDuring(work: () => Promise<unknown>): Promise<{ ticks: number; maxGap: number }> {
  let ticks = 0;
  let maxGap = 0;
  let last = Date.now();
  const t = setInterval(() => {
    const n = Date.now();
    maxGap = Math.max(maxGap, n - last);
    last = n;
    ticks++;
  }, 100);
  try {
    await work();
  } finally {
    clearInterval(t);
  }
  maxGap = Math.max(maxGap, Date.now() - last);
  return { ticks, maxGap };
}

describe('runProcess', () => {
  it('resolves with the output and keeps only a tail', async () => {
    const r = await runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], {
      stdout: 'pipe',
      tailBytes: 100,
    });
    expect(r.stdout).toBe('x'.repeat(100));
  });

  it('writes the input to stdin', async () => {
    const r = await runProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      input: 'hello',
      stdout: 'pipe',
    });
    expect(r.stdout).toBe('hello');
  });

  it('rejects with a ProcessError carrying the stderr tail', async () => {
    const e = await runProcess(process.execPath, ['-e', 'console.error("boom");process.exit(3)'], {
      stderr: 'pipe',
    }).catch((x) => x);
    expect(e).toBeInstanceOf(ProcessError);
    expect(e.code).toBe(3);
    expect(e.stderr).toContain('boom');
  });

  it('rejects when the binary does not exist', async () => {
    await expect(runProcess(join(dir, 'nope'), [])).rejects.toThrow(/ENOENT/);
  });

  it('a child that exits without reading its input rejects cleanly (EPIPE)', async () => {
    await expect(
      runProcess(process.execPath, ['-e', 'process.exit(1)'], { input: 'x'.repeat(1_000_000) }),
    ).rejects.toBeInstanceOf(ProcessError);
  });
});

describe('the event loop stays free while a CPU-bound child runs', () => {
  it('runFfmpegAsync', async () => {
    const bin = fake('ffmpeg-busy', 1500);
    const r = await ticksDuring(() => runFfmpegAsync(['-i', 'x'], { bin }));
    expect(r.ticks).toBeGreaterThanOrEqual(8);
    expect(r.maxGap).toBeLessThan(400);
  });

  it('runFfmpegAsync keeps the "ffmpeg failed: <tail>" message', async () => {
    const bin = fake('ffmpeg-fail', 0, 'echo "Cannot load libnvidia-encode.so.1" >&2\nexit 1');
    await expect(runFfmpegAsync([], { bin })).rejects.toThrow(/^ffmpeg failed: .*libnvidia-encode\.so\.1/s);
  });

  it('EncoderSession with its default runner', async () => {
    const bin = fake('ffmpeg-session', 1500);
    const s = new EncoderSession({ gpu: null, cpuBin: bin, log: () => {} });
    const r = await ticksDuring(() => s.encode(['-i', 'x'], ['-i', 'y']));
    expect(r.ticks).toBeGreaterThanOrEqual(8);
    expect(r.maxGap).toBeLessThan(400);
  });

  it('a synchronous child freezes the timer (what the render did before)', async () => {
    const { execFileSync } = await import('node:child_process');
    const bin = fake('sync-busy', 1000);
    const r = await ticksDuring(async () => {
      await Promise.resolve();
      execFileSync(bin);
    });
    expect(r.maxGap).toBeGreaterThan(900);
  });

  describe('speakAsync', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
      vi.resetModules();
    });

    it('speaks the cues one after another without blocking', async () => {
      const home = mkdtempSync(join(tmpdir(), 'voice-home-'));
      mkdirSync(join(home, 'kokoro'));
      writeFileSync(join(home, 'kokoro/kokoro-v1.0.onnx'), '');
      writeFileSync(join(home, 'kokoro/voices-v1.0.bin'), '');
      const wav = join(dir, 'fixture.wav');
      writeSilentWav(wav, 1);
      // the fake "python": burns CPU, then copies the fixture to the path after --out
      const py = join(dir, 'fake-python');
      writeFileSync(
        py,
        `#!/bin/sh\n"${process.execPath}" -e "const e=Date.now()+700;while(Date.now()<e);"\nwhile [ $# -gt 0 ]; do if [ "$1" = "--out" ]; then cp "${wav}" "$2"; fi; shift; done\n`,
      );
      chmodSync(py, 0o755);
      process.env.AOM_VIDEO_HOME = home;
      process.env.AOM_KOKORO_PYTHON = py;
      delete process.env.AOM_VIDEO_TTS;
      vi.resetModules();
      const voice = await import('../src/voice.ts');
      const seen: number[] = [];
      let spoken: Awaited<ReturnType<typeof voice.speakAsync>> = [];
      const r = await ticksDuring(async () => {
        spoken = await voice.speakAsync(
          [
            { id: 'a', text: 'First cue' },
            { id: 'b', text: 'Second cue' },
          ],
          (i) => seen.push(i),
        );
      });
      expect(r.ticks).toBeGreaterThanOrEqual(8);
      expect(r.maxGap).toBeLessThan(400);
      expect(seen).toEqual([0, 1]);
      expect(spoken.map((s) => s.id)).toEqual(['a', 'b']);
      expect(spoken[0]?.duration).toBeCloseTo(1, 1);
    });
  });
});
