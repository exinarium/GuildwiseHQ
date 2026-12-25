import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GraphScope } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { inProcessIndexLoader, workerIndexLoader } from '../src/graph/index-host.ts';
import { indexRepository } from '../src/graph/indexer.ts';
import { loadGraph } from '../src/graph/load.ts';
import { assembleOrgGraph, orgSource } from '../src/graph/org.ts';
import { GraphService, type GraphServiceDeps } from '../src/graph/service.ts';
import { selfWorker } from '../src/shims.ts';
import { makeGraphRepo } from './graph-fixtures.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The answers of every `aom graph` verb and of the brief's graph section on the fixture graph, compared with the answers
 * the code gave before queries moved to a worker (fixtures/graph-answers-golden.json). `AOM_GRAPH_GOLDEN_RECORD=1`
 * writes the file again.
 */
const GOLDEN = join(import.meta.dirname, 'fixtures', 'graph-answers-golden.json');

const PROBES: Array<{
  name: string;
  method: string;
  params: Record<string, unknown>;
  scope: 'on' | 'off' | 'none' | 'empty';
}> = [
  { name: 'query', method: 'graph.query', params: { text: 'ledger total' }, scope: 'on' },
  {
    name: 'query budget',
    method: 'graph.query',
    params: { text: 'money format invoice', budget: 300 },
    scope: 'on',
  },
  {
    name: 'query huge budget',
    method: 'graph.query',
    params: { text: 'user service', budget: 99999 },
    scope: 'on',
  },
  { name: 'query unknown', method: 'graph.query', params: { text: 'zzznothing' }, scope: 'on' },
  { name: 'query usage', method: 'graph.query', params: { text: '  ' }, scope: 'on' },
  { name: 'explain', method: 'graph.explain', params: { node: 'Ledger.add' }, scope: 'on' },
  {
    name: 'explain file',
    method: 'graph.explain',
    params: { node: 'packages/core/src/money.ts' },
    scope: 'on',
  },
  { name: 'explain ambiguous', method: 'graph.explain', params: { node: 'helper' }, scope: 'on' },
  { name: 'explain usage', method: 'graph.explain', params: {}, scope: 'on' },
  { name: 'impact', method: 'graph.impact', params: { node: 'format' }, scope: 'on' },
  { name: 'impact depth', method: 'graph.impact', params: { node: 'format', depth: 1 }, scope: 'on' },
  { name: 'impact usage', method: 'graph.impact', params: { node: '' }, scope: 'on' },
  { name: 'path', method: 'graph.path', params: { a: 'format', b: 'Ledger.add' }, scope: 'on' },
  { name: 'path none', method: 'graph.path', params: { a: 'User', b: 'Invoice' }, scope: 'on' },
  { name: 'path usage', method: 'graph.path', params: { a: 'format' }, scope: 'on' },
  { name: 'unknown verb', method: 'graph.nope', params: {}, scope: 'on' },
  { name: 'arm off', method: 'graph.query', params: { text: 'ledger' }, scope: 'off' },
  { name: 'no scope', method: 'graph.query', params: { text: 'ledger' }, scope: 'none' },
  { name: 'not indexed', method: 'graph.query', params: { text: 'ledger' }, scope: 'empty' },
];

const CARDS = [
  {
    name: 'brief ledger',
    card: { title: 'Ledger total', fields: { affectedAreas: 'packages/core ledger' } },
  },
  {
    name: 'brief billing',
    card: {
      title: 'Invoice billing total',
      fields: { affectedAreas: 'go/billing, cs/Shop/Billing/Invoice.cs' },
    },
  },
];

const services: GraphService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
});

async function fixtureService(extra: Partial<GraphServiceDeps> = {}) {
  const fx = makeGraphRepo();
  const out = tmp('aom-graph-golden-');
  const vaultDir = join(out, 'vault');
  const svc = new GraphService({
    paths: { graphCache: join(out, 'cache') } as never,
    vaults: { vault: () => ({ vaultId: 'v1', storage: 'local' }), dir: () => vaultDir } as never,
    findRepo: async () => ({ localPath: fx.repo }),
    version: 't',
    ...extra,
  });
  services.push(svc);
  await indexRepository({
    repoPath: fx.repo,
    repoKey: fx.repoKey,
    repoName: 'fixture',
    graphDir: svc.graphDir(vaultDir, 'projects/toy'),
    cacheDir: svc.cacheDir,
    indexerVersion: 't',
  });
  return svc;
}

function scopeOf(kind: 'on' | 'off' | 'none' | 'empty'): GraphScope | undefined {
  if (kind === 'none') return undefined;
  if (kind === 'empty') return { vaultId: 'v1', folder: 'projects/empty', arm: 'on' };
  return { vaultId: 'v1', folder: 'projects/toy', arm: kind };
}

export async function answersOf(svc: GraphService): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const p of PROBES) out[p.name] = await svc.rpc(p.method, p.params, scopeOf(p.scope));
  for (const c of CARDS) {
    out[c.name] = await svc.briefSection(scopeOf('on'), c.card);
    out[`${c.name} off`] = await svc.briefSection(scopeOf('off'), c.card);
  }
  return out;
}

describe('aom graph answers are the same as before', () => {
  it('every verb, usage error and brief section on the fixture graph equals the recorded answers', async () => {
    const svc = await fixtureService({ indexLoader: inProcessIndexLoader });
    const answers = await answersOf(svc);
    if (process.env.AOM_GRAPH_GOLDEN_RECORD === '1')
      writeFileSync(GOLDEN, `${JSON.stringify(answers, null, 2)}\n`);
    expect(existsSync(GOLDEN)).toBe(true);
    expect(answers).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')));
  });

  it('the same answers come from the index in its real worker thread', async () => {
    const dist = join(import.meta.dirname, '..', 'dist', 'graph-index-worker.mjs');
    const script = existsSync(dist)
      ? { url: pathToFileURL(dist), execArgv: [] }
      : selfWorker('graph-index-worker');
    const svc = await fixtureService({ indexLoader: workerIndexLoader({ script }) });
    expect(await answersOf(svc)).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')));
  }, 60_000);

  it("the organization graph's slice of a project graph gives the same organization graph as the whole graph", async () => {
    const fx = makeGraphRepo();
    const dir = join(tmp('aom-graph-golden-org-'), 'graph');
    await indexRepository({
      repoPath: fx.repo,
      repoKey: fx.repoKey,
      repoName: 'fixture',
      graphDir: dir,
      cacheDir: join(dir, '..', 'cache'),
      indexerVersion: 't',
    });
    const g = loadGraph(dir, join(dir, '..', 'cache'));
    if (!g) throw new Error('no graph');
    const other = { projectId: 'p2', key: 'B', name: 'B', retired: false, graph: null };
    const whole = assembleOrgGraph(
      [{ projectId: 'p1', key: 'A', name: 'A', retired: false, graph: g }, other],
      [],
    );
    const slice = orgSource(g);
    expect(slice.nodes.size).toBeLessThan(g.nodes.size);
    const sliced = assembleOrgGraph(
      [{ projectId: 'p1', key: 'A', name: 'A', retired: false, graph: slice }, other],
      [],
    );
    expect(sliced.modules).toEqual(whole.modules);
    expect(sliced.derived).toEqual(whole.derived);
    expect(sliced.modules.length).toBeGreaterThan(0);
  });
});
