import { z } from 'zod';
import { RegressionPlatform } from '../events/testing.ts';
import type { PublicCardSummary, PublicDeployRun } from './read.ts';

/**
 * Regression runs and test deploys started through the public API (API-1 section 8.2):
 * `POST /api/v1/projects/{projectId}/regression-runs` and `POST /api/v1/projects/{projectId}/test-deploys`.
 */

export const PublicRegressionRunRequestSchema = z.object({ platform: RegressionPlatform }).strict();
export type PublicRegressionRunRequest = z.infer<typeof PublicRegressionRunRequestSchema>;

export const PublicTestDeployRequestSchema = z
  .object({
    env: z.string().min(1).max(80),
    /** A merged commit of the project (7..64 hex). Absent: the environment's own resolution. */
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
    /** Card id or ref: deploy that card's merge commit. */
    card: z.string().min(1).max(80).optional(),
  })
  .strict()
  .refine((b) => !(b.commit && b.card), { message: 'give commit or card, not both', path: ['card'] });
export type PublicTestDeployRequest = z.infer<typeof PublicTestDeployRequestSchema>;

export interface PublicRegressionRunResponse {
  cards: Array<PublicCardSummary & { platform: string }>;
}

export interface PublicTestDeployRun extends PublicDeployRun {
  target: string;
  refusal?: string;
  detail?: string;
  missing?: string[];
}

export interface PublicTestDeployResponse {
  /** The first outcome that was not refused. */
  run: PublicTestDeployRun;
  /** One outcome per target of the environment. */
  runs: PublicTestDeployRun[];
  message: string;
}

/** At most 6 regression or deploy starts per key per hour, on top of the `write` class (API-1 7.1). */
export const RUN_START_RATE = Object.freeze({ limit: 6, windowMs: 3_600_000 });

export interface DeployOutcomeLike {
  runId: string;
  target: string;
  status: string;
  refusal?: string | undefined;
  detail?: string | undefined;
  missing?: string[] | undefined;
}

export interface DeployOutcomeError {
  status: number;
  code: string;
  message: string;
  details: {
    reason?: string;
    runs: Array<{
      runId: string;
      target: string;
      refusal: string | null;
      detail: string | null;
      missing: string[];
    }>;
  };
}

/**
 * The error a key gets when every outcome of a deploy request was refused; null when at least one target goes on.
 * `never_by_key` is 403 (the never-list), an unknown environment is 404 `env_not_found`, any other refusal is 409 with
 * the refusal reason as the code.
 */
export function deployOutcomeError(outcomes: readonly DeployOutcomeLike[]): DeployOutcomeError | null {
  if (outcomes.length === 0) return null;
  if (outcomes.some((o) => o.status !== 'refused')) return null;
  const first = outcomes[0] as DeployOutcomeLike;
  const reason = first.refusal ?? 'refused';
  const details = {
    runs: outcomes.map((o) => ({
      runId: o.runId,
      target: o.target,
      refusal: o.refusal ?? null,
      detail: o.detail ?? null,
      missing: o.missing ?? [],
    })),
  };
  const message = first.detail ?? `refused (${reason})`;
  if (reason === 'never_by_key')
    return { status: 403, code: 'never_by_key', message, details: { reason: 'production', ...details } };
  if (reason === 'unknown_env') return { status: 404, code: 'env_not_found', message, details };
  return { status: 409, code: reason, message, details };
}
