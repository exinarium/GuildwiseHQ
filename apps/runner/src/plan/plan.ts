import { mkdir, rm } from 'node:fs/promises';
import {
  type AdaPlanAnswer,
  AdaPlanAnswerSchema,
  type AgentPermissions,
  completePlan,
  completeUploadPlan,
  getBuiltinRole,
  PLAN_JSON_MARKER,
  type PlanFailure,
  PROJECT_PLAN_TIMEOUT_MS,
  type ProjectPlanPayload,
  ProjectPlanPayloadSchema,
  type ProjectPlanRunResult,
} from '@aom/shared';
import type { RuntimeAdapter, RuntimeSession } from '../adapters/types.ts';
import { readSession } from '../delegate/delegate.ts';
import type { RunnerPaths } from '../paths.ts';
import { sandboxEnv, sandboxFor, wipeAgent } from '../sandbox/sandbox.ts';
import { renderPlanInstructions, renderPlanPrompt } from './instructions.ts';

/** The last `===PLAN-JSON===` block of Ada's answer, checked. Null: missing, not JSON, or not the expected shape. */
export function parsePlanAnswer(text: string): AdaPlanAnswer | null {
  const at = text.lastIndexOf(PLAN_JSON_MARKER);
  if (at < 0) return null;
  let body = text.slice(at + PLAN_JSON_MARKER.length).trim();
  body = body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const r = AdaPlanAnswerSchema.safeParse(json);
  return r.success ? r.data : null;
}

/** Turns Ada's text into the run result: a whole plan, her question, or `bad_output`. Never part of a plan. */
export function planResultFromText(payload: ProjectPlanPayload, text: string): ProjectPlanRunResult {
  const answer = parsePlanAnswer(text);
  if (!answer)
    return failed(payload.requestId, 'bad_output', 'the answer was not a plan in the expected format');
  if (answer.kind === 'question')
    return { outcome: 'question', requestId: payload.requestId, question: answer.question };
  // A game from an upload gets only its own answer kind; any other plan kind is the wrong shape.
  const fromUpload = payload.source.kind === 'upload';
  if (fromUpload !== (answer.kind === 'upload_plan') || (fromUpload && !payload.uploadRef))
    return failed(payload.requestId, 'bad_output', 'the answer was not a plan in the expected format');
  const done =
    answer.kind === 'upload_plan'
      ? completeUploadPlan(
          answer,
          payload.facts,
          payload.uploadRef as { uploadId: string; game: number | null },
        )
      : completePlan(answer, payload.facts);
  if (!done.ok) return failed(payload.requestId, 'bad_output', `the plan was not complete: ${done.reason}`);
  return { outcome: 'plan', requestId: payload.requestId, plan: done.plan };
}

const failed = (requestId: string, code: PlanFailure, message: string): ProjectPlanRunResult => ({
  outcome: 'failed',
  requestId,
  code,
  message: message.slice(0, 400),
});

export interface PlanRunDeps {
  adapters: Map<string, RuntimeAdapter>;
  paths: RunnerPaths;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/**
 * `project.plan`: one read-only model call with Ada's runtime and model, in an empty folder of its own, with no
 * project, no git token and no IPC. Answers once per request id while it is live (a resent command awaits the same run).
 */
export class PlanRuns {
  private readonly runs = new Map<
    string,
    { result: Promise<ProjectPlanRunResult>; abort: AbortController }
  >();

  constructor(private readonly deps: PlanRunDeps) {}

