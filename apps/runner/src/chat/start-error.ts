// What the conversation shows when a chat turn throws while it starts or runs. Every text a person can read there is in
// this file; the original message goes to the Guildwise app's log only. Never a path, a system error code or a stack.
// (chat.ts imports this file, so this file never imports chat.ts.)
import { RUNTIME_LABEL } from '@aom/shared';
import { START_FAILURE, startFailureOf } from '../adapters/start-failure.ts';

const toolName = (runtime: string): string => RUNTIME_LABEL[runtime] ?? runtime;

/**
 * Codes the server compares at the start of `chat.error` (apps/server/src/sessions/discovery.ts `isFinalFailure`): the
 * code stays as it is, the text after it is ours.
 */
export const COMPARED_CODES = [
  'runtime_role_refused',
  'codex_role_refused',
  'runner_too_old',
  'provider_cap_reached',
] as const;

const ROLE_CODES: ReadonlySet<string> = new Set(['runtime_role_refused', 'codex_role_refused']);

/** The texts a person reads when a chat turn throws. */
export const START_ERROR_TEXT = {
  unknown:
    'Something went wrong on the computer that runs this conversation, so the agent could not answer. ' +
    "The details are in the Guildwise app's log on that computer. Send your message again; if it happens again, restart the Guildwise app there.",
  diskFull:
    'The computer that runs this conversation has run out of disk space, so the agent could not start. ' +
    'Free some space on that computer, then send your message again.',
  privateSpace: (tool: string): string =>
    `The private space that keeps ${tool} apart from the rest of the computer cannot start on the computer that runs this conversation. ` +
    "The Guildwise app's log on that computer says what is missing; once that is fixed, send your message again.",
  signIn: (tool: string): string =>
    `${tool} is not signed in on the computer that runs this conversation. ` +
    'To fix it, open Settings > AI accounts in Guildwise and sign in on that computer, then send your message again.',
  apiKey:
    'This conversation needs an API key on the computer that runs it, and none was found there. ' +
    'Add one under Settings > AI accounts > Model keys in Guildwise for that computer, then send your message again.',
  accountMissing:
    'The AI account this conversation should use is not set up on the computer that runs it. ' +
    'Set it up under Settings > AI accounts in Guildwise for that computer, then send your message again.',
  roleRefused: (tool: string): string =>
    `This agent cannot hold this conversation with ${tool}. Choose another AI tool for the agent, then send your message again.`,
} as const;

export type StartErrorVerdict =
  /** The turn was stopped (cancelled, the computer went offline, the Guildwise app stopped): the stop reason, unchanged. */
  | { kind: 'stopped'; text: string }
  /** An error a person can act on. */
  | { kind: 'known'; text: string }
  /** Anything else: one fixed sentence. */
  | { kind: 'unknown'; text: string };

/** What the conversation shows when a chat turn throws. */
export function startErrorOf(err: unknown, o: { stopReason?: string; runtime: string }): StartErrorVerdict {
  // the server compares the stop reasons (cancelled, computer offline, the Guildwise app stopped): never reworded
  if (o.stopReason) return { kind: 'stopped', text: o.stopReason };
  const tool = toolName(o.runtime);
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const prefix = /^([a-z_]+):/.exec(message)?.[1];
  if (prefix && (COMPARED_CODES as readonly string[]).includes(prefix))
    return ROLE_CODES.has(prefix)
      ? { kind: 'known', text: `${prefix}: ${START_ERROR_TEXT.roleRefused(tool)}` }
      : { kind: 'unknown', text: `${prefix}: ${START_ERROR_TEXT.unknown}` };
  if ((err as NodeJS.ErrnoException | null)?.code === 'ENOSPC')
    return { kind: 'known', text: START_ERROR_TEXT.diskFull };
  switch (startFailureOf(err)) {
    case START_FAILURE.privateSpace:
      return { kind: 'known', text: START_ERROR_TEXT.privateSpace(tool) };
    case START_FAILURE.signIn:
      return { kind: 'known', text: START_ERROR_TEXT.signIn(tool) };
    case START_FAILURE.apiKey:
      return { kind: 'known', text: START_ERROR_TEXT.apiKey };
    case START_FAILURE.accountMissing:
      return { kind: 'known', text: START_ERROR_TEXT.accountMissing };
    default:
      return { kind: 'unknown', text: START_ERROR_TEXT.unknown };
  }
}
