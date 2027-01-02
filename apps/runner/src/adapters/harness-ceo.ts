import { resolve } from 'node:path';
import type { AgentPermissions } from '@aom/shared';

/**
 * The CEO's restricted profile on a harness runtime (opencode, Gemini CLI, Codex): what `buildCeoSettings` gives it on Claude
 * Code. Its shell is `aom` only (the role's stored `shell` is never given: that would be a full shell), it edits only its
 * scratch (the working folder, which must be the scratch), it gets no web tool and no extra network host. One place, so every
 * harness adapter gives the CEO the same profile.
 */
export interface HarnessCeoProfile {
  /** The permissions the adapter builds its config from: read, and edit for a shift (the box limits it to the scratch). */
  perms: AgentPermissions;
  /** No allowed domain beyond the model routes and the runner's IPC. */
  extraHosts: string[];
}

export function harnessCeoProfile(input: {
  agent: { roleKey: string; permissions: AgentPermissions };
  cwd: string;
  sandbox: { scratch: string };
  kind?: string | undefined;
  chat: boolean;
}): HarnessCeoProfile {
  assertCeoSession(input);
  if (resolve(input.cwd) !== resolve(input.sandbox.scratch))
    throw new Error(
      'runtime_role_refused: a CEO session works in its own scratch folder; this one was given another working folder, so it does not start',
    );
  return {
    perms: {
      ...input.agent.permissions,
      allowedTools: input.chat ? ['read'] : ['read', 'edit'],
      writableGlobs: null,
      browser: false,
      mayCommit: false,
    },
    extraHosts: [],
  };
}

/**
 * Only the CEO runs CEO shifts, and the CEO runs only CEO shifts (and chats). Throws otherwise, with the same
 * `runtime_role_refused` prefix as the adapters' other refusals.
 */
export function assertCeoSession(input: {
  agent: { roleKey: string };
  kind?: string | undefined;
  chat: boolean;
}): void {
  const ceo = input.agent.roleKey === 'ceo';
  if (input.kind === 'ceo' && !ceo) throw new Error('runtime_role_refused: only the CEO runs CEO shifts');
  if (ceo && !input.chat && input.kind !== 'ceo')
    throw new Error('runtime_role_refused: the CEO runs CEO shifts and chats only');
}

/** Does this session run the CEO (a CEO shift or the CEO's chat)? */
export const isCeoSession = (input: { agent: { roleKey: string }; kind?: string | undefined }): boolean =>
  input.agent.roleKey === 'ceo' || input.kind === 'ceo';