  run(raw: unknown): Promise<ProjectPlanRunResult> {
    const parsed = ProjectPlanPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      const id = (raw as { requestId?: unknown })?.requestId;
      const requestId =
        typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : '00000000-0000-4000-8000-000000000000';
      return Promise.resolve(failed(requestId, 'error', 'the planning request was not valid'));
    }
    const p = parsed.data;
    const live = this.runs.get(p.requestId);
    if (live) return live.result;
    const abort = new AbortController();
    const result = runPlan(this.deps, p, abort.signal).finally(() => this.runs.delete(p.requestId));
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

export async function runPlan(
  deps: PlanRunDeps,
  p: ProjectPlanPayload,
  signal?: AbortSignal,
): Promise<ProjectPlanRunResult> {
  const adapter = deps.adapters.get(p.ada.runtime);
  if (!adapter)
    return failed(p.requestId, 'runtime_unavailable', `${p.ada.runtime} is not set up on this computer`);
  const gate = adapter.accountGate?.('main');
  if (gate && gate.state !== 'ok') {
    const code: PlanFailure =
      gate.state === 'login'
        ? 'signed_out'
        : gate.state === 'limited'
          ? 'usage_limit'
          : 'runtime_unavailable';
    return failed(p.requestId, code, `the ${p.ada.runtime} account is not available (${gate.state})`);
  }
  if (!adapter.startChat)
    return failed(p.requestId, 'runtime_unavailable', `${p.ada.runtime} cannot draft a plan`);

  const agentId = `project-plan-${p.requestId}`;
  const sandbox = sandboxFor(deps.paths, agentId);
  let session: RuntimeSession | undefined;
  let stop: 'timeout' | 'cancelled' | null = null;
  const timer = setTimeout(() => {
    stop = 'timeout';
    void session?.stop('project_plan.timeout').catch(() => undefined);
  }, deps.timeoutMs ?? PROJECT_PLAN_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => {
    stop = 'cancelled';
    void session?.stop('project_plan.cancel').catch(() => undefined);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.all(
      [sandbox.home, sandbox.configDir, sandbox.scratch, sandbox.tmp].map((d) =>
        mkdir(d, { recursive: true }),
      ),
    );
    if (stop) return stopped(p.requestId, stop);
    const instructions = renderPlanInstructions();
    if (adapter.instructionStyle !== 'tools') await adapter.writeInstructions(sandbox, instructions);
    session = await adapter.startChat({
      chatId: p.requestId,
      message: renderPlanPrompt(p),
      cwd: sandbox.scratch,
      sandbox,
      // the sandbox's own variables only: no IPC url, no shift token, no git host token
      env: sandboxEnv(sandbox),
      readOnly: true,
      readDirs: [],
      agent: {
        agentId,
        name: p.ada.name,
        roleKey: 'ceo',
        seniority: 'senior',
        runtime: p.ada.runtime,
        model: p.ada.model,
        skills: [],
        permissions: planPermissions(),
        isDevops: false,
      },
      ...(adapter.instructionStyle === 'tools' ? { instructions } : { instructionsMarkdown: instructions }),
    });
    if (stop) void session.stop(`project_plan.${stop}`).catch(() => undefined);
    const read = await readSession(session, undefined, () => undefined);
    if (stop) return stopped(p.requestId, stop);
    if (read.exit.authFailed)
      return failed(p.requestId, 'signed_out', 'the AI sign-in on this computer has expired');
    if (read.exit.usageLimit) return failed(p.requestId, 'usage_limit', 'the AI plan has reached its limit');
    if (read.exit.code !== 0)
      return failed(
        p.requestId,
        'model_error',
        read.exit.error ?? `the model exited with code ${read.exit.code}`,
      );
    const result = planResultFromText(p, read.text);
    if (result.outcome === 'failed') deps.log?.(`project plan ${p.requestId}: ${result.message}`);
    return result;
  } catch (err) {
    if (stop) return stopped(p.requestId, stop);
    return failed(p.requestId, 'error', err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await rm(sandbox.scratch, { recursive: true, force: true }).catch(() => undefined);
    await wipeAgent(deps.paths, agentId).catch(() => undefined);
  }
}

/** Ada's role, cut down to reading: a planning run changes nothing and runs no commands. */
function planPermissions(): AgentPermissions {
  const role = getBuiltinRole('ceo');
  if (!role) throw new Error('the ceo role is missing');
  return { ...role.permissions, allowedTools: ['read'], mayCommit: false };
}

const stopped = (requestId: string, why: 'timeout' | 'cancelled'): ProjectPlanRunResult =>
  failed(requestId, why, why === 'timeout' ? 'planning took too long' : 'planning was stopped');
