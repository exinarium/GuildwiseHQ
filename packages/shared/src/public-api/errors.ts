import { z } from 'zod';

/** Error codes of the public API's write layer (API-1 sections 5.1, 7.3 and 7.4). Stable: clients match on them. */
export const PUBLIC_API_ERROR = Object.freeze({
  /** 403: the action is on the never-list; `details.reason` is the never-list code. */
  neverByKey: 'never_by_key',
  /** 400: a write without an `Idempotency-Key` header. */
  idempotencyKeyRequired: 'idempotency_key_required',
  /** 422: the key was used before for a different request. */
  idempotencyKeyReused: 'idempotency_key_reused',
  /** 409: the first request with this key is still running (`Retry-After: 1`). */
  idempotencyInProgress: 'idempotency_in_progress',
  /** Audit code only: a stored response was replayed. */
  idempotentReplay: 'idempotent_replay',
  /** 400: a body carried a `passkey` field (no key ever answers a passkey challenge). */
  passkeyNotAccepted: 'passkey_not_accepted',
} as const);

export type PublicApiErrorCode = (typeof PUBLIC_API_ERROR)[keyof typeof PUBLIC_API_ERROR];

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

/** 1 to 128 characters from `[A-Za-z0-9_.:-]`. */
export const IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

/** How long a stored response is kept after the first request. */
export const IDEMPOTENCY_TTL_MS = 24 * 3600_000;
