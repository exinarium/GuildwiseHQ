import {
  type PhoneKeyListResponse,
  PhoneKeyListResponseSchema,
  type PhoneKeyOptionsResponse,
  PhoneKeyOptionsResponseSchema,
  type PhonePairingResponse,
  PhonePairingResponseSchema,
  type PhonePairingState,
  PhonePairingStateSchema,
} from '@aom/shared';
import { type PublicKeyCredentialRequestOptionsJSON, startAuthentication } from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { del, get, post } from '../client.ts';

/*
 * The Guildwise app on a phone: a pairing code needs a passkey on this device first; the code is shown as a QR code once
 * and is exchanged by the phone for its own key. Removing a phone needs no passkey.
 */

const phonesKey = ['devices', 'phone-keys'] as const;

/** The person's paired phones (never a key). */
export function usePhoneKeys() {
  return useQuery({
    queryKey: phonesKey,
    queryFn: () => get<PhoneKeyListResponse>('/devices/phone-keys', PhoneKeyListResponseSchema),
  });
}

/** Passkey first, then a one-time pairing code for the QR code. */
export function usePhonePairing() {
  return useMutation({
    mutationFn: async () => {
      const o = await post<PhoneKeyOptionsResponse>(
        '/devices/phone-keys/options',
        {},
        PhoneKeyOptionsResponseSchema,
      );
      const a = await startAuthentication({
        optionsJSON: o.options as unknown as PublicKeyCredentialRequestOptionsJSON,
      });
      return post<PhonePairingResponse>(
        '/devices/phone-keys/pairings',
        {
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
        },
        PhonePairingResponseSchema,
      );
    },
  });
}

/** The state of a shown code: polled every 2 s until the phone has paired or the code has ended. */
export function usePhonePairingState(id: string | null) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['devices', 'phone-pairing', id],
    queryFn: () => get<PhonePairingState>(`/devices/phone-keys/pairings/${id}`, PhonePairingStateSchema),
    enabled: !!id,
    refetchInterval: (query) => ((query.state.data?.state ?? 'waiting') === 'waiting' ? 2000 : false),
  });
  const state = q.data?.state;
  useEffect(() => {
    if (state === 'paired') void qc.invalidateQueries({ queryKey: phonesKey });
  }, [state, qc]);
  return q;
}

/** Ends a shown code that was not used (the sheet was closed). */
export const cancelPhonePairing = (id: string) => del<void>(`/devices/phone-keys/pairings/${id}`);

/** Removes a phone at once: its next request is refused and its open stream ends. */
export function useRemovePhoneKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (keyId: string) => del<void>(`/devices/phone-keys/${keyId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: phonesKey }),
  });
}
