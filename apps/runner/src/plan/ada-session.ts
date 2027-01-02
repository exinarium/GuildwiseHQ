import { mkdir, rm } from 'node:fs/promises';
import { type AgentPermissions, getBuiltinRole, type PlanFailure } from '@aom/shared';
import type { RuntimeAdapter, RuntimeSession } from '../adapters/types.ts';
import { readSession } from '../delegate/delegate.ts';
import type { RunnerPaths } from '../paths.ts';
import { sandboxEnv, sandboxFor, wipeAgent } from '../sandbox/sandbox.ts';

export interface AdaSessionDeps {
  adapters: Map<string, RuntimeAdapter>;
  paths: RunnerPaths;
  timeoutMs?: number;
}

export interface AdaSessionRequest {
  requestId: string;
  /** Prefix of the sandbox agent id (`app-draft`). */
  agentIdPrefix: string;
  /** Prefix of the stop reasons (`app_draft`). */
  stopTag: string;
  ada: { name: string; runtime: string; model: string };
  instructions: string;
  prompt: string;
  /** What the run drafts, for the messages ("an app"). */
  what: string;
  defaultTimeoutMs: number;
}

export type AdaSessionResult = { ok: true; text: string } | { ok: false; code: PlanFailure; message: string };

const fail = (code: PlanFailure, message: string): AdaSessionResult => ({ ok: false, code, message });

/** Ada's role, cut down to reading: a drafting run changes nothing and runs no commands. */
function readOnlyPermissions(): AgentPermissions {
  const role = getBuiltinRole('ceo');
  if (!role) throw new Error('the ceo role is missing');
  return { ...role.permissions, allowedTools: ['read'], mayCommit: false };
}

/**
 * One read-only model session with Ada's runtime and model, in an empty folder of its own, with no project, no git
 * token and no IPC. Returns her text or a typed failure.
 */
export async function runAdaReadOnly(
  deps: AdaSessionDeps,
  r: AdaSessionRequest,
  signal?: AbortSignal,
): Promise<AdaSessionResult> {
  const adapter = deps.adapters.get(r.ada.runtime);
  if (!adapter) return fail('runtime_unavailable', `${r.ada.runtime} is not set up on this computer`);
  const gate = adapter.accountGate?.('main');
  if (gate && gate.state !== 'ok') {
    const code: PlanFailure =
      gate.state === 'login'
        ? 'signed_out'
        : gate.state === 'limited'
          ? 'usage_limit'
          : 'runtime_unavailable';
    return fail(code, `the ${r.ada.runtime} account is not available (${gate.state})`);
  }
  if (!adapter.startChat) return fail('runtime_unavailable', `${r.ada.runtime} cannot draft ${r.what}`);

  const agentId = `${r.agentIdPrefix}-${r.requestId}`;
  const sandbox = sandboxFor(deps.paths, agentId);
  let session: RuntimeSession | undefined;
  let stop: 'timeout' | 'cancelled' | null = null;
  const timer = setTimeout(() => {
    stop = 'timeout';
    void session?.stop(`${r.stopTag}.timeout`).catch(() => undefined);
  }, deps.timeoutMs ?? r.defaultTimeoutMs);
  timer.unref?.();
  const onAbort = () => {
    stop = 'cancelled';
    void session?.stop(`${r.stopTag}.cancel`).catch(() => undefined);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const stopped = (why: 'timeout' | 'cancelled') =>
    fail(why, why === 'timeout' ? 'drafting took too long' : 'drafting was stopped');
  try {
    await Promise.all(
      [sandbox.home, sandbox.configDir, sandbox.scratch, sandbox.tmp].map((d) =>
        mkdir(d, { recursive: true }),
      ),
    );
    if (stop) return stopped(stop);
    if (adapter.instructionStyle !== 'tools') await adapter.writeInstructions(sandbox, r.instructions);
    session = await adapter.startChat({
      chatId: r.requestId,
      message: r.prompt,
      cwd: sandbox.scratch,
      sandbox,
      env: sandboxEnv(sandbox),
      readOnly: true,
      readDirs: [],
      agent: {
        agentId,
        name: r.ada.name,
        roleKey: 'ceo',
        seniority: 'senior',
        runtime: r.ada.runtime,
        model: r.ada.model,
        skills: [],
        permissions: readOnlyPermissions(),
        isDevops: false,
      },
      ...(adapter.instructionStyle === 'tools'
        ? { instructions: r.instructions }
        : { instructionsMarkdown: r.instructions }),
    });
    if (stop) void session.stop(`${r.stopTag}.${stop}`).catch(() => undefined);
    const read = await readSession(session, undefined, () => undefined);
    if (stop) return stopped(stop);
    if (read.exit.authFailed) return fail('signed_out', 'the AI sign-in on this computer has expired');
    if (read.exit.usageLimit) return fail('usage_limit', 'the AI plan has reached its limit');
    if (read.exit.code !== 0)
      return fail('model_error', read.exit.error ?? `the model exited with code ${read.exit.code}`);
    return { ok: true, text: read.text };
  } catch (err) {
    if (stop) return stopped(stop);
    return fail('error', err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await rm(sandbox.scratch, { recursive: true, force: true }).catch(() => undefined);
    await wipeAgent(deps.paths, agentId).catch(() => undefined);
  }
}
