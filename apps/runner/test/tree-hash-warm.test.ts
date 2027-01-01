import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TREE_PIN_CACHE_FILE, TreePins } from '../src/box/tool-box.ts';
import { DigestCache, limiter, type ReadProgress, rootTreeHash, warmTree } from '../src/box/tree-hash.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(() => cleanupTmp());

/** GWP-928: the first check reads the tool folder with a bounded number of file system calls at once, and counts. */

const deferred = () => {
  let resolve!: () => void;
  const p = new Promise<void>((r) => (resolve = r));
  return { p, resolve };
};

/** A folder with nested folders, links and about 200 files; every ctime well in the past for `now`. */
function folder(): string {
  const root = join(tmp('aom-warm-'), 'tools');
  for (let d = 0; d < 10; d++) {
    const dir = join(root, `d${d}`, 'sub');
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 20; f++) writeFileSync(join(dir, `f${f}.txt`), `content ${d}/${f}\n`.repeat(f + 1));
  }
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync('../d1/sub/f1.txt', join(root, 'bin', 'link'));
  symlinkSync('missing', join(root, 'bin', 'dangling'));
  return root;
}

const later = () => Date.now() + 60_000;
const entriesOf = (c: DigestCache) =>
  [...(c as unknown as { map: Map<string, unknown> }).map.entries()].sort();

describe('limiter', () => {
  it('never runs more than n at once, runs all, and keeps a failure to its own call', async () => {
    const limit = limiter(3);
    let now = 0;
    let max = 0;
    const gates = Array.from({ length: 10 }, () => deferred());
    const runs = gates.map((g, i) =>
      limit(async () => {
        now++;
        max = Math.max(max, now);
        await g.p;
        now--;
        if (i === 4) throw new Error('four');
        return i;
      }),
    );
    const all = Promise.allSettled(runs);
    for (const g of gates) {
      await new Promise((r) => setImmediate(r));
      expect(now).toBeLessThanOrEqual(3);
      g.resolve();
    }
    const out = await all;
    expect(max).toBe(3);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(9);
    expect(out[4]).toMatchObject({ status: 'rejected' });
  });

  it('treats a limit below 1 as 1', async () => {
    const limit = limiter(0);
    let now = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        limit(async () => {
          now++;
          max = Math.max(max, now);
          await new Promise((r) => setImmediate(r));
          now--;
        }),
      ),
    );
    expect(max).toBe(1);
  });
});

describe('warmTree with bounded concurrency', () => {
  it('one at a time and eight at once fill the same cache and give the same hash', async () => {
    const root = folder();
    const one = new DigestCache();
    const eight = new DigestCache();
    await warmTree(root, one, { concurrency: 1, now: later });
    await warmTree(root, eight, { concurrency: 8, now: later });
    expect(entriesOf(eight)).toEqual(entriesOf(one));
    expect(entriesOf(one).length).toBe(201);
    const a = rootTreeHash(root, { cache: one, budgetBytes: 0 });
    const b = rootTreeHash(root, { cache: eight, budgetBytes: 0 });
    expect(a.kind).toBe('ok'); // nothing left to read: everything came from the warm cache
    expect(b).toEqual(a);
    expect(rootTreeHash(root, { cache: new DigestCache(), budgetBytes: Number.POSITIVE_INFINITY })).toEqual(
      a,
    );
  });

  it('counts the entries visited and the bytes read', async () => {
    const root = folder();
    const progress: ReadProgress = { entries: 0, bytes: 0 };
    await warmTree(root, new DigestCache(), { progress, now: later });
    // 11 top folders (d0..d9, bin), 10 sub folders, 200 files, the tool and two links
    expect(progress.entries).toBe(11 + 10 + 200 + 3);
    expect(progress.bytes).toBeGreaterThan(0);
  });

  it('kept results: a second start with an unchanged folder reads no byte and keeps the verdict', async () => {
    const policyDir = tmp('aom-warm-policy-');
    ensurePolicyKey(policyDir);
    const root = folder();
    const file = join(policyDir, TREE_PIN_CACHE_FILE);
    const first: ReadProgress = { entries: 0, bytes: 0 };
    const c1 = new DigestCache(file, policyDir);
    await warmTree(root, c1, { progress: first, now: later });
    const v1 = rootTreeHash(root, { cache: c1 });
    const second: ReadProgress = { entries: 0, bytes: 0 };
    const c2 = new DigestCache(file, policyDir); // a new process: the sealed cache from the policy folder
    await warmTree(root, c2, { progress: second });
    expect(first.bytes).toBeGreaterThan(0);
    expect(second.bytes).toBe(0);
    expect(second.entries).toBe(first.entries);
    expect(rootTreeHash(root, { cache: c2, budgetBytes: 0 })).toEqual(v1);
  });

  it('TreePins reports the progress of its reads (warm and the synchronous check)', async () => {
    const policyDir = tmp('aom-warm-pins-');
    ensurePolicyKey(policyDir);
    const root = folder();
    const pins = new TreePins(policyDir, () => {}, { racyMs: 0, memoryCache: true });
    expect(pins.progress()).toEqual({ entries: 0, bytes: 0 });
    await pins.warm(root);
    const afterWarm = pins.progress();
    expect(afterWarm.entries).toBeGreaterThan(0);
    expect(afterWarm.bytes).toBeGreaterThan(0);
    pins.status(root);
    expect(pins.progress().entries).toBeGreaterThan(afterWarm.entries);
  });

  it('one progress across every root checked one after the other (each DevOps tool folder is its own root)', async () => {
    const policyDir = tmp('aom-warm-roots-');
    ensurePolicyKey(policyDir);
    const roots = [folder(), folder(), folder()];
    const pins = new TreePins(policyDir, () => {}, { racyMs: 0, memoryCache: true });
    const seen: ReadProgress[] = [];
    for (const r of roots) {
      await pins.warm(r);
      pins.status(r);
      seen.push(pins.progress());
    }
    // the counter never starts again at a new root: it only grows, root after root
    expect(seen[1]?.entries).toBeGreaterThan(seen[0]?.entries ?? 0);
    expect(seen[2]?.entries).toBeGreaterThan(seen[1]?.entries ?? 0);
    expect(seen[2]?.bytes).toBeGreaterThan(seen[1]?.bytes ?? 0);
    expect(seen[1]?.bytes).toBeGreaterThan(seen[0]?.bytes ?? 0);
  });
});
