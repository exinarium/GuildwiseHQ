import type { ApprovalItemDto } from '@aom/shared';
import { startAuthentication } from '@simplewebauthn/browser';
import { useState } from 'react';
import { approvalChallengeMatches } from '../../lib/approval-challenge.ts';
import { errorMessage } from '../client.ts';
import { useRelayPasskeyApproval } from './passkeys.ts';

/** WebAuthn in this browser, on the one origin passkeys are made for. */
export function passkeySupport(origin: string | undefined): string | null {
  if (typeof window === 'undefined' || typeof window.PublicKeyCredential === 'undefined')
    return 'This browser cannot use passkeys.';
  if (origin && window.location.origin !== origin) return `Passkeys work only on ${origin}.`;
  return null;
}

/** A cancelled or timed-out passkey prompt reads as such, not as a failure. */
export function webauthnMessage(e: unknown): string {
  if (e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError'))
    return 'The passkey prompt was cancelled or timed out.';
  return errorMessage(e);
}

/**
 * The one WebAuthn flow that approves a held item with a passkey: ask the browser to sign the runner's challenge, then
 * relay the assertion through the server. The browser first checks that the challenge is bound to this workstation and
 * the exact request shown. The runner verifies it; the server decides nothing. Used by the approvals page
 * and the Desk item of a hold.
 */
export const UNBOUND_MESSAGE =
  'This request is not bound to this workstation. Approve it on the workstation.';

export function usePasskeyHeldApproval(workstationId: string, rpId: string | undefined) {
  const relay = useRelayPasskeyApproval(workstationId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ itemId: string; message: string } | null>(null);

  async function approve(item: ApprovalItemDto): Promise<void> {
    if (!item.passkey || !rpId) return;
    setError(null);
    setBusy(item.id);
    try {
      // never sign a challenge that is not the one for this workstation and the exact request shown
      if (!(await approvalChallengeMatches(workstationId, item))) {
        setError({ itemId: item.id, message: UNBOUND_MESSAGE });
        return;
      }
      const a = await startAuthentication({
        optionsJSON: {
          challenge: item.passkey.challenge,
          rpId,
          allowCredentials: item.passkey.credentialIds.map((c) => ({ id: c, type: 'public-key' as const })),
          userVerification: 'required',
          timeout: 120_000,
        },
      });
      await relay.mutateAsync({
        itemId: item.id,
        body: {
          credentialId: a.rawId,
          authenticatorData: a.response.authenticatorData,
          clientDataJSON: a.response.clientDataJSON,
          signature: a.response.signature,
          ...(a.response.userHandle ? { userHandle: a.response.userHandle } : {}),
          ...(item.requestHash ? { requestHash: item.requestHash } : {}),
        },
      });
    } catch (e) {
      setError({ itemId: item.id, message: webauthnMessage(e) });
    } finally {
      setBusy(null);
    }
  }

  return { approve, busy, error };
}
