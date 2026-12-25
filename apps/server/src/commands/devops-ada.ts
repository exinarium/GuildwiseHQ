import { INVOLVEMENT_HOLD_MINUTES, type InvolvementLevel } from '@aom/shared';
import { involvementSwitch } from '../ceo/involvement.ts';
import { ceoActive, ceoReachable } from '../ceo/state.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardMessage } from './common.ts';

/** The request is Ada's own: filed by this organization's CEO agent (origin `ceo`). */
export async function isAdaRequest(db: Queryable, req: Row): Promise<boolean> {
  if (req.origin !== 'ceo' || req.requested_by_kind !== 'agent') return false;
  return !!(await one(db, `SELECT 1 FROM ceo_settings WHERE agent_id=$1 AND org_id=$2`, [
    req.requested_by_id,
    req.org_id,
  ]));
}

/**
 * The involvement hold for a question on Ada's request, or undefined when Ada cannot hold it: the CEO is not active or
 * reachable, or the owner keeps environment problems at "Ask me". Same test as `ceo/routing.ts`.
 */
export async function adaHold(
  db: Queryable,
  orgId: string,
  now: Date,
  matter: string,
): Promise<{ deadline: string; involvement: string } | undefined> {
  if (!(await ceoActive(db, orgId)) || !(await ceoReachable(db, orgId, now)).ok) return undefined;
  if ((await involvementSwitch(db, orgId, 'environment_problem')) !== 'ada') return undefined;
  return {
    deadline: new Date(now.getTime() + INVOLVEMENT_HOLD_MINUTES * 60_000).toISOString(),
    involvement: matter,
  };
}

/** A system line on the card of the request, when it has one (the trail of what Ada asked and decided). */
export function cardThreadNote(
  card: Row | undefined | null,
  body: string,
  data: Record<string, unknown> = {},
): AppendInput[] {
  return card ? [cardMessage(card, { kind: 'system' }, 'system', body.slice(0, 2000), data)] : [];
}

/**
 * A conflict request the server opened for a card, which Ada follows and closes at Hands-off only. Repository
 * (hygiene) conflicts have no card and stay out. {@link isAdaRequest} stays limited to her own requests.
 */
export const isFollowedConflictRequest = (req: Row, level: InvolvementLevel): boolean =>
  req.origin === 'conflict' && !!req.card_id && level === 'hands_off';
