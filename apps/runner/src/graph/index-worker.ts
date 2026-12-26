import { isMainThread, parentPort } from 'node:worker_threads';
import { answer, errMessage, type IndexWorkerMessage, type IndexWorkerRequest } from './index-protocol.ts';
import { loadGraph } from './load.ts';
import { GraphIndex } from './query.ts';

/**
 * The index worker thread (started by src/graph/index-host.ts as `selfWorker('graph-index-worker')`): loads one project
 * graph, keeps exactly one `GraphIndex` and answers requests from it until it is terminated. A reload is a new worker, so
 * the old index answers while the new one is built. It must never import `git/git.ts` (test/graph-worker-imports.test.ts).
 */
let index: GraphIndex | null = null;

const port = isMainThread ? null : parentPort;
const send = (m: IndexWorkerMessage) => port?.postMessage(m);

port?.on('message', (m: IndexWorkerRequest) => {
  if (m?.type === 'load') {
    if (index) return send({ type: 'failed', message: 'this worker holds an index already' });
    try {
      const g = loadGraph(m.graphDir, m.cacheDir);
      if (!g) return send({ type: 'empty' });
      index = new GraphIndex(g);
      send({ type: 'loaded', nodes: g.nodes.size });
    } catch (err) {
      send({ type: 'failed', message: errMessage(err) });
    }
  } else if (m?.type === 'ask') {
    try {
      if (!index) throw new Error('no index is loaded');
      send({ type: 'answer', id: m.id, value: answer(index, m.req) });
    } catch (err) {
      send({ type: 'answer', id: m.id, error: errMessage(err) });
    }
  }
});
