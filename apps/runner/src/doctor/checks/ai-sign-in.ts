import type { IntegrationState } from '@aom/shared';
import { type Evaluated, single } from '../types.ts';

export const AI_SIGN_IN_TITLE = 'AI account';
export const AI_RUNTIMES = ['claude-code', 'codex', 'gemini'] as const;
export type AiRuntime = (typeof AI_RUNTIMES)[number];
const NAMES: Record<AiRuntime, string> = { 'claude-code': 'Claude', codex: 'Codex', gemini: 'Gemini' };

/** Only the state and the account of a status are read: never a token. */
export interface AiStatus {
  state: IntegrationState;
  account?: string | undefined;
}

export interface AiSignInInput {
  /** The runtimes to consider: claude-code always, codex/gemini when configured and enabled. */
  runtimes: AiRuntime[];
  /** The integration adapter's `status('')`: no model call. */
  status(kind: AiRuntime): Promise<AiStatus | undefined>;
}

const SIGN_IN_NEEDED = new Set<IntegrationState>(['not_connected', 'expired', 'needs_sign_in', 'refused']);

/** Is each configured AI runtime signed in? */
export async function aiSignInCheck(input: AiSignInInput): Promise<Evaluated> {
  const ev = (state: 'ok' | 'needs_you', detail: string, fixId?: 'sign-in-ai' | 'install-ai-runtime') =>
    single('ai-runtime-sign-in', AI_SIGN_IN_TITLE, 'AI account', state, detail, fixId);
  const seen = await Promise.all(
    input.runtimes.map(async (kind) => ({
      kind,
      st: await input.status(kind).catch((): AiStatus | undefined => undefined),
    })),
  );
  const installed = seen.filter((s) => s.st && s.st.state !== 'unavailable' && s.st.state !== 'not_needed');
  if (installed.length === 0)
    return ev('needs_you', 'No AI runtime is installed on this computer yet.', 'install-ai-runtime');
  const needs = installed.filter((s) => s.st && SIGN_IN_NEEDED.has(s.st.state));
  if (needs.length > 0)
    return ev(
      'needs_you',
      needs
        .map((s) =>
          s.st?.state === 'expired'
            ? `The ${NAMES[s.kind]} sign-in expired.`
            : `${NAMES[s.kind]} is not signed in.`,
        )
        .join(' '),
      'sign-in-ai',
    );
  const connected = installed.filter((s) => s.st?.state === 'connected');
  if (connected.length === installed.length)
    return ev(
      'ok',
      `${connected
        .map((s) => `${NAMES[s.kind]} signed in${s.st?.account ? ` as ${s.st.account}` : ''}`)
        .join('; ')}.`,
    );
  // unreachable or an unknown answer: nothing the owner can do now
  return ev(
    'needs_you',
    installed
      .filter((s) => s.st?.state !== 'connected')
      .map((s) => `${NAMES[s.kind]} sign-in could not be checked.`)
      .join(' '),
    'sign-in-ai',
  );
}
