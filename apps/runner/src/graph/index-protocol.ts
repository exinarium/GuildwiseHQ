import { type BriefQueryInput, graphBriefSection } from './brief.ts';
import { orgSource } from './org.ts';
import type { GraphIndex } from './query.ts';
import { answerVerb } from './verbs.ts';

/**
 * What the main thread asks a loaded project index (src/graph/index-host.ts). Shared by the index worker and the in-process
 * loader, so both answer with the same code.
 */
export type IndexRequest =
  | { op: 'verb'; method: string; params: Record<string, unknown> }
  | { op: 'brief'; input: BriefQueryInput }
  | { op: 'org' };

/** Main thread → index worker. */
export type IndexWorkerRequest =
  | { type: 'load'; graphDir: string; cacheDir: string }
  | { type: 'ask'; id: number; req: IndexRequest };

/** Index worker → main thread. */
export type IndexWorkerMessage =
  | { type: 'loaded'; nodes: number }
  | { type: 'empty' }
  | { type: 'failed'; message: string }
  | { type: 'answer'; id: number; value?: unknown; error?: string };

/** One request answered from one index: an `aom graph` verb, the brief's graph section, or the organization slice. */
export function answer(index: GraphIndex, req: IndexRequest): unknown {
  switch (req.op) {
    case 'verb':
      return answerVerb(index, req.method, req.params);
    case 'brief':
      return graphBriefSection(index, req.input);
    case 'org':
      return orgSource(index.g);
  }
}

export const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
