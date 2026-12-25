import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphScope } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GraphLoadError,
  type IndexHandle,
  type IndexLoader,
  inProcessIndexLoader,
} from '../src/graph/index-host.ts';
import { indexRepository } from '../src/graph/indexer.ts';
import { GraphService } from '../src/graph/service.ts';
import { manifestPath } from '../src/graph/store.ts';
import { FIXTURE_FILES, makeGraphRepo } from './graph-fixtures.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * Stale-while-reload, supersede, failure and the two-index bound of GraphService's query indexes, through the in-process
 * loader seam (the real worker is in graph-index-offthread.test.ts).
 */

const scope: GraphScope = { vaultId: 'v1', folder: 'projects/toy', arm: 'on' };

interface Call {
  graphDir: string;
  signal: AbortSignal;
  release: () => void;
  settled: boolean;
}

/** A loader that holds each load until the test releases it; it counts live indexes (loaded − closed) and loads in flight. */
function gatedLoader(opts: { auto?: boolean } = {}) {
  const calls: Call[] = [];
  const stats = { live: 0, maxLive: 0, inFlight: 0, maxInFlight: 0, closed: [] as number[] };
  let gen = 0;
  const loader: IndexLoader = (graphDir, cacheDir, { signal }) => {
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    return new Promise<IndexHandle | null>((resolve, reject) => {
      const call: Call = { graphDir, signal, settled: false, release: () => undefined };
      calls.push(call);
      const done = () => {
        call.settled = true;
        stats.inFlight--;
      };
      // like the worker loader: an aborted load ends (its worker terminated) and rejects
      signal.addEventListener(
        'abort',
        () => {
          if (call.settled) return;
          done();
          reject(new GraphLoadError('the load was superseded'));
        },
        { once: true },
      );
      call.release = () => {
        if (call.settled) return;
        done();
        inProcessIndexLoader(graphDir, cacheDir, { signal: new AbortController().signal }).then((h) => {
          if (!h) return resolve(null);
          const id = ++gen;
          stats.live++;
          stats.maxLive = Math.max(stats.maxLive, stats.live);
          resolve({
            ...h,
            ask: h.ask.bind(h),
            onDeath: h.onDeath.bind(h),
            async close() {
              stats.live--;
              stats.closed.push(id);
              await h.close();
            },
          });
        }, reject);
      };
      if (opts.auto) call.release();
    });
  };
  return { loader, calls, stats };
}

const services: GraphService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
});

async function world(indexLoader: IndexLoader) {
  const out = tmp('aom-graph-reload-');
  const vaultDir = join(out, 'vault');
  const logs: string[] = [];
  const svc = new GraphService({
    paths: { graphCache: join(out, 'cache') } as never,
    vaults: { vault: () => ({ vaultId: 'v1', storage: 'local' }), dir: () => vaultDir } as never,
    findRepo: async () => undefined,
    version: 't',
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    indexLoader,
  });
  services.push(svc);
  const graphDir = svc.graphDir(vaultDir, 'projects/toy');
  let version = 0;
  /** Writes the graph of the fixture plus `extra` files; every version gets a manifest key of its own. */
  const write = async (extra: Record<string, string> = {}) => {
    const fx = makeGraphRepo({ ...FIXTURE_FILES, ...extra });
    await indexRepository({
      repoPath: fx.repo,
      repoKey: fx.repoKey,
      repoName: 'fixture',
      graphDir,
      cacheDir: svc.cacheDir,
      indexerVersion: 't',
    });
    version++;
    const t = new Date(Date.UTC(2026, 11, 25, 8, 0, version));
    utimesSync(manifestPath(graphDir), t, t);
  };
  return { svc, graphDir, logs, write };
}

const explain = async (svc: GraphService, node: string) =>
  ((await svc.rpc('graph.explain', { node }, scope)) as { result?: { text: string } }).result?.text ?? '';

const flush = () => new Promise((r) => setTimeout(r, 20));

describe('GraphService query indexes: stale-while-reload', () => {
  it('a query during a held-back reload gets the old index; once released, the new one, and the old index is closed', async () => {
    const g = gatedLoader();
    const { svc, write } = await world(g.loader);
    await write();
    const cold = explain(svc, 'extra');
    await flush();
    expect(g.calls).toHaveLength(1);
    g.calls[0]?.release();
    const a = await cold;
    expect(a).toContain('code graph');
    expect(a).not.toContain('extra.py');

    await write({ 'py/app/extra.py': 'def extra():\n    return 1\n' });
    // the reload is held: the answer is the old index's, at once
    expect(await explain(svc, 'extra')).toBe(a);
    expect(g.calls).toHaveLength(2);
    expect(await explain(svc, 'extra')).toBe(a);
    expect(g.calls).toHaveLength(2); // the same key loads once

    g.calls[1]?.release();
    await flush();
    const b = await explain(svc, 'extra');
    expect(b).toContain('extra.py');
    expect(g.stats.closed).toEqual([1]);
    expect(g.stats.live).toBe(1);
  });

  it('the first query of a never-loaded graph waits for the load and answers it', async () => {
    const g = gatedLoader();
    const { svc, write } = await world(g.loader);
    await write();
    let answered = false;
    const p = svc.rpc('graph.explain', { node: 'Ledger.add' }, scope).then((r) => {
      answered = true;
      return r;
    });
    await flush();
    expect(answered).toBe(false);
    // the main thread is free meanwhile: a timer runs
    expect(await new Promise((r) => setTimeout(() => r('tick'), 1))).toBe('tick');
    g.calls[0]?.release();
    expect(await p).toMatchObject({ ok: true });
    expect(((await p).result as { text: string }).text).toContain('Ledger.add');
  });

  it('a job that rewrote a loaded graph starts its reload at once (refresh); a graph never loaded is not preloaded', async () => {
    const g = gatedLoader({ auto: true });
    const { svc, write, graphDir } = await world(g.loader);
    await write();
    svc.refresh(graphDir);
    expect(g.calls).toHaveLength(0);
    await explain(svc, 'use');
    expect(g.calls).toHaveLength(1);
    await write({ 'py/app/extra.py': 'def extra():\n    return 1\n' });
    svc.refresh(graphDir);
    expect(g.calls).toHaveLength(2);
    await flush();
    expect(await explain(svc, 'extra')).toContain('extra.py');
    expect(g.calls).toHaveLength(2);
  });
});

