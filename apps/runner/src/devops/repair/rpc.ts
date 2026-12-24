import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ServerToRunnerOf } from '@aom/shared';
import type { BranchLedger } from '../../git/branch-ledger.ts';
import { branchMoves } from '../../git/branch-moves.ts';
import { tipStore } from '../../git/pushable-tips.ts';
import { runRepair } from './service.ts';
import type { RepairCard, RepairDeps, RepairResult } from './types.ts';

type ShiftStartMsg = ServerToRunnerOf<'shift.start'>;

/** What the supervisor gives the repair rpc of one DevOps shift. */
export interface RepairRpcHost {
  msg: ShiftStartMsg;
  /** The runner's data folder (`paths.root`). */
  dataDir: string;
  worktreesRoot: string;
  /** The local authority folder. */
  policyRoot: string;
  ledger: BranchLedger;
  readOnlyScan: boolean;
  cardShiftActive: (cardRef: string) => boolean;
  fenceCheck?: () => Promise<string | null>;
  fenceRefresh?: () => Promise<void>;
  /** Sends one audit entry to the server; absent when the server does not store `repair` entries. */
  sendAudit?: (entry: Record<string, unknown>) => void;
  comment?: (text: string) => Promise<void>;
}

/** The card a DevOps shift's request is for, as the server sent it; null when it is not a card request. */
export function repairCardOf(msg: ShiftStartMsg): RepairCard | null {
  const c = msg.kind === 'devops' ? msg.devops?.card : undefined;
  if (!c?.branch || !c.worktreePath || !c.remoteUrlNormalized || !c.project?.key) return null;
  return {
    ref: c.ref,
    projectKey: c.project.key,
    branch: c.branch,
    worktreePath: c.worktreePath,
    remoteUrlNormalized: c.remoteUrlNormalized,
    ...(c.workingBranch ? { workingBranch: c.workingBranch } : {}),
  };
}

/** Builds the repair deps of a DevOps shift (the target is always the request's own card). */
export function repairDepsFor(h: RepairRpcHost): RepairDeps {
  const { msg } = h;
  const isDevops = msg.kind === 'devops' && msg.agent.isDevops === true;
  return {
    dataDir: h.dataDir,
    worktreesRoot: h.worktreesRoot,
    card: repairCardOf(msg),
    by: {
      shiftId: msg.shiftId,
      agentId: msg.agent.agentId,
      ...(msg.devops?.requestId ? { requestId: msg.devops.requestId } : {}),
    },
    ...(msg.orgId ? { orgId: msg.orgId } : {}),
    isDevops,
    readOnlyScan: h.readOnlyScan,
    guard: {
      home: homedir(),
      secretRoots: ['secrets', 'keys', 'config.json'].map((d) => join(h.dataDir, d)),
    },
    privateRoots: [h.dataDir, h.policyRoot],
    protectedBranches: [msg.brief.project.workingBranch, msg.worktree?.baseBranch].filter(
      (b): b is string => !!b,
    ),
    ledger: h.ledger,
    tips: tipStore(),
    moves: branchMoves(),
    cardShiftActive: h.cardShiftActive,
    ...(h.fenceCheck ? { fenceCheck: h.fenceCheck } : {}),
    ...(h.fenceRefresh ? { fenceRefresh: h.fenceRefresh } : {}),
    ...(h.sendAudit ? { sendAudit: h.sendAudit } : {}),
    ...(h.comment ? { comment: h.comment } : {}),
  };
}

/** `aom repair`: runs the named action and answers with the result (a refusal is a result too, never an rpc error). */
export async function repairRpc(h: RepairRpcHost, params: unknown): Promise<RepairResult> {
  return runRepair(repairDepsFor(h), params);
}
