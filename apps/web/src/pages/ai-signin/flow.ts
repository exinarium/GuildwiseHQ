import type { IntegrationKindId, IntegrationStatus } from '@aom/shared';
import type { ProviderId } from './words.ts';

/** The provider rows of the screen and the runtime each one signs in. */
export const PROVIDER_KIND: Record<ProviderId, IntegrationKindId> = {
  claude: 'claude-code',
  chatgpt: 'codex',
  gemini: 'gemini',
};
const DEFAULT_METHOD: Record<ProviderId, string> = {
  claude: 'setup_token',
  chatgpt: 'codex_login',
  gemini: 'gemini_login',
};

export type FailReason = 'install' | 'signin' | 'expired' | 'cancelled';

/** The screen's phases: idle (fr-12), installing, browser (fr-13), done (fr-14), failed, and the key dialog. */
export type Phase =
  | { name: 'idle' }
  | { name: 'installing'; provider: ProviderId; requestId: string }
  | { name: 'browser'; provider: ProviderId; sessionId: string }
  | { name: 'key' }
  | { name: 'saving_key'; provider: ProviderId; requestId: string }
  | { name: 'done'; provider: ProviderId; status: IntegrationStatus | null }
  | { name: 'failed'; provider: ProviderId; why: FailReason; reason?: string };

export type Event =
  | { type: 'install_started'; provider: ProviderId; requestId: string }
  | { type: 'session_started'; provider: ProviderId; sessionId: string }
  | { type: 'open_key' }
  | { type: 'key_sent'; provider: ProviderId; requestId: string }
  | { type: 'request'; state: string; status?: IntegrationStatus | null; error?: string | null }
  | { type: 'fail'; provider: ProviderId; why: FailReason; reason?: string }
  | { type: 'reset' };

/** One reducer for the whole screen (the hooks feed it the request states they poll). */
export function reduce(p: Phase, e: Event): Phase {
  switch (e.type) {
    case 'reset':
      return { name: 'idle' };
    case 'install_started':
      return { name: 'installing', provider: e.provider, requestId: e.requestId };
    case 'session_started':
      return { name: 'browser', provider: e.provider, sessionId: e.sessionId };
    case 'open_key':
      return { name: 'key' };
    case 'key_sent':
      return { name: 'saving_key', provider: e.provider, requestId: e.requestId };
    case 'fail':
      return { name: 'failed', provider: e.provider, why: e.why, ...(e.reason ? { reason: e.reason } : {}) };
    case 'request': {
      if (p.name === 'installing') {
        // a finished install goes on to the sign-in (the page starts it); a failed one shows the reason and a retry
        if (e.state === 'failed' || e.state === 'expired')
          return {
            name: 'failed',
            provider: p.provider,
            why: 'install',
            ...(e.error ? { reason: e.error } : {}),
          };
        return p;
      }
      if (p.name === 'browser' || p.name === 'saving_key') {
        if (e.state === 'connected' || (e.state === 'done' && !e.error))
          return { name: 'done', provider: p.provider, status: e.status ?? null };
        if (e.state === 'expired') return { name: 'failed', provider: p.provider, why: 'expired' };
        if (e.state === 'cancelled') return { name: 'failed', provider: p.provider, why: 'cancelled' };
        if (e.state === 'failed')
          return {
            name: 'failed',
            provider: p.provider,
            why: 'signin',
            ...(e.error ? { reason: e.error } : {}),
          };
      }
      return p;
    }
  }
}

/** The main-account status of a provider's runtime. */
export const mainStatus = (all: IntegrationStatus[], provider: ProviderId): IntegrationStatus | undefined =>
  all.find((s) => s.kind === PROVIDER_KIND[provider] && s.instance === '');

/** The interactive method that gives the runner its own sign-in (the runner says which; older runners: the default). */
export const signInMethodOf = (s: IntegrationStatus | undefined, provider: ProviderId): string =>
  s?.signInMethod ?? DEFAULT_METHOD[provider];

/** The runtime is missing and the runner can install it from here. */
export const needsInstall = (s: IntegrationStatus | undefined): boolean =>
  s?.state === 'unavailable' && s.installable === true;

/** "Found on this computer": shown only while the runner itself is not signed in. */
export function foundOffer(
  all: IntegrationStatus[],
): { provider: ProviderId; status: IntegrationStatus } | null {
  for (const provider of ['claude', 'chatgpt'] as const) {
    const s = mainStatus(all, provider);
    if (s?.found && s.state !== 'connected') return { provider, status: s };
  }
  return null;
}
