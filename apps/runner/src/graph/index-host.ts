import { Worker } from 'node:worker_threads';
import { selfWorker } from '../shims.ts';
import {
  answer,
  errMessage,
  type IndexRequest,
  type IndexWorkerMessage,
  type IndexWorkerRequest,
} from './index-protocol.ts';
import { loadGraph } from './load.ts';
import { GraphIndex } from './query.ts';

export type { IndexRequest } from './index-protocol.ts';

/**
 * Where a project's query index lives (docs/investigations/GWP-686-...): one worker thread per loaded index. The main
 * thread only sends small requests and receives answer strings, so reading the graph files and building the index (one to
 * three seconds on a large project) never stops the runner's event loop.
 */

/** One loaded index: asks go to it until it is closed or dies. */
export interface IndexHandle {
  readonly nodes: number;
  /** Rejects with `GraphLoadError` when the index is gone (its worker died or it was closed). */
  ask<T>(req: IndexRequest): Promise<T>;
  /** Waits for the asks in flight (at most `CLOSE_WAIT_MS`), then releases the index. */
  close(): Promise<void>;
  /** The index went away without `close()` (its worker crashed, ran out of memory or was terminated). */
  onDeath(cb: (reason: string) => void): void;
}

/** Loads one graph dir. Null: nothing is indexed there (no readable manifest, no repositories). Rejects: the load failed. */
export type IndexLoader = (
  graphDir: string,
  cacheDir: string,
  opts: { signal: AbortSignal },
) => Promise<IndexHandle | null>;

/** A load failed, or the index an ask went to is gone. */
export class GraphLoadError extends Error {}

/** The default limit of one load: a cold load of a large project on a busy machine takes a few seconds. */
export const INDEX_LOAD_TIMEOUT_MS = 120_000;

/** How long `close()` waits for the answers in flight before it terminates the worker anyway. */
export const CLOSE_WAIT_MS = 5_000;

export interface WorkerIndexLoaderOptions {
  /** The worker entry (default `selfWorker('graph-index-worker')`; tests start the built `dist/graph-index-worker.mjs`). */
  script?: { url: URL; execArgv: string[] };
  timeoutMs?: number;
  /** Called with every worker once it is created (tests use it to terminate a worker mid-load). */
  onWorker?: (w: Worker) => void;
}

/** The production loader: each index in a worker thread of its own. */
export function workerIndexLoader(opts: WorkerIndexLoaderOptions = {}): IndexLoader {
  const timeoutMs = opts.timeoutMs ?? INDEX_LOAD_TIMEOUT_MS;
  return (graphDir, cacheDir, { signal }) => {
    const script = opts.script ?? selfWorker('graph-index-worker');
    return new Promise<IndexHandle | null>((resolve, reject) => {
      if (signal.aborted) return reject(new GraphLoadError('the load was superseded'));
      let worker: Worker;
      try {
        worker = new Worker(script.url, { execArgv: script.execArgv });
      } catch (err) {
        return reject(new GraphLoadError(`the index worker could not start: ${errMessage(err)}`));
      }
      // an idle index never keeps the process (or a test run) alive
      worker.unref();
      opts.onWorker?.(worker);
      let settled = false;
      const exited = new Promise<void>((r) => worker.once('exit', () => r()));
      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        // settles once the worker has ended, so its memory is free before a new load starts
        void worker.terminate().catch(() => undefined);
        void exited.then(() => reject(new GraphLoadError(reason)));
      };
      const onMessage = (m: IndexWorkerMessage) => {
        if (settled) return;
        if (m?.type === 'loaded') {
          settled = true;
          cleanup();
          resolve(workerHandle(worker, exited, m.nodes));
        } else if (m?.type === 'empty') {
          settled = true;
          cleanup();
          void worker.terminate().catch(() => undefined);
          void exited.then(() => resolve(null));
        } else if (m?.type === 'failed') fail(m.message);
      };
      const onError = (err: Error) => fail(`the index worker failed: ${err.message}`);
      const onExit = (code: number) => fail(`the index worker ended while loading (code ${code})`);
      const onAbort = () => fail('the load was superseded');
      const timer = setTimeout(() => fail(`the load timed out after ${timeoutMs} ms`), timeoutMs);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      worker.postMessage({ type: 'load', graphDir, cacheDir } satisfies IndexWorkerRequest);
    });
  };
}

function workerHandle(worker: Worker, exited: Promise<void>, nodes: number): IndexHandle {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const deathCbs: Array<(reason: string) => void> = [];
  let nextId = 1;
  let gone: string | null = null;
  let closing = false;
  const die = (reason: string) => {
    if (gone) return;
    gone = reason;
    for (const p of pending.values()) p.reject(new GraphLoadError(reason));
    pending.clear();
    if (!closing) for (const cb of deathCbs) cb(reason);
  };
  worker.on('message', (m: IndexWorkerMessage) => {
    if (m?.type !== 'answer') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error !== undefined) p.reject(new Error(m.error));
    else p.resolve(m.value);
  });
  worker.on('error', (err) => die(`the index worker failed: ${err.message}`));
  worker.on('exit', (code) => die(`the index worker ended (code ${code})`));
  return {
    nodes,
    ask<T>(req: IndexRequest): Promise<T> {
      if (gone || closing) return Promise.reject(new GraphLoadError(gone ?? 'the index was closed'));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        worker.postMessage({ type: 'ask', id, req } satisfies IndexWorkerRequest);
      });
    },
    async close(): Promise<void> {
      if (closing) return exited;
      closing = true;
      if (pending.size > 0 && !gone) {
        const settledAll = Promise.allSettled(
          [...pending.values()].map(
            (p) =>
              new Promise<void>((r) => {
                const { resolve, reject } = p;
                p.resolve = (v) => {
                  resolve(v);
                  r();
                };
                p.reject = (e) => {
                  reject(e);
                  r();
                };
              }),
          ),
        );
        let t: NodeJS.Timeout | undefined;
        await Promise.race([settledAll, new Promise<void>((r) => (t = setTimeout(r, CLOSE_WAIT_MS)))]);
        clearTimeout(t);
      }
      await worker.terminate().catch(() => undefined);
      await exited;
      die('the index was closed');
    },
    onDeath(cb) {
      deathCbs.push(cb);
    },
  };
}

/**
 * The test seam (like `GraphServiceDeps.runJob`): loads the graph and builds the index on the calling thread, and answers
 * with the same `answer` the worker uses. Ordinary `GraphService` tests use it; the runner never does.
 */
export const inProcessIndexLoader: IndexLoader = async (graphDir, cacheDir, { signal }) => {
  if (signal.aborted) throw new GraphLoadError('the load was superseded');
  let g: ReturnType<typeof loadGraph>;
  try {
    g = loadGraph(graphDir, cacheDir);
  } catch (err) {
    throw new GraphLoadError(errMessage(err));
  }
  if (!g) return null;
  return inProcessHandle(new GraphIndex(g));
};

/** A handle over an index on this thread (the seam's handles, and tests that build their own loader). */
export function inProcessHandle(index: GraphIndex): IndexHandle {
  let closed = false;
  return {
    nodes: index.g.nodes.size,
    async ask<T>(req: IndexRequest): Promise<T> {
      if (closed) throw new GraphLoadError('the index was closed');
      return answer(index, req) as T;
    },
    async close() {
      closed = true;
    },
    onDeath() {},
  };
}
