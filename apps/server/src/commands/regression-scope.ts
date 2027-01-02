import { type RegressionScope, regressionScopeOf } from '@aom/shared';
import type { Row } from '../db/sql.ts';

/**
 * What a suite card runs: the setting as it was when the card was created (`fields.regressionScope`), else the project's
 * current setting, else the defaults (GWP-384).
 */
export function effectiveScope(card: Row, project: Row | null | undefined): RegressionScope {
  const snap = (card.fields as { regressionScope?: unknown } | null | undefined)?.regressionScope;
  return regressionScopeOf(snap ?? project?.regression_scope);
}
