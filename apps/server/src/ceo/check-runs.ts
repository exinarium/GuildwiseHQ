import type { CheckRunRecord } from '@aom/shared';
import type { Queryable } from '../db/sql.ts';

/**
 * The lookup of a check run (the owner's Card 69). The CEO's finish with a gap needs one for a security criterion or a
 * check that never ran. Until the check-run service provides it (`ctx.services.checkRuns`), those gaps are refused,
 * never skipped.
 */
export interface CheckRunLookup {
  find(db: Queryable, orgId: string, runId: string): Promise<CheckRunRecord | null>;
}
