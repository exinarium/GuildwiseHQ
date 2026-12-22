import type { EndpointContext } from '@aom/shared';
import { type FetchLike, readCapped } from './models.ts';
import type { LocalEndpointTarget } from './store.ts';

const PROBE_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 3_000;
const PROBE_BUDGET_MS = 10_000;
const PROBE_MAX_BYTES = 256 * 1024;

export type ProbeKind = 'props' | 'ollama-ps' | 'lm-studio' | 'models';

export interface ProbeAnswer {
  probe: 'ok' | 'unknown';
  context?: EndpointContext;
}

const int = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 100_000_000 ? v : undefined;

const smallest = (xs: Array<number | undefined>): number | undefined => {
  const ok = xs.filter((x): x is number => x !== undefined);
  return ok.length ? Math.min(...ok) : undefined;
};

const arr = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];

/**
 * The context window in one server answer, or undefined. Pure. llama-server `/props`: the per-slot `n_ctx` and `total_slots`;
 * Ollama `/api/ps`: the loaded models' `context_length`; LM Studio `/api/v0/models`: `loaded_context_length`, else
 * `max_context_length`; an OpenAI-style `/models`: vLLM's `max_model_len`, else llama-server's `meta.n_ctx_train` (the model's
 * training size, labelled as such). Several models: the smallest window.
 */
export function parseContextAnswer(kind: ProbeKind, json: unknown): EndpointContext | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const j = json as Record<string, unknown>;
  switch (kind) {
    case 'props': {
      const s = j.default_generation_settings as Record<string, unknown> | undefined;
      const tokens = int(s?.n_ctx) ?? int(j.n_ctx);
      if (!tokens) return undefined;
      const slots = int(j.total_slots);
      return { tokens, source: 'llama-server', ...(slots && slots <= 1024 ? { slots } : {}) };
    }
    case 'ollama-ps': {
      const tokens = smallest(arr(j.models).map((m) => int(m.context_length)));
      return tokens ? { tokens, source: 'ollama' } : undefined;
    }
    case 'lm-studio': {
      const data = arr(j.data);
      const loaded = smallest(data.map((m) => int(m.loaded_context_length)));
      const tokens = loaded ?? smallest(data.map((m) => int(m.max_context_length)));
      return tokens ? { tokens, source: 'lm-studio' } : undefined;
    }
    case 'models': {
      const data = arr(j.data);
      const vllm = smallest(data.map((m) => int(m.max_model_len)));
      if (vllm) return { tokens: vllm, source: 'vllm' };
      const train = smallest(
        data.map((m) => int((m.meta as Record<string, unknown> | undefined)?.n_ctx_train)),
      );
      return train ? { tokens: train, source: 'model-metadata' } : undefined;
    }
  }
}

/** The requests to try, in order, all on the endpoint's own origin. */
export function probeRequests(
  target: Pick<LocalEndpointTarget, 'baseUrl' | 'scope'>,
): Array<{ kind: ProbeKind; url: string }> {
  const u = new URL(target.baseUrl);
  const origin = u.origin;
  const base = `${origin}${u.pathname.replace(/\/+$/, '')}`;
  // an OpenAI-compatible base already ends in /v1; a gateway's base has none (Claude Code adds /v1/messages)
  const models = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
  return [
    { kind: 'props', url: `${origin}/props` },
    { kind: 'ollama-ps', url: `${origin}/api/ps` },
    { kind: 'lm-studio', url: `${origin}/api/v0/models` },
    { kind: 'models', url: models },
  ];
}

/**
 * The context window of the local model endpoints (llama-server, Ollama, LM Studio, vLLM), asked of the endpoint itself from this
 * workstation. Built like the model list: cached for ten minutes, one probe per endpoint at a time, refreshed in the background,
 * never on a save or a hello path. Every failure (timeout, refusal, a body that is too large or not JSON, no field) is `unknown`.
 * The credential goes only to the endpoint's own origin and a redirect is never followed.
 */
export class ContextProbe {
  private cache = new Map<string, { at: number; answer: ProbeAnswer }>();
  private readonly inflight = new Map<string, Promise<ProbeAnswer>>();
  private generation = 0;

  constructor(private readonly deps: { fetch?: FetchLike; now?: () => number } = {}) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  invalidate(): void {
    this.generation++;
    this.cache.clear();
    this.inflight.clear();
  }

  /** What is known about an endpoint: `pending` before its first answer. */
  peek(endpoint: string): { answer: ProbeAnswer | { probe: 'pending' }; fresh: boolean } {
    const hit = this.cache.get(endpoint);
    return hit
      ? { answer: hit.answer, fresh: this.now() - hit.at < PROBE_TTL_MS }
      : { answer: { probe: 'pending' }, fresh: false };
  }

  refresh(target: LocalEndpointTarget): Promise<ProbeAnswer> {
    const running = this.inflight.get(target.endpoint);
    if (running) return running;
    const p = this.run(target).finally(() => {
      if (this.inflight.get(target.endpoint) === p) this.inflight.delete(target.endpoint);
    });
    this.inflight.set(target.endpoint, p);
    return p;
  }

  private async run(target: LocalEndpointTarget): Promise<ProbeAnswer> {
    const gen = this.generation;
    const f = this.deps.fetch ?? ((url, init) => fetch(url, init));
    const deadline = this.now() + PROBE_BUDGET_MS;
    let answer: ProbeAnswer = { probe: 'unknown' };
    let requests: Array<{ kind: ProbeKind; url: string }> = [];
    try {
      requests = probeRequests(target);
    } catch {
      requests = [];
    }
    for (const r of requests) {
      if (this.now() >= deadline) break;
      try {
        const res = await f(r.url, {
          headers: target.headers,
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const text = await readCapped(res, PROBE_MAX_BYTES);
        if (text === undefined) continue;
        const context = parseContextAnswer(r.kind, JSON.parse(text));
        if (context) {
          answer = { probe: 'ok', context };
          break;
        }
      } catch {
        // unknown: the next request may answer; nothing is logged (the error text could carry the URL)
      }
    }
    if (gen === this.generation) this.cache.set(target.endpoint, { at: this.now(), answer });
    return answer;
  }
}
