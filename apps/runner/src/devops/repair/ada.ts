import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RepairRunPayload } from '@aom/shared';
import type { BranchLedger } from '../../git/branch-ledger.ts';
import { branchMoves } from '../../git/branch-moves.ts';
import { tipStore } from '../../git/pushable-tips.ts';
import { runRepair } from './service.ts';
import type { RepairDeps, RepairResult } from './types.ts';

/**
 * Ada's repair (owner's Card 71): the server's `repair.run` command, sent only after the server measured that DevOps is
 * stuck, offline or itself the problem. This is not a DevOps shift and never goes through `devopsOf` or a shift guard:
 * the registry's own checks are its guard, plus the `ceo` caller rules in `runRepair` (the runner's own allow-list, the
 * per-computer permission, any running shift of the card refuses). Ada's own `aom repair` stays refused (`not_devops`).
 */
export interface AdaRepairHost {
  /** The runner's data folder (`paths.root`). */
  dataDir: string;
  worktreesRoot: string;
  /** The local authority folder. */
  policyRoot: string;
  /** The projects' working branches the runner knows (protected). */
  protectedBranches: string[];
  ledger: BranchLedger;
  /** Is any shift of this card running now (a DevOps shift included)? */
  anyCardShift: (cardRef: string) => boolean;
  /** The per-computer permission (maintenance kind `repair.ada`) for this organization, re-read on every call. */
  permitted: (orgId: string) => boolean;
  sendAudit?: (entry: Record<string, unknown>) => void;
}

/** Builds the repair deps of Ada's repair: the target is the card the server built from its card row. */
export function adaRepairDeps(h: AdaRepairHost, p: RepairRunPayload): RepairDeps {
  return {
    dataDir: h.dataDir,
    worktreesRoot: h.worktreesRoot,
    card: {
      ref: p.card.ref,
      projectKey: p.card.projectKey,
      branch: p.card.branch,
      worktreePath: p.card.worktreePath,
      remoteUrlNormalized: p.card.remoteUrlNormalized,
      ...(p.card.workingBranch ? { workingBranch: p.card.workingBranch } : {}),
    },
    by: {
      shiftId: `ceo:${p.repairRef}`,
      agentId: p.by.agentId,
      ...(p.requestId ? { requestId: p.requestId } : {}),
      kind: 'ceo',
      name: p.by.name,
      ground: p.ground,
    },
    orgId: p.orgId,
    isDevops: false,
    caller: 'ceo',
    adaAllowed: () => h.permitted(p.orgId),
    guard: {
      home: homedir(),
      secretRoots: ['secrets', 'keys', 'config.json'].map((d) => join(h.dataDir, d)),
    },
    privateRoots: [h.dataDir, h.policyRoot],
    protectedBranches: [
      ...new Set([...h.protectedBranches, p.card.workingBranch].filter((b): b is string => !!b)),
    ],
    ledger: h.ledger,
    tips: tipStore(),
    moves: branchMoves(),
    cardShiftActive: h.anyCardShift,
    ...(h.sendAudit ? { sendAudit: h.sendAudit } : {}),
  };
}

/** `repair.run`: runs Ada's named repair and answers with the result (a refusal is a result too). */
export async function adaRepairCommand(h: AdaRepairHost, p: RepairRunPayload): Promise<RepairResult> {
  return runRepair(adaRepairDeps(h, p), { action: p.action, params: p.params });
}
