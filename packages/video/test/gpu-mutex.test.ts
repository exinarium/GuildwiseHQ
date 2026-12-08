import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GpuLockUnavailable, hostGpuMutex, memoryGpuMutex } from '../src/index.ts';

const hasFlock = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0;

describe('memory GPU mutex', () => {
  it('a video waits while the image side holds the GPU, and gets it after the release', async () => {
    const m = memoryGpuMutex();
    const image = await m.tryAcquireImage();
    expect(image?.holder).toBe('image');
    const events: string[] = [];
    let waiting = false;
    const video = m.acquireVideo({ onWaiting: () => (waiting = true) }).then((h) => {
      events.push('video acquired');
      return h;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(waiting).toBe(true);
    expect(events).toEqual([]);
    expect(await m.videoWanted()).toBe(true);
    events.push('image released');
    await image?.release();
    const v = await video;
    expect(events).toEqual(['image released', 'video acquired']);
    await v.release();
    expect(await m.videoWanted()).toBe(false);
  });

  it('the image side gets nothing while a video holds or waits (videos always win)', async () => {
    const m = memoryGpuMutex();
    const v = await m.acquireVideo();
    expect(await m.tryAcquireImage()).toBeNull();
    await v.release();
    const i = await m.tryAcquireImage();
    expect(i).not.toBeNull();
    await i?.release();
  });

  it('tells in-process listeners when a video wants the GPU, and an abort ends the wait', async () => {
    const m = memoryGpuMutex();
    let told = 0;
    const off = m.onVideoWanted(() => told++);
    const i = await m.tryAcquireImage();
    const ac = new AbortController();
    const wait = m.acquireVideo({ signal: ac.signal });
    expect(told).toBe(1);
    ac.abort();
    await expect(wait).rejects.toThrow(/aborted/);
    expect(await m.videoWanted()).toBe(false);
    off();
    await i?.release();
  });
});

describe.skipIf(!hasFlock)('host GPU mutex (flock, two processes)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** A second process that holds `<lock>` (exclusive) or `<lock>.video` (shared) until killed. */
  function holder(file: string, mode: 'exclusive' | 'shared') {
    const child = spawn('flock', ['--close', `--${mode}`, file, 'sh', '-c', 'echo held; exec sleep 30'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const held = new Promise<void>((r) => child.stdout.on('data', () => r()));
    return { child, held };
  }

  it('a video waits while another process holds the GPU; killing the holder frees it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gpu-mutex-'));
    const lock = join(dir, 'gpu.lock');
    const m = hostGpuMutex({ lockFile: lock, log: () => {} });
    const other = holder(lock, 'exclusive');
    await other.held;
    let waiting = false;
    let acquired = 0;
    const video = m.acquireVideo({ onWaiting: () => (waiting = true) }).then((h) => {
      acquired = Date.now();
      return h;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(waiting).toBe(true);
    expect(acquired).toBe(0);
    // the waiting video already raised its flag: the image side yields
    expect(await m.videoWanted()).toBe(true);
    const killed = Date.now();
    other.child.kill('SIGKILL');
    const h = await video;
    expect(acquired).toBeGreaterThanOrEqual(killed);
    expect(await m.tryAcquireImage()).toBeNull();
    await h.release();
    const img = await m.tryAcquireImage();
    expect(img?.holder).toBe('image');
    await img?.release();
  });

  it('the image side gets nothing while a video in another process wants the GPU', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gpu-mutex-'));
    const lock = join(dir, 'gpu.lock');
    const m = hostGpuMutex({ lockFile: lock, log: () => {} });
    const intent = holder(`${lock}.video`, 'shared');
    await intent.held;
    expect(await m.videoWanted()).toBe(true);
    expect(await m.tryAcquireImage()).toBeNull();
    intent.child.kill('SIGKILL');
    await new Promise((r) => intent.child.once('exit', r));
    expect(await m.videoWanted()).toBe(false);
    const img = await m.tryAcquireImage();
    expect(img).not.toBeNull();
    // while the image side holds it, a second process cannot take the GPU
    const probe = spawnSync('flock', ['--nonblock', lock, 'true']);
    expect(probe.status).toBe(1);
    await img?.release();
    expect(spawnSync('flock', ['--nonblock', lock, 'true']).status).toBe(0);
  });

  it('refuses to build without flock', () => {
    expect(() => hostGpuMutex({ lockFile: '/tmp/x.lock', flockBin: '/nonexistent/flock', log: () => {} })).toThrow(
      GpuLockUnavailable,
    );
  });
});
