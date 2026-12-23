import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RestorePoints } from '../src/box/restore-points.ts';
import { DigestCache, rootTreeHash } from '../src/box/tree-hash.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { tmp } from './helpers.ts';

/** Restore points copy and hash tool folders without blocking the runner's event loop (heartbeats, IPC). */

const ORG = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const MiB = 1024 * 1024;
const who = (shiftId: string) => ({ orgId: ORG, shiftId, requestId: 'r1' });

const hashOf = (dir: string) => {
  const h = rootTreeHash(dir, { cache: new DigestCache(), budgetBytes: Number.POSITIVE_INFINITY, racyMs: 0 });
  return h.kind === 'ok' ? h.hash : h.kind;
};

function setup(o: { cache?: DigestCache; maxBytes?: number } = {}) {
  const root = tmp();
  const policyDir = join(root, 'policy');
  const dataDir = join(root, 'data');
  mkdirSync(policyDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  ensurePolicyKey(policyDir);
  const points = new RestorePoints({
    policyDir,
    dataDir,
    ...(o.cache ? { cache: o.cache } : {}),
    ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}),
  });
  return { root, dataDir, points };
}

/** A tool folder of `files` files of `mib` MiB each (random content, written in 1 MiB chunks). */
function bigFolder(root: string, files: number, mib: number): string {
  const tool = join(root, 'tools', 'big');
  mkdirSync(join(tool, 'lib'), { recursive: true });
  for (let i = 0; i < files; i++) {
    const fd = openSync(join(tool, 'lib', `part-${i}.bin`), 'w');
    try {
      for (let m = 0; m < mib; m++) writeSync(fd, randomBytes(MiB));
    } finally {
      closeSync(fd);
    }
  }
  writeFileSync(join(tool, 'readme'), 'v1');
  return tool;
}

/** Runs `fn` while a 10 ms timer ticks (as a heartbeat would); the number of ticks and the largest gap between them. */
async function whileTicking<T>(fn: () => Promise<T>): Promise<{ value: T; ticks: number; maxGap: number }> {
  let ticks = 0;
  let last = performance.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
  }, 10);
  try {
    const value = await fn();
    maxGap = Math.max(maxGap, performance.now() - last);
    return { value, ticks, maxGap };
  } finally {
    clearInterval(timer);
  }
}

async function recordChangeRestore(files: number, mib: number, maxGapMs: number) {
  const t = setup({ maxBytes: 4 * 1024 * MiB });
  const tool = bigFolder(t.root, files, mib);
  const recordedHash = hashOf(tool);
  const original = readFileSync(join(tool, 'lib', 'part-0.bin'));

  const rec = await whileTicking(() => t.points.record(tool, who('s1')));
  expect(rec.value.kind).toBe('recorded');
  expect(rec.ticks).toBeGreaterThan(2);
  expect(rec.maxGap).toBeLessThan(maxGapMs);

  writeFileSync(join(tool, 'lib', 'part-0.bin'), 'replaced by the run');
  writeFileSync(join(tool, 'new-file'), 'added');
  const changed = await t.points.markEnd('s1');
  expect(changed).toHaveLength(1);
  const point = t.points.list(ORG)[0];
  if (!point) throw new Error('no point');

  const res = await whileTicking(() => t.points.restore(point));
  expect(res.value).toMatchObject({ ok: true, after: recordedHash });
  expect(res.ticks).toBeGreaterThan(2);
  expect(res.maxGap).toBeLessThan(maxGapMs);
  expect(hashOf(tool)).toBe(recordedHash);
  expect(readFileSync(join(tool, 'lib', 'part-0.bin')).equals(original)).toBe(true);
  expect(existsSync(join(tool, 'new-file'))).toBe(false);
}

describe('restore points do not block the event loop', () => {
  it('a timer keeps firing while a 128 MiB tool folder is recorded and restored; the content is put back exactly', async () => {
    await recordChangeRestore(8, 16, 250);
  }, 120_000);

  // the 1 GiB folder of the acceptance; a heartbeat is due every 15 s, the gap stays far below a second
  it.skipIf(!process.env.AOM_SLOW_TESTS)(
    'a 1 GiB tool folder is recorded and restored while the timer keeps firing',
    async () => {
      await recordChangeRestore(16, 64, 1000);
    },
    600_000,
  );
});

