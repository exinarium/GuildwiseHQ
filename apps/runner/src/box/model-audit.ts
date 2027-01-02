import type { ShiftStartInput } from '../adapters/types.ts';
import type { LedgerOptions } from './model-ledger.ts';

/** The DevOps audit sink of a boxed shift's model ledger, with the shift it belongs to. */
export interface BoxModelAudit {
  sink: NonNullable<ShiftStartInput['boxAudit']>;
  sessionRef: string;
  shiftKind: 'devops' | 'release_prep';
}

/**
 * The model-call audit of a boxed DevOps shift (every runtime: one function, so every box's entries have the same fields),
 * or undefined when the runner attached none (a chat turn, a non-DevOps shift).
 */
export function boxAuditOf(input: ShiftStartInput): BoxModelAudit | undefined {
  if (!input.boxAudit) return undefined;
  return {
    sink: input.boxAudit,
    sessionRef: input.shiftId,
    shiftKind:
      input.devopsGuard?.shiftKind === 'release_prep' || input.kind === 'release_prep'
        ? 'release_prep'
        : 'devops',
  };
}

/** The ledger options of an audit (none: a ledger that records nothing). */
export function ledgerAuditOptions(audit: BoxModelAudit | undefined): LedgerOptions {
  return audit ? { audit: audit.sink, sessionRef: audit.sessionRef, shiftKind: audit.shiftKind } : {};
}
