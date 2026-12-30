import {
  APP_DRAFT_TIMEOUT_MS,
  type AppDraftPayload,
  AppDraftPayloadSchema,
  type AppDraftRunResult,
  checkAppDraft,
  type PlanFailure,
  parseAppDraftAnswer,
} from '@aom/shared';
import type { RuntimeAdapter } from '../adapters/types.ts';
import type { RunnerPaths } from '../paths.ts';
import { runAdaReadOnly } from '../plan/ada-session.ts';
import { renderAppDraftInstructions, renderAppDraftPrompt } from './instructions.ts';

const failed = (requestId: string, code: PlanFailure, message: string): AppDraftRunResult => ({
  outcome: 'failed',
  requestId,
  code,
  message: message.slice(0, 400),
});

/** Everything the owner wrote: a web hook address is kept only when it appears in these. */
const userTexts = (p: AppDraftPayload): string[] => [
  p.description,
  ...p.tweaks,
  ...p.exchanges.map((e) => e.answer),
];

/** Turns Ada's text into the run result: a checked draft, her question, or `bad_output`. Never part of a draft. */
export function appDraftResultFromText(p: AppDraftPayload, text: string): AppDraftRunResult {
  const answer = parseAppDraftAnswer(text);
  if (!answer)
    return failed(p.requestId, 'bad_output', 'the answer was not an app draft in the expected format');
  if (answer.kind === 'question') {
    const q = answer.question.trim();
    if (!q.startsWith('I need to know') || q.length > 400)
      return failed(p.requestId, 'bad_output', 'the question was not in the expected form');
    return { outcome: 'question', requestId: p.requestId, question: q };
  }
  const checked = checkAppDraft(answer.raw, p.facts, userTexts(p));
  if (!checked.ok) return failed(p.requestId, 'bad_output', checked.reason);
  return { outcome: 'draft', requestId: p.requestId, draft: checked.draft };
}

export interface AppDraftDeps {
  adapters: Map<string, RuntimeAdapter>;
  paths: RunnerPaths;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** The prompt of the one repair round: the reason the last answer was refused and the answer itself. */
export function renderAppDraftRepairPrompt(prompt: string, reason: string, lastText: string): string {
  return [
    prompt,
    '',
    '## Your last answer was refused',
    `Reason: ${reason}`,
    'Your last answer:',
    '```',
    lastText.slice(-20000),
    '```',
    'Repair it and give the whole answer again, ending with the marker line and one JSON object.',
  ].join('\n');
}

export async function runAppDraft(
  deps: AppDraftDeps,
  p: AppDraftPayload,
  signal?: AbortSignal,
): Promise<AppDraftRunResult> {
  const total = deps.timeoutMs ?? APP_DRAFT_TIMEOUT_MS;
  const startedAt = Date.now();
  const instructions = renderAppDraftInstructions();
  const basePrompt = renderAppDraftPrompt(p);
  let prompt = basePrompt;
  // Two rounds at most: the first answer and one repair with the reason. Both stay inside the one time limit.
  for (let round = 1; ; round++) {
    const left = total - (Date.now() - startedAt);
    const r = await runAdaReadOnly(
      { ...deps, timeoutMs: round === 1 ? total : left },
      {
        requestId: p.requestId,
        agentIdPrefix: 'app-draft',
        stopTag: 'app_draft',
        ada: p.ada,
        instructions,
        prompt,
        what: 'an app',
        defaultTimeoutMs: APP_DRAFT_TIMEOUT_MS,
      },
      signal,
    );
    if (!r.ok) return failed(p.requestId, r.code, r.message);
    const result = appDraftResultFromText(p, r.text);
    if (result.outcome !== 'failed') return result;
    deps.log?.(`app draft ${p.requestId}: round ${round}: ${result.message}`);
    if (result.code !== 'bad_output' || round >= 2 || total - (Date.now() - startedAt) <= 0) return result;
    prompt = renderAppDraftRepairPrompt(basePrompt, result.message, r.text);
  }
}

/** `app.draft`: one run per request id while it is live (a resent command awaits the same run). */
export class AppDraftRuns {
  private readonly runs = new Map<string, { result: Promise<AppDraftRunResult>; abort: AbortController }>();

  constructor(private readonly deps: AppDraftDeps) {}

  run(raw: unknown): Promise<AppDraftRunResult> {
    const parsed = AppDraftPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      const id = (raw as { requestId?: unknown })?.requestId;
      const requestId =
        typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : '00000000-0000-4000-8000-000000000000';
      return Promise.resolve(failed(requestId, 'error', 'the drafting request was not valid'));
    }
    const p = parsed.data;
    const live = this.runs.get(p.requestId);
    if (live) return live.result;
    const abort = new AbortController();
    const result = runAppDraft(this.deps, p, abort.signal).finally(() => this.runs.delete(p.requestId));
    this.runs.set(p.requestId, { result, abort });
    return result;
  }

  cancel(raw: unknown): { cancelled: boolean } {
    const id = (raw as { requestId?: unknown })?.requestId;
    const live = typeof id === 'string' ? this.runs.get(id) : undefined;
    live?.abort.abort();
    return { cancelled: !!live };
  }
}