describe('GraphService query indexes: at most two per graph, one build at a time', () => {
  it('a second update during a load supersedes it before the next build starts; never more than two indexes', async () => {
    const g = gatedLoader();
    const { svc, write } = await world(g.loader);
    await write();
    const first = explain(svc, 'use');
    await flush();
    g.calls[0]?.release();
    await first;

    await write({ 'py/app/v2.py': 'def v2():\n    return 1\n' });
    await explain(svc, 'v2'); // starts the v2 load (held), answered from v1
    expect(g.calls).toHaveLength(2);
    await write({ 'py/app/v3.py': 'def v3():\n    return 1\n' });
    const stale = await explain(svc, 'v3'); // supersedes v2, answered from v1
    expect(stale).not.toContain('v3.py');
    await flush();
    expect(g.calls[1]?.signal.aborted).toBe(true);
    expect(g.calls).toHaveLength(3);
    expect(g.stats.maxInFlight).toBe(1);
    expect(g.stats.maxLive).toBeLessThanOrEqual(2);

    g.calls[2]?.release();
    await flush();
    expect(await explain(svc, 'v3')).toContain('v3.py');
    expect(g.stats.live).toBe(1);
    expect(g.stats.maxLive).toBeLessThanOrEqual(2);
    expect(g.stats.maxInFlight).toBe(1);
  });
});

describe('GraphService query indexes: a failed load', () => {
  it('a corrupt manifest keeps the last good index, is logged once, and the repaired graph loads on the next query', async () => {
    const { svc, write, graphDir, logs } = await world(inProcessIndexLoader);
    await write();
    const a = await explain(svc, 'use');
    expect(a).toContain('use');

    writeFileSync(manifestPath(graphDir), '{ not json');
    expect(await explain(svc, 'use')).toBe(a);
    await flush();
    expect(await explain(svc, 'use')).toBe(a);
    expect(logs.filter((l) => l.includes('has no readable manifest; the previous graph stays'))).toHaveLength(
      1,
    );

    await write({ 'py/app/extra.py': 'def extra():\n    return 1\n' });
    await explain(svc, 'extra');
    await flush();
    expect(await explain(svc, 'extra')).toContain('extra.py');
  });

  it('a shard that cannot be read keeps the last good index and logs the failure; nothing throws', async () => {
    const { svc, write, graphDir, logs } = await world(inProcessIndexLoader);
    await write();
    const a = await explain(svc, 'use');
    await write({ 'py/app/extra.py': 'def extra():\n    return 1\n' });
    const repos = join(graphDir, 'repos');
    const rk = readdirSync(repos)[0] as string;
    const shard = readdirSync(join(repos, rk)).find((f) => f.endsWith('.jsonl')) as string;
    rmSync(join(repos, rk, shard));
    mkdirSync(join(repos, rk, shard)); // readFileSync of a directory throws
    expect(await explain(svc, 'use')).toBe(a);
    await flush();
    expect(await explain(svc, 'use')).toBe(a);
    expect(
      logs.filter((l) => /graph of projects\/toy could not be loaded; the previous graph stays/.test(l)),
    ).toHaveLength(1);
  });

  it('a cold load that fails answers "not available" and logs; the manifest gone keeps a loaded index', async () => {
    const { svc, write, graphDir, logs } = await world(inProcessIndexLoader);
    expect(await svc.rpc('graph.query', { text: 'ledger' }, scope)).toMatchObject({
      ok: false,
      error: expect.stringContaining('not available on this workstation yet'),
    });
    await write();
    const a = await explain(svc, 'use');
    rmSync(manifestPath(graphDir));
    expect(await explain(svc, 'use')).toBe(a);
    expect(logs).toEqual([]);
  });

  it('an index that went away is loaded again on the next query (one retry inside the same query)', async () => {
    let made = 0;
    const deaths: Array<() => void> = [];
    const loader: IndexLoader = async (dir, cache, opts) => {
      const h = await inProcessIndexLoader(dir, cache, opts);
      if (!h) return null;
      made++;
      let dead = false;
      const cbs: Array<(r: string) => void> = [];
      deaths.push(() => {
        dead = true;
        for (const cb of cbs) cb('killed');
      });
      return {
        nodes: h.nodes,
        ask: (req) => (dead ? Promise.reject(new GraphLoadError('the index worker ended')) : h.ask(req)),
        close: () => h.close(),
        onDeath: (cb) => {
          cbs.push(cb);
        },
      };
    };
    const { svc, write, logs } = await world(loader);
    await write();
    const a = await explain(svc, 'use');
    expect(made).toBe(1);
    deaths[0]?.();
    expect(await explain(svc, 'use')).toBe(a);
    expect(made).toBe(2);
    expect(logs.join('\n')).toMatch(/the index went away \(killed\)/);
  });
});
