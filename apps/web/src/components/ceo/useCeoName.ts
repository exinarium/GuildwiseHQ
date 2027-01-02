import { DEFAULT_CEO_NAME } from '@aom/shared';
import { useMe } from '../../api/queries/auth.ts';

/**
 * The name the organization gave its CEO, or null when it has none (no CEO hired yet, or a blank name). The one reader
 * of the name: texts that fall back to the word "CEO" use this, texts that fall back to Ada use `useCeoName`.
 */
export function useConfiguredCeoName(): string | null {
  const me = useMe();
  return me.data?.activeOrg?.ceoName?.trim() || null;
}

/**
 * The CEO's name for texts like "DevOps now works through <name>": the name the organization gave its CEO, or Ada.
 * It comes with the signed-in person's organization, so every role sees it. `_enabled` is kept for the callers.
 */
export function useCeoName(_enabled = true): string {
  return useConfiguredCeoName() ?? DEFAULT_CEO_NAME;
}
