import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

    const wav = join(dir, 'fixture.wav');
    writeSilentWav(wav, 1);
    /**
     * A fake `kokoro-say.py --serve`: logs its pid and each request to $FAKE_KOKORO_LOG, burns $FAKE_KOKORO_MS of CPU per
     * request, copies the fixture WAV to `out` and replies; replies ok:false for the text $FAKE_KOKORO_FAIL and exits 7
     * without a reply for $FAKE_KOKORO_DIE. Exits at the end of stdin.
     */
    const fakeKokoro = join(dir, 'fake-kokoro.mjs');
    writeFileSync(
      fakeKokoro,
      `import { appendFileSync, copyFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = (s) => appendFileSync(process.env.FAKE_KOKORO_LOG, s + '\\n');
if (!process.argv.includes('--serve')) process.exit(2);
log('spawn ' + process.pid);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  log('req ' + req.text);
  const e = Date.now() + Number(process.env.FAKE_KOKORO_MS ?? 0);
  while (Date.now() < e);
  if (req.text === process.env.FAKE_KOKORO_DIE) process.exit(7);
  if (req.text === process.env.FAKE_KOKORO_FAIL) {
    process.stderr.write('Traceback: cannot speak\\n');
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: 'Traceback: cannot speak' }) + '\\n');
    continue;
  }
  copyFileSync(${JSON.stringify(wav)}, req.out);
  process.stdout.write('library noise\\n' + JSON.stringify({ id: req.id, ok: true }) + '\\n');
}
`,
    );
    // the fake "python": exec keeps the pid, so the logged pid is the child speakAsync started
    const py = join(dir, 'fake-python');
    writeFileSync(py, `#!/bin/sh\nexec "${process.execPath}" "${fakeKokoro}" "$@"\n`);
    chmodSync(py, 0o755);

    /** A fresh voice module with an empty cache and the fake Kokoro; `log()` reads the fake's log lines. */
    async function setup(env: Record<string, string> = {}) {
      const home = mkdtempSync(join(tmpdir(), 'voice-home-'));
      mkdirSync(join(home, 'kokoro'));
      writeFileSync(join(home, 'kokoro/kokoro-v1.0.onnx'), '');
      writeFileSync(join(home, 'kokoro/voices-v1.0.bin'), '');
      const logFile = join(home, 'fake.log');
      writeFileSync(logFile, '');
      process.env.AOM_VIDEO_HOME = home;
      process.env.AOM_KOKORO_PYTHON = py;
      process.env.FAKE_KOKORO_LOG = logFile;
      delete process.env.AOM_VIDEO_TTS;
      Object.assign(process.env, env);
      vi.resetModules();
      const voice = await import('../src/voice.ts');
      // the class of the freshly loaded module graph (resetModules gives a new one)
      const { ProcessError } = await import('../src/process.ts');
      const log = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      const pids = () =>
        log()
          .filter((l) => l.startsWith('spawn '))
          .map((l) => Number(l.slice(6)));
      return { voice, log, pids, ProcessError };
    }

    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    };

    const cues = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `c${i}`, text: `Cue number ${i}` }));

    it('speaks the cues one after another without blocking', async () => {
      const { voice, log } = await setup({ FAKE_KOKORO_MS: '700' });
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
      expect(log()).toEqual([expect.stringMatching(/^spawn \d+$/), 'req First cue', 'req Second cue']);
    });

    it('speaks every uncached cue through one process and stops it afterwards', async () => {
      const { voice, log, pids } = await setup();
      const spoken = await voice.speakAsync(cues(16));
      expect(spoken).toHaveLength(16);
      expect(pids()).toHaveLength(1);
      expect(log().filter((l) => l.startsWith('req '))).toHaveLength(16);
      expect(isAlive(pids()[0] as number)).toBe(false);
    });

    it('starts no process when every cue is cached, and sends only the uncached ones', async () => {
      const { voice, log } = await setup();
      await voice.speakAsync(cues(3));
      const before = log().length;
      const again = await voice.speakAsync(cues(3));
      expect(again.map((s) => s.id)).toEqual(['c0', 'c1', 'c2']);
      expect(log()).toHaveLength(before);
      await voice.speakAsync([...cues(3), { id: 'new', text: 'A new cue' }]);
      expect(log().slice(before)).toEqual([expect.stringMatching(/^spawn \d+$/), 'req A new cue']);
    });

    it('a cue Kokoro cannot speak fails with the same ProcessError, and the process is stopped', async () => {
      const { voice, log, pids, ProcessError } = await setup({ FAKE_KOKORO_FAIL: 'Second cue' });
      const e = await voice
        .speakAsync([
          { id: 'a', text: 'First cue' },
          { id: 'b', text: 'Second cue' },
          { id: 'c', text: 'Third cue' },
        ])
        .catch((x) => x);
      expect(e).toBeInstanceOf(ProcessError);
      expect(e.code).toBe(1);
      expect(e.signal).toBeNull();
      expect(e.message).toBe(`${basename(py)} exited 1`);
      expect(e.stderr).toContain('cannot speak');
      expect(log().filter((l) => l.startsWith('req '))).toEqual(['req First cue', 'req Second cue']);
      expect(pids()).toHaveLength(1);
      expect(isAlive(pids()[0] as number)).toBe(false);
    });

    it('a process that exits mid-cue fails that cue with a clear error and does not hang', async () => {
      const { voice, pids, ProcessError } = await setup({ FAKE_KOKORO_DIE: 'Second cue' });
      const e = await voice
        .speakAsync([
          { id: 'a', text: 'First cue' },
          { id: 'b', text: 'Second cue' },
          { id: 'c', text: 'Third cue' },
        ])
        .catch((x) => x);
      expect(e).toBeInstanceOf(ProcessError);
      expect(e.code).toBe(7);
      expect(e.message).toBe(`${basename(py)} exited 7`);
      expect(isAlive(pids()[0] as number)).toBe(false);
    });

    it('a Kokoro binary that cannot be started rejects with the spawn error and does not hang', async () => {
      // it exists (voiceAvailable passes) but is not executable
      const notExecutable = join(dir, 'not-executable');
      writeFileSync(notExecutable, '');
      const { voice } = await setup({ AOM_KOKORO_PYTHON: notExecutable });
      await expect(voice.speakAsync(cues(2))).rejects.toThrow(/EACCES/);
    });
  });
});