describe('restore points after the asynchronous copy', () => {
  it('a copy that does not match its digest is not listed, and leaves no temp file', async () => {
    // the cache answers a wrong digest for one file: its copy cannot match, as when a file changes while it is copied
    class Lying extends DigestCache {
      override get(path: string, key: string): string | undefined {
        return basename(path) === 'readme' ? 'f'.repeat(64) : super.get(path, key);
      }
    }
    const t = setup({ cache: new Lying() });
    const tool = join(t.root, 'tools', 'small');
    mkdirSync(tool, { recursive: true });
    writeFileSync(join(tool, 'readme'), 'v1');
    const before = t.points.all();
    const r = await t.points.record(tool, who('s1'));
    expect(r).toEqual({ kind: 'not_recorded', reason: 'the folder changed while it was copied' });
    expect(t.points.all()).toEqual(before);
    const objects = join(t.dataDir, 'maintenance', 'restore', 'objects');
    expect(readdirSync(objects).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(readdirSync(join(t.dataDir, 'maintenance', 'restore', 'points'))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('a copy that fails is not listed and leaves no temp file', async () => {
    const t = setup();
    const tool = join(t.root, 'tools', 'small');
    mkdirSync(tool, { recursive: true });
    writeFileSync(join(tool, 'readme'), 'v1');
    const objects = join(t.dataDir, 'maintenance', 'restore', 'objects');
    mkdirSync(objects, { recursive: true });
    chmodSync(objects, 0o500);
    try {
      const r = await t.points.record(tool, who('s1'));
      expect(r.kind).toBe('not_recorded');
      expect(t.points.all()).toEqual([]);
      expect(readdirSync(objects)).toEqual([]);
    } finally {
      chmodSync(objects, 0o700);
    }
  });

  it('the swap wrapper runs once, after the tree was built; when it refuses, nothing changes', async () => {
    const t = setup();
    const tool = join(t.root, 'tools', 'small');
    mkdirSync(join(tool, 'bin'), { recursive: true });
    writeFileSync(join(tool, 'bin', 'run'), 'v1');
    await t.points.record(tool, who('s1'));
    writeFileSync(join(tool, 'bin', 'run'), 'v2');
    await t.points.markEnd('s1');
    const point = t.points.list(ORG)[0];
    if (!point) throw new Error('no point');
    const changedHash = hashOf(tool);
    const staged = () => readdirSync(dirname(tool)).filter((n) => n.startsWith('.small.restore-'));

    const calls: string[][] = [];
    const refused = await t.points.restore(point, [], () => {
      calls.push(staged());
      return null;
    });
    expect(refused).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(staged()).toEqual([]);
    expect(hashOf(tool)).toBe(changedHash);
    expect(readFileSync(join(tool, 'bin', 'run'), 'utf8')).toBe('v2');

    let swaps = 0;
    const done = await t.points.restore(point, [], (fn) => {
      swaps++;
      return fn();
    });
    expect(swaps).toBe(1);
    expect(done).toMatchObject({ ok: true, after: point.hash });
    expect(readFileSync(join(tool, 'bin', 'run'), 'utf8')).toBe('v1');
  });

  it('two records at once of folders sharing a file: both recorded, the content stored once', async () => {
    const t = setup();
    const a = join(t.root, 'tools', 'a');
    const b = join(t.root, 'tools', 'b');
    for (const d of [a, b]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'shared'), 'the same content');
    }
    writeFileSync(join(b, 'own'), 'only b');
    const [ra, rb] = await Promise.all([t.points.record(a, who('s1')), t.points.record(b, who('s2'))]);
    expect(ra.kind).toBe('recorded');
    expect(rb.kind).toBe('recorded');
    expect(t.points.all()).toHaveLength(2);
    const objects = readdirSync(join(t.dataDir, 'maintenance', 'restore', 'objects'));
    expect(objects.filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(objects).toHaveLength(2);
  });
});
