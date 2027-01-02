import {
  type DeskPasskeyAssertion,
  type DeskPasskeyChallengeRequest,
  type DeskPasskeyChallengeResponse,
  DeskPasskeyChallengeResponseSchema,
  type MyApprovalPasskeysResponse,
  MyApprovalPasskeysResponseSchema,
} from '@aom/shared';
import { startAuthentication, WebAuthnAbortService } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, get, post } from '../client.ts';

/** The person's own passkeys that can approve a Desk item. */
export function useMyApprovalPasskeys(enabled = true) {
  return useQuery({
    queryKey: ['me', 'approval-passkeys'],
    queryFn: () => get<MyApprovalPasskeysResponse>('/me/approval-passkeys', MyApprovalPasskeysResponseSchema),
    enabled,
  });
}

export const deskPasskeyChallenge = (itemId: string, body: DeskPasskeyChallengeRequest = {}) =>
  post<DeskPasskeyChallengeResponse>(`/desk/${itemId}/passkey/challenge`, body);

export type PasskeyPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'prompting'
  | 'submitting'
  | 'failed'
  | 'cancelled'
  | 'stale'
  | 'done';

export interface PasskeyApprovalState {
  phase: PasskeyPhase;
  /** The version label the server shows now (the challenge's, or the new one after a stale refusal). */
  versionLabel: string | null;
  message: string | null;
  /** The device has none of the listed passkeys (so "Add a passkey" is offered with the failure). */
  noMatchingPasskey: boolean;
}

const START: PasskeyApprovalState = {
  phase: 'idle',
  versionLabel: null,
  message: null,
  noMatchingPasskey: false,
};

function isCancel(e: unknown): boolean {
  return e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError');
}

/**
 * The passkey approval of one Desk item. `open` fetches the challenge for the exact version now (call it from the tap that
 * opens the sheet); `sign` asks the browser for the passkey and calls it straight from the tap, with no request before it
 * (iOS only starts WebAuthn from a user gesture); `submit` is the item's own request with the signed assertion.
 */
export function useDeskPasskeyApproval(opts: {
  itemId: string;
  release?: DeskPasskeyChallengeRequest['release'];
  submit: (assertion: DeskPasskeyAssertion) => Promise<unknown>;
  onStale?: () => void;
}) {
  const [state, setState] = useState<PasskeyApprovalState>(START);
  const challenge = useRef<DeskPasskeyChallengeResponse | null>(null);
  const live = useRef(opts);
  live.current = opts;
  const unmounted = useRef(false);
  // a sheet that was closed (or opened again) while a prompt was out ignores that prompt's answer
  const generation = useRef(0);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);
  const set = useCallback((s: Partial<PasskeyApprovalState>) => {
    if (!unmounted.current) setState((c) => ({ ...c, ...s }));
  }, []);

  const fetchChallenge = useCallback(async () => {
    set({ phase: 'loading', message: null, noMatchingPasskey: false });
    try {
      const c = await deskPasskeyChallenge(live.current.itemId, {
        ...(live.current.release ? { release: live.current.release } : {}),
      });
      challenge.current = c;
      set({ phase: 'ready', versionLabel: c.versionLabel });
    } catch (e) {
      challenge.current = null;
      if (e instanceof ApiError && e.code === 'no_passkey')
        set({ phase: 'failed', message: e.message, noMatchingPasskey: true });
      else set({ phase: 'failed', message: e instanceof Error ? e.message : 'Something went wrong' });
    }
  }, [set]);

  /** The challenge in hand is still good: not spent and not past its expiry. */
  const usable = useCallback(
    () => challenge.current !== null && Date.parse(challenge.current.expiresAt) - 5_000 > Date.now(),
    [],
  );

  const open = useCallback(() => {
    generation.current += 1;
    void fetchChallenge();
  }, [fetchChallenge]);

  const sign = useCallback(() => {
    const c = challenge.current;
    if (!c) return;
    // no await before this call: the browser must still see the tap
    const prompt = startAuthentication({
      optionsJSON: {
        challenge: c.challenge,
        rpId: c.rpId,
        allowCredentials: c.allowCredentials.map((id) => ({ id, type: 'public-key' as const })),
        userVerification: 'required',
        timeout: c.timeoutMs,
      },
    });
    set({ phase: 'prompting', message: null });
    const gen = generation.current;
    void (async () => {
      let a: Awaited<typeof prompt>;
      try {
        a = await prompt;
      } catch (e) {
        if (gen !== generation.current) return;
        if (isCancel(e)) set({ phase: 'cancelled' });
        else set({ phase: 'failed', message: e instanceof Error ? e.message : null });
        return;
      }
      set({ phase: 'submitting' });
      // the prompt is spent from here whatever the answer is
      challenge.current = null;
      try {
        await live.current.submit({
          challengeId: c.challengeId,
          credentialId: a.rawId,
          authenticatorData: a.response.authenticatorData,
          clientDataJSON: a.response.clientDataJSON,
          signature: a.response.signature,
          ...(a.response.userHandle ? { userHandle: a.response.userHandle } : {}),
        });
        set({ phase: 'done' });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'approval_stale') {
          const label = (e.details as { versionLabel?: string | null } | undefined)?.versionLabel ?? null;
          set({ phase: 'stale', versionLabel: label });
          live.current.onStale?.();
        } else set({ phase: 'failed', message: e instanceof Error ? e.message : null });
      }
    })();
  }, [set]);

  /** Back to the sheet: the same prompt when it is still good, else a new one (and one more tap). */
  const retry = useCallback(() => {
    if (usable()) set({ phase: 'ready', message: null });
    else void fetchChallenge();
  }, [fetchChallenge, set, usable]);

  const close = useCallback(() => {
    generation.current += 1;
    WebAuthnAbortService.cancelCeremony();
    challenge.current = null;
    setState(START);
  }, []);

  return { state, open, sign, retry, close };
}
