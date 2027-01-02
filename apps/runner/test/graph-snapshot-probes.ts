/**
 * The `aom graph` questions of the GuildwiseHQ snapshot (test/graph-snapshot.test.ts): the commit they are asked at, and
 * the commit before it (an update of 3 files, as after a merge).
 */
export const SNAPSHOT_COMMIT = 'dc5cb5dc2f76115fc776efc903b8962e8be5669e';
export const SNAPSHOT_PARENT = '63db22a082275a947de1358bf88e0aa4f268e039';

export const SNAPSHOT_PROBES: Array<{ method: string; params: Record<string, unknown> }> = [
  { method: 'graph.query', params: { text: 'graph update manifest', budget: 1500 } },
  { method: 'graph.query', params: { text: 'vault sync conflict', budget: 800 } },
  { method: 'graph.query', params: { text: 'merge queue working branch', budget: 1500 } },
  { method: 'graph.explain', params: { node: 'GraphService' } },
  { method: 'graph.explain', params: { node: 'indexRepository' } },
  { method: 'graph.explain', params: { node: 'apps/runner' } },
  { method: 'graph.explain', params: { node: 'FactsCache' } },
  { method: 'graph.impact', params: { node: 'readManifest', depth: 2 } },
  { method: 'graph.impact', params: { node: 'buildGraph', depth: 2 } },
  { method: 'graph.impact', params: { node: 'apps/runner/src/graph/store.ts', depth: 1 } },
  { method: 'graph.path', params: { a: 'GraphService', b: 'buildGraph' } },
];
