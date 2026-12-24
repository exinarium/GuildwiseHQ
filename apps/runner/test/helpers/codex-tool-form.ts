import { RUNTIME_GUARANTEES, type RuntimeGuarantees } from '@aom/shared';
import { afterAll, beforeAll } from 'vitest';

/**
 * GWP-576: DevOps on Codex is refused for its tool form (`devopsBoxRefused`). The tests of the Codex DevOps box itself (its
 * launch, its guard shell, its proof) run with that one refusal lifted for the enclosing describe block, as they will once the
 * audited model route reads that form, and it is put back afterwards. Every other refusal stays.
 */
export function liftCodexToolFormRefusal(): void {
  const row = RUNTIME_GUARANTEES.codex as RuntimeGuarantees;
  let saved: string | undefined;
  beforeAll(() => {
    saved = row.devopsBoxRefused;
    delete row.devopsBoxRefused;
  });
  afterAll(() => {
    if (saved !== undefined) row.devopsBoxRefused = saved;
  });
}
