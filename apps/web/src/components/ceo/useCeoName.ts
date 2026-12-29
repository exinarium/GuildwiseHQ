import { DEFAULT_CEO_NAME } from '@aom/shared';
import { useMe } from '../../api/queries/auth.ts';

/**
 * The CEO's name for texts like "DevOps now works through <name>": the name the organization gave its CEO, or Ada.
 * It comes with the signed-in person's organization, so every role sees it. `_enabled` is kept for the callers.
 */
export function useCeoName(_enabled = true): string {
  const me = useMe();
  return me.data?.activeOrg?.ceoName ?? DEFAULT_CEO_NAME;
}
