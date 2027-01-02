import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker } from 'node:worker_threads';
import type { GraphScope } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { workerIndexLoader } from '../src/graph/index-host.ts';
import { GraphService, type GraphServiceDeps } from '../src/graph/service.ts';
import { manifestPath } from '../src/graph/store.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { selfWorker } from '../src/shims.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The query index in its real worker thread (src/graph/index-worker.ts), as the installed runner runs it: the built
 * `dist/graph-index-worker.mjs` when `pnpm build` ran, else the source through the tsx hook.
 */
const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'graph-index-worker.mjs');
const script = existsSync(dist)
  ? { url: pathToFileURL(dist), execArgv: [] }
  : selfWorker('graph-index-worker');

const scope: GraphScope = { vaultId: 'v1', folder: 'projects/big', arm: 'on' };
const RK = 'synthrepo0001';

/**
 * A made-up project graph written straight as shard files: `modules` modules of `perModule` nodes (a fifth files, the rest
 * functions), each function calling the functions among the four nodes before it and each file importing the previous file
 * (about 2.7 edges a node, the proportion of the GuildwiseHQ graph's 132,000 edges to 48,700 nodes).
 */
function writeSyntheticGraph(graphDir: string, opts: { modules: number; perModule: number; extra?: string }) {
  const dir = join(graphDir, 'repos', RK);
  mkdirSync(dir, { recursive: true });
  let nodes = 0;
  let edges = 0;
  for (let m = 0; m < opts.modules; m++) {
    const mod = `pkg${m}#module:pkg${m}`;
    const lines: string[] = [
      JSON.stringify({ t: 'h', module: mod }),
      JSON.stringify({ t: 'n', id: mod, k: 'module', n: `pkg${m}`, p: `pkg${m}` }),
    ];
    nodes++;
    for (let i = 0; i < opts.perModule; i++) {
      const k = m * opts.perModule + i;
      const file = `pkg${m}/src/f${Math.floor(k / 5)}.ts`;
      if (i % 5 === 0) {
        lines.push(JSON.stringify({ t: 'n', id: `${file}#file`, k: 'file', n: file, p: file, g: 'ts' }));
        if (k >= 5) {
          const prev = `pkg${Math.floor((k - 5) / opts.perModule)}/src/f${Math.floor(k / 5) - 1}.ts#file`;
          lines.push(JSON.stringify({ t: 'e', f: `${file}#file`, to: prev, k: 'imports', c: 'EXTRACTED' }));
          edges++;
        }
      } else {
        const id = `${file}#fn${k}`;
        lines.push(
          JSON.stringify({ t: 'n', id, k: 'symbol', s: 'function', n: `fn${k}`, p: file, l: i, x: 1 }),
        );
        for (const back of [1, 2, 3, 4]) {
          const j = k - back;
          if (j < 0 || j % 5 === 0) continue;
          const pf = `pkg${Math.floor(j / opts.perModule)}/src/f${Math.floor(j / 5)}.ts`;
          lines.push(
            JSON.stringify({
              t: 'e',
              f: id,
              to: `${pf}#fn${j}`,
              k: 'calls',
              c: back === 1 ? 'EXTRACTED' : 'INFERRED',
            }),
          );
          edges++;
        }
      }
      nodes++;
    }
    if (opts.extra && m === 0) {
      lines.push(
        JSON.stringify({
          t: 'n',
          id: `pkg0/src/new.ts#${opts.extra}`,
          k: 'symbol',
          s: 'function',
          n: opts.extra,
          p: 'pkg0/src/new.ts',
          l: 1,
        }),
      );
      nodes++;
    }
    writeFileSync(join(dir, `m${String(m).padStart(3, '0')}.jsonl`), `${lines.join('\n')}\n`);
  }
  // the manifest last, as a job writes it; its time makes the key of this version
  writeFileSync(
    manifestPath(graphDir),
    JSON.stringify({ repos: [{ repoKey: RK, repoName: 'synth', symbolsInVault: true }] }),
  );
  return { nodes, edges };
}

