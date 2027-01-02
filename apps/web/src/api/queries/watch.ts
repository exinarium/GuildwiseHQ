import {
  type WatchKey,
  type WatchKeyIssueResponse,
  WatchKeyIssueResponseSchema,
  type WatchKeyOptionsRequest,
  type WatchKeyOptionsResponse,
  WatchKeyOptionsResponseSchema,
  WatchKeySchema,
} from '@aom/shared';
import { type PublicKeyCredentialRequestOptionsJSON, startAuthentication } from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { del, get, post } from '../client.ts';

/*
 * Apple Watch answers: the person's watch key. Adding and renewing need a passkey on this device (sign-in or approval);
 * removing does not. The secret comes back once, when the key is added.
 */

const devicesKey = ['push', 'devices'] as const;

/** Asks the server for a passkey challenge and runs the passkey prompt: the proof the add and renew calls carry. */
async function passkeyProof(req: WatchKeyOptionsRequest) {
  const o = await post<WatchKeyOptionsResponse>(
    '/devices/watch-keys/options',
    req,
    WatchKeyOptionsResponseSchema,
  );
  const a = await startAuthentication({
    optionsJSON: o.options as unknown as PublicKeyCredentialRequestOptionsJSON,
  });
  return {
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
  };
}

/** Adds the watch: passkey, then the key (shown once). */
export function useWatchKeyIssue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (label: string) => {
      const proof = await passkeyProof({ purpose: 'issue' });
      return post<WatchKeyIssueResponse>(
        '/devices/watch-keys',
        { label, ...proof },
        WatchKeyIssueResponseSchema,
      );
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: devicesKey }),
  });
}

/** Renews the watch for 30 days: passkey on this device, the key stays the same. */
export function useWatchKeyRenew() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (keyId: string) => {
      const proof = await passkeyProof({ purpose: 'renew', keyId });
      return post<WatchKey>(`/devices/watch-keys/${keyId}/renew`, proof, WatchKeySchema);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: devicesKey }),
  });
}

/** Removes the watch at once (no passkey). */
export function useRemoveWatchKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (keyId: string) => del<void>(`/devices/watch-keys/${keyId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: devicesKey }),
  });
}

/** The state of a new key: polled every 2 s while it waits for the first run on the watch. */
export function useWatchKeyState(id: string | null) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['devices', 'watch-key', id],
    queryFn: () => get<WatchKey>(`/devices/watch-keys/${id}`, WatchKeySchema),
    enabled: !!id,
    refetchInterval: (query) => ((query.state.data?.state ?? 'waiting') === 'waiting' ? 2000 : false),
  });
  const state = q.data?.state;
  useEffect(() => {
    if (state === 'active') void qc.invalidateQueries({ queryKey: devicesKey });
  }, [state, qc]);
  return q;
}
