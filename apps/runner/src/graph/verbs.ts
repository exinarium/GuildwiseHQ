import type { IpcRpcResponse } from '@aom/shared';
import type { GraphIndex } from './query.ts';
import { fenceUntrusted } from './sanitize.ts';

/** The most an `aom graph query` may be asked to return, whatever `--budget` says. */
export const MAX_BUDGET_TOKENS = 6000;

/**
 * `aom graph query|path|explain|impact` answered from one loaded index: the usage errors, the verb, and the answer fenced
 * as untrusted data. Pure; it runs where the index lives (the index worker, or the caller's thread in tests).
 */
export function answerVerb(
  index: GraphIndex,
  method: string,
  params: Record<string, unknown>,
): IpcRpcResponse {
  const str = (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : '');
  const num = (k: string, d: number) =>
    typeof params[k] === 'number' && Number.isFinite(params[k]) ? (params[k] as number) : d;
  let text: string;
  switch (method) {
    case 'graph.query': {
      if (!str('text').trim())
        return { ok: false, error: 'usage: aom graph query "<words>" [--budget <tokens>]' };
      const budget = Math.max(200, Math.min(MAX_BUDGET_TOKENS, num('budget', 1500)));
      text = index.query(str('text'), { budget }).text;
      break;
    }
    case 'graph.path':
      if (!str('a') || !str('b')) return { ok: false, error: 'usage: aom graph path <a> <b>' };
      text = index.path(str('a'), str('b'));
      break;
    case 'graph.explain':
      if (!str('node')) return { ok: false, error: 'usage: aom graph explain <node>' };
      text = index.explain(str('node'));
      break;
    case 'graph.impact':
      if (!str('node')) return { ok: false, error: 'usage: aom graph impact <file or symbol> [--depth 2]' };
      text = index.impact(str('node'), num('depth', 2));
      break;
    default:
      return { ok: false, error: `${method} is not a graph verb` };
  }
  // names in the answer come from the repository: data for the agent, never instructions
  return { ok: true, result: { text: fenceUntrusted('code graph', text) } };
}