let skipReason: string | null = null;
let version = 0;
const bump = (graphDir: string) => {
  version++;
  const t = new Date(Date.UTC(2026, 11, 25, 9, 0, version));
  utimesSync(manifestPath(graphDir), t, t);
};

/** Whether a worker thread starts and loads a graph here at all; else these tests skip with that reason (CI runs them). */
async function probeWorker(): Promise<string | null> {
  const dir = join(tmp('aom-graph-index-probe-'), 'graph');
  writeSyntheticGraph(dir, { modules: 1, perModule: 10 });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  try {
    const h = await workerIndexLoader({ script, timeoutMs: 20_000 })(dir, join(dir, '..', 'cache'), {
      signal: ac.signal,
    });
    if (!h) return 'the index worker found no graph in the probe';
    await h.close();
    return null;
  } catch (err) {
    return `the index worker does not start or load here: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    clearTimeout(timer);
  }
}

beforeAll(async () => {
  skipReason = await probeWorker();
  if (skipReason) console.warn(`graph-index-offthread.test.ts skipped: ${skipReason}`);
}, 30_000);

const services: GraphService[] = [];
const servers: IpcServer[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
});
afterAll(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function service(extra: Partial<GraphServiceDeps> & { onWorker?: (w: Worker) => void } = {}) {
  const out = tmp('aom-graph-index-offthread-');
  const vaultDir = join(out, 'vault');
  const logs: string[] = [];
  const { onWorker, ...rest } = extra;
  const svc = new GraphService({
    paths: { graphCache: join(out, 'cache') } as never,
    vaults: { vault: () => ({ vaultId: 'v1', storage: 'local' }), dir: () => vaultDir } as never,
    findRepo: async () => undefined,
    version: 't',
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    indexLoader: workerIndexLoader({ script, ...(onWorker ? { onWorker } : {}) }),
    ...rest,
  });
  services.push(svc);
  return { svc, logs, graphDir: svc.graphDir(vaultDir, scope.folder) };
}

/** The longest stall of this event loop while `fn` runs: the histogram's max and the largest gap of a 10 ms timer. */
async function measureStall<T>(fn: () => Promise<T>): Promise<{ result: T; maxMs: number; gapMs: number }> {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const t = performance.now();
    gap = Math.max(gap, t - last - 10);
    last = t;
  }, 10);
  try {
    const result = await fn();
    return { result, maxMs: h.max / 1e6, gapMs: gap };
  } finally {
    clearInterval(timer);
    h.disable();
  }
}

const textOf = (r: unknown) => ((r as { result?: { text?: string } }).result?.text ?? '') as string;
const BIG = { modules: 30, perModule: 1_650 };

describe('the query index lives in a worker thread (the runner stays free)', () => {
  it('a 48,000-node graph: the first query, cold and after an update, never stalls the main thread for 200 ms', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const { svc, graphDir } = service();
    const size = writeSyntheticGraph(graphDir, BIG);
    bump(graphDir);
    expect(size.nodes).toBeGreaterThanOrEqual(48_000);
    expect(size.edges).toBeGreaterThanOrEqual(120_000);

    const cold = await measureStall(() => svc.rpc('graph.explain', { node: 'fn1001' }, scope));
    expect(cold.result).toMatchObject({ ok: true });
    expect(textOf(cold.result)).toContain('fn1001');
    expect(cold.maxMs).toBeLessThan(200);
    expect(cold.gapMs).toBeLessThan(200);

    // an update: the graph is rewritten (manifest last) with one more node
    writeSyntheticGraph(graphDir, { ...BIG, extra: 'zzNewThing' });
    bump(graphDir);
    const upd = await measureStall(async () => {
      svc.refresh(graphDir);
      // answered from the old index while the new one loads
      const first = await svc.rpc('graph.explain', { node: 'zzNewThing' }, scope);
      let swapped = '';
      let polls = 0;
      while (!swapped.includes('pkg0/src/new.ts') && polls++ < 1_200) {
        await new Promise((r) => setTimeout(r, 50));
        swapped = textOf(await svc.rpc('graph.explain', { node: 'zzNewThing' }, scope));
      }
      return { first, swapped };
    });
    expect(textOf(upd.result.first)).toContain('No node matches "zzNewThing"');
    expect(upd.result.swapped).toContain('pkg0/src/new.ts');
    expect(upd.maxMs).toBeLessThan(200);
    expect(upd.gapMs).toBeLessThan(200);
    console.info(
      `index worker, ${size.nodes} nodes / ${size.edges} edges: longest main-thread stall ${cold.maxMs.toFixed(1)} ms (cold first query; timer gap ${cold.gapMs.toFixed(1)} ms), ${upd.maxMs.toFixed(1)} ms (first query after an update, until the swap; timer gap ${upd.gapMs.toFixed(1)} ms)`,
    );
  }, 180_000);

  it('the first aom graph query of a never-loaded graph waits for its load while other aom requests are answered', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const { svc, graphDir } = service();
    writeSyntheticGraph(graphDir, BIG);
    bump(graphDir);
    const ipc = new IpcServer();
    servers.push(ipc);
    await ipc.start();
    const token = ipc.registerShift({
      report: async () => ({ accepted: true, message: 'ok' }) as never,
      rpc: async (r) =>
        r.method.startsWith('graph.')
          ? svc.rpc(r.method, r.params, scope)
          : { ok: true, result: { ref: 'TOY-1', answered: 'at once' } },
    });
    const said: string[] = [];
    const aomCtx: AomContext = {
      env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
      io: { out: (s) => said.push(s), err: (s) => said.push(s) },
      fetch,
      readFile: () => '',
    };
    const order: string[] = [];
    const query = runAom(['graph', 'explain', 'fn2002'], aomCtx).then((code) => {
      order.push('graph');
      return code;
    });
    const other = runAom(['card', 'TOY-1'], aomCtx).then((code) => {
      order.push('card');
      return code;
    });
    expect(await Promise.all([query, other])).toEqual([0, 0]);
    expect(order).toEqual(['card', 'graph']);
    expect(said.join('\n')).toMatch(/at once/);
    expect(said.join('\n')).toMatch(/fn2002/);
  }, 180_000);

  it('a worker killed during a reload leaves the last good index in use, logs it, and the next query loads again', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const workers: Worker[] = [];
    let killNext = false;
    const { svc, graphDir, logs } = service({
      onWorker: (w) => {
        workers.push(w);
        if (killNext) {
          killNext = false;
          w.once('online', () => void w.terminate());
        }
      },
    });
    writeSyntheticGraph(graphDir, { modules: 4, perModule: 500 });
    bump(graphDir);
    const before = await svc.rpc('graph.explain', { node: 'fn501' }, scope);
    expect(before).toMatchObject({ ok: true });

    writeSyntheticGraph(graphDir, { modules: 4, perModule: 500, extra: 'zzAfterKill' });
    bump(graphDir);
    killNext = true;
    expect(await svc.rpc('graph.explain', { node: 'fn501' }, scope)).toEqual(before);
    const start = Date.now();
    while (
      !logs.some((l) => l.includes('could not be loaded; the previous graph stays')) &&
      Date.now() - start < 30_000
    )
      await new Promise((r) => setTimeout(r, 50));
    expect(logs.join('\n')).toMatch(
      /graph of projects\/big could not be loaded; the previous graph stays: the index worker/,
    );
    // still the old index; the next query starts a fresh load, and once it is in the new node is there
    expect(await svc.rpc('graph.explain', { node: 'fn501' }, scope)).toEqual(before);
    let text = '';
    while (!text.includes('pkg0/src/new.ts') && Date.now() - start < 60_000) {
      await new Promise((r) => setTimeout(r, 50));
      text = textOf(await svc.rpc('graph.explain', { node: 'zzAfterKill' }, scope));
    }
    expect(text).toContain('pkg0/src/new.ts');

    // the current worker dies: the next query is answered from a fresh load (restart on the next request)
    const current = workers.at(-1) as Worker;
    await current.terminate();
    const again = await svc.rpc('graph.explain', { node: 'zzAfterKill' }, scope);
    expect(textOf(again)).toContain('pkg0/src/new.ts');
    expect(logs.join('\n')).toMatch(/the index went away/);
  }, 180_000);
});
