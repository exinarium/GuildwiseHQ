import {
  type DevicePairing,
  DevicePairingSchema,
  type DevicePairingState,
  DevicePairingStateSchema,
  type MeResponse,
  type PairCompleteResponse,
  PairCompleteResponseSchema,
  type PairOptionsResponse,
  PairOptionsResponseSchema,
  type PasskeySignInOptionsResponse,
  PasskeySignInOptionsResponseSchema,
} from '@aom/shared';
import {
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { get, post } from '../client.ts';

/** A new code for adding a phone (the old one ends). */
export const useCreatePairing = () =>
  useMutation({
    mutationFn: () => post<DevicePairing>('/devices/pairings', {}, DevicePairingSchema),
  });

const PENDING = new Set(['waiting', 'signed_in']);

/**
 * The state of the code on screen: polled every 2 s while it waits for the phone. When the phone is connected, the
 * device list and the answer setting are refreshed, so the new phone shows without a reload.
 */
export function useDevicePairing(id: string | null) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['devices', 'pairing', id],
    queryFn: () => get<DevicePairingState>(`/devices/pairings/${id}`, DevicePairingStateSchema),
    enabled: !!id,
    refetchInterval: (query) => (PENDING.has(query.state.data?.state ?? 'waiting') ? 2000 : false),
  });
  const state = q.data?.state;
  useEffect(() => {
    if (state !== 'connected') return;
    void qc.invalidateQueries({ queryKey: ['push', 'devices'] });
    void qc.invalidateQueries({ queryKey: ['push', 'answer-setting'] });
    void qc.invalidateQueries({ queryKey: ['setup-checklist'] });
  }, [state, qc]);
  return q;
}

/** The phone side: make a passkey for the person behind the code, and be signed in with it. */
export async function pairWithPasskey(token: string): Promise<PairCompleteResponse> {
  const o = await post<PairOptionsResponse>('/pair/options', { token }, PairOptionsResponseSchema);
  const credential = await startRegistration({
    optionsJSON: o.options as unknown as PublicKeyCredentialCreationOptionsJSON,
  });
  return post<PairCompleteResponse>(
    '/pair/complete',
    { token, state: o.state, credential },
    PairCompleteResponseSchema,
  );
}

/** Signs in with a passkey made while adding a phone. */
export async function signInWithPasskey(): Promise<MeResponse> {
  const o = await post<PasskeySignInOptionsResponse>(
    '/auth/passkey/options',
    {},
    PasskeySignInOptionsResponseSchema,
  );
  const a = await startAuthentication({
    optionsJSON: o.options as unknown as PublicKeyCredentialRequestOptionsJSON,
  });
  return post<MeResponse>('/auth/passkey/login', {
    challengeId: o.challengeId,
    credential: {
      id: a.id,
      response: {
        authenticatorData: a.response.authenticatorData,
        clientDataJSON: a.response.clientDataJSON,
        signature: a.response.signature,
        userHandle: a.response.userHandle ?? null,
      },
    },
  });
}
