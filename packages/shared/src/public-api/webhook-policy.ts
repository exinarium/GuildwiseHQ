import { z } from 'zod';
import { isRetryableStatus } from '../schedules/index.ts';
import { isEventPattern } from './events.ts';

export const PUBLIC_WEBHOOK_MAX_ATTEMPTS = 8;
export const PUBLIC_WEBHOOK_TIMEOUT_MS = 10_000;
export const PUBLIC_WEBHOOK_RETENTION_DAYS = 7;
export const PUBLIC_WEBHOOK_MAX_PER_KEY = 10;
const WAITS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000]; // after try 1..7

/** The wait after try `attempt` (1-based): 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h, each within +-10 %. */
export const publicWebhookBackoffMs = (attempt: number, rand: () => number = Math.random): number =>
  Math.round(WAITS[Math.min(Math.max(attempt, 1), 7) - 1]! * (0.9 + 0.2 * rand()));

export type WebhookVerdict = 'ok' | 'retry' | 'final' | 'gone';
export function classifyWebhookResult(r: {
  httpStatus?: number;
  networkError?: boolean;
  urlRefused?: boolean;
}): WebhookVerdict {
  if (r.urlRefused) return 'final';
  if (r.networkError || r.httpStatus === undefined) return 'retry';
  if (r.httpStatus >= 200 && r.httpStatus < 300) return 'ok';
  if (r.httpStatus === 410) return 'gone';
  return isRetryableStatus(r.httpStatus) ? 'retry' : 'final';
}

/** The pause before the next try; a `Retry-After` is honoured up to one hour. */
export const nextAttemptDelayMs = (attempt: number, retryAfterMs?: number, rand?: () => number): number =>
  Math.max(publicWebhookBackoffMs(attempt, rand), Math.min(retryAfterMs ?? 0, 3_600_000));

/** A subscription is switched off after this many deliveries in a row failed for good... */
export const WEBHOOK_DISABLE_FAILURES = 50;
/** ...or when it has had no successful delivery for this long since its first failed try. */
export const WEBHOOK_DISABLE_FAILING_MS = 72 * 3_600_000;

export const shouldAutoDisable = (
  h: { consecutiveFailures: number; failingSince: Date | null },
  now: Date,
): boolean =>
  h.consecutiveFailures >= WEBHOOK_DISABLE_FAILURES ||
  (h.failingSince !== null && now.getTime() - h.failingSince.getTime() >= WEBHOOK_DISABLE_FAILING_MS);

/**
 * The same rule for a quiet subscription, checked by the server's periodic sweep (no try runs for it): switched off
 * only when at least one delivery failed for good and none is still waiting for a retry.
 */
export const isQuietFailing = (
  h: { consecutiveFailures: number; failingSince: Date | null; pendingDeliveries: number },
  now: Date,
): boolean => h.consecutiveFailures >= 1 && h.pendingDeliveries === 0 && shouldAutoDisable(h, now);

// ---------------------------------------------------------------------------------------------- DTOs

const Types = z.array(z.string().refine(isEventPattern, 'unknown event type')).min(1).max(50);

export const CreateWebhookRequestSchema = z
  .object({
    url: z.string().min(1).max(2048),
    types: Types,
    projectIds: z.array(z.uuid()).max(100).optional(),
    description: z.string().max(200).optional(),
  })
  .strict();
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequestSchema>;

export const UpdateWebhookRequestSchema = z
  .object({
    url: z.string().min(1).max(2048).optional(),
    types: Types.optional(),
    projectIds: z.array(z.uuid()).max(100).optional(),
    description: z.string().max(200).optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .strict();
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequestSchema>;

export const DeliveryListQuerySchema = z.object({
  type: z.string().max(60).optional(),
  status: z.enum(['pending', 'delivered', 'failed']).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export interface WebhookSubscriptionDto {
  id: string;
  keyId: string;
  keyName: string | null;
  url: string;
  description: string;
  types: string[];
  projectIds: string[];
  status: 'active' | 'disabled';
  disabledReason: 'paused' | 'failing' | 'gone' | 'key_revoked' | null;
  secretSet: true;
  previousSecretValidUntil: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  createdAt: string;
}
export interface WebhookAttemptDto {
  attempt: number;
  at: string;
  httpStatus: number | null;
  error: string | null;
  durationMs: number;
  nextAttemptAt: string | null;
  redelivery: boolean;
}
export interface WebhookDeliveryDto {
  id: string;
  eventId: string;
  type: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  nextAttemptAt: string | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  attemptLog: WebhookAttemptDto[];
}
