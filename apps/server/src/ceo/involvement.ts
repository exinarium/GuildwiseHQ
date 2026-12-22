import {
  effectiveSwitch,
  type InvolvementKind,
  type InvolvementLevel,
  involvementOf,
  type SwitchValue,
} from '@aom/shared';
import type { Queryable } from '../db/sql.ts';
import { ceoActive } from './state.ts';

/**
 * Reads the owner's involvement switches for the mechanisms that are not CEO policy (stop-loss caps, the merge gate,
 * the environment guard). A paused, disabled or missing CEO means the owner decides (GW2-07 section 2).
 */
export async function involvementSwitch(
  db: Queryable,
  orgId: string,
  kind: InvolvementKind,
): Promise<SwitchValue> {
  const ceo = await ceoActive(db, orgId);
  return ceo ? effectiveSwitch(ceo.policy, kind) : 'owner';
}

/** The level of the organization, or `hands_on` while the CEO cannot act. */
export async function involvementLevelOf(db: Queryable, orgId: string): Promise<InvolvementLevel> {
  const ceo = await ceoActive(db, orgId);
  return ceo ? involvementOf(ceo.policy).level : 'hands_on';
}
