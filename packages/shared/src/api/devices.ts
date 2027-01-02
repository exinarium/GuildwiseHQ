import { z } from 'zod';
import { PushDeviceSchema } from './push.ts';

/**
 * Adding a phone by scanning a code (d-01): the computer shows a short-lived, single-use link; the phone opening it makes
 * a sign-in passkey and is signed in with it. Only the hash of the token is stored; the token travels in the URL fragment.
 */

/** A pairing code lives five minutes. */
export const DEVICE_PAIRING_TTL_MS = 300_000;

export const DevicePairingSchema = z.object({
  id: z.uuid(),
  /** `<origin>/pair#<token>`: shown as a QR code on the computer. */
  url: z.string(),
  expiresAt: z.string(),
});
export type DevicePairing = z.infer<typeof DevicePairingSchema>;

export const DEVICE_PAIRING_STATES = ['waiting', 'signed_in', 'connected', 'expired', 'used'] as const;
export const DevicePairingStateSchema = z.object({
  state: z.enum(DEVICE_PAIRING_STATES),
  device: PushDeviceSchema.optional(),
});
export type DevicePairingState = z.infer<typeof DevicePairingStateSchema>;

export const PairTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{40,64}$/);

export const PairOptionsRequestSchema = z.object({ token: PairTokenSchema });
export type PairOptionsRequest = z.infer<typeof PairOptionsRequestSchema>;
export const PairOptionsResponseSchema = z.object({
  /** WebAuthn `PublicKeyCredentialCreationOptionsJSON`. */
  options: z.record(z.string(), z.unknown()),
  /** Binds the options' challenge to this code (signed, five minutes). */
  state: z.string(),
});
export type PairOptionsResponse = z.infer<typeof PairOptionsResponseSchema>;

export const PairCompleteRequestSchema = z.object({
  token: PairTokenSchema,
  state: z.string().min(1).max(2000),
  /** WebAuthn `RegistrationResponseJSON`. */
  credential: z.record(z.string(), z.unknown()),
});
export type PairCompleteRequest = z.infer<typeof PairCompleteRequestSchema>;
export const PairCompleteResponseSchema = z.object({ ok: z.literal(true), name: z.string() });
export type PairCompleteResponse = z.infer<typeof PairCompleteResponseSchema>;

/** Signing in with a passkey made while pairing (discoverable credential). */
export const PasskeySignInOptionsResponseSchema = z.object({
  options: z.record(z.string(), z.unknown()),
  challengeId: z.uuid(),
});
export type PasskeySignInOptionsResponse = z.infer<typeof PasskeySignInOptionsResponseSchema>;
export const PasskeySignInRequestSchema = z.object({
  challengeId: z.uuid(),
  credential: z.object({
    id: z.string().min(1).max(1024),
    response: z.object({
      authenticatorData: z.string().min(1).max(4096),
      clientDataJSON: z.string().min(1).max(8192),
      signature: z.string().min(1).max(4096),
      userHandle: z.string().max(1024).nullable().optional(),
    }),
  }),
});
export type PasskeySignInRequest = z.infer<typeof PasskeySignInRequestSchema>;
