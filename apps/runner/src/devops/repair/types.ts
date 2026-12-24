import type { RepairActionName, RepairDecision } from '@aom/shared';
import type { z } from 'zod';
import type { BranchLedger } from '../../git/branch-ledger.ts';
import type { BranchMoves } from '../../git/branch-moves.ts';
import type { TipStore } from '../../git/pushable-tips.ts';
import type { RepairState } from './state.ts';

/** The card a DevOps request is about, as the server sent it (`msg.devops.card`). Never from the action's params. */
export interface RepairCard {
  ref: string;
  projectKey: string;
  branch: string;
  worktreePath: string;
  remoteUrlNormalized: string;
  workingBranch?: string;
}

/** Everything the service needs from the supervisor; injected so the flow can be tested on temporary repositories. */
export interface RepairDeps {
  /** The runner's private data folder: backups go to `<dataDir>/repairs`, the audit to `<dataDir>/logs`. */
  dataDir: string;
  /** Where the runner makes card worktrees (`paths.worktrees`). */
  worktreesRoot: string;
  card: RepairCard | null;
  by: { shiftId: string; agentId?: string; requestId?: string };
  orgId?: string;
  /** The caller is a DevOps shift. */
  isDevops: boolean;
  /** A read-only "Scan with DevOps": only `list` and dry-runs. */
  readOnlyScan?: boolean;
  /** The DevOps shift's own guard settings (credential folders). */
  guard: { home: string; secretRoots?: string[] };
  /** The runner's private data, the local authority folder and its installation folder (never touched). */
  privateRoots: string[];
  /** Configured protected branches (the projects' working branches). */
  protectedBranches: string[];
  ledger: BranchLedger;
  tips: TipStore | null;
  moves?: BranchMoves | null;
  /** Is a shift of this card running now (any role)? */
  cardShiftActive?: (cardRef: string) => boolean;
  /** The DevOps card fence: a text when DevOps already changed a card worktree by hand (reverted), else null. */
  fenceCheck?: () => Promise<string | null>;
  /** Restarts the card fence after the repair (snapshot and start time taken after the hold is released). */
  fenceRefresh?: () => Promise<void>;
  /** Sends the audit entry to the server (`devops.audit`, kind `repair`). */
  sendAudit?: (entry: Record<string, unknown>) => void;
  /** Posts the report on the card thread. */
  comment?: (text: string) => Promise<void>;
  /** Minimum age of a stale lock, ms (default 120 s). */
  lockMinAgeMs?: number;
  now?: () => number;
}

/** The resolved target: the card worktree, its clone and the keys the refusals read. */
export interface RepairTarget {
  card: RepairCard;
  worktree: string;
  /** The common git dir of the clone. */
  common: string;
  /** The worktree's own admin dir (`.git/worktrees/<name>`, or the common dir for the main worktree). */
  admin: string;
  clone: string;
  repoKey: string;
  branchRef: string;
  protectedSet: Set<string>;
}

export interface RepairContext {
  deps: RepairDeps;
  target: RepairTarget;
  /** The id of this request: the audit id and the backup id. */
  id: string;
}

export interface RepairTouches {
  /** Full ref names in the clone. */
  refs: string[];
  /** The worktree's HEAD. */
  head: boolean;
  /** The worktree's index. */
  index: boolean;
  /** The tracked content of the worktree (a reset). */
  worktreeFiles: boolean;
  /** Absolute paths of single files the action removes or rewrites. */
  files: string[];
}

export interface RepairPlan {
  touches: RepairTouches;
  describe: string;
  data: Record<string, unknown>;
}

export interface Refusal {
  rule: string;
  text: string;
}

export type PlanResult = RepairPlan | { nothing: string } | { refused: Refusal };

export interface RepairAction<P> {
  name: RepairActionName;
  params: z.ZodType<P>;
  summary: string;
  /** True: the action changes nothing (list). */
  readOnly?: boolean;
  plan(ctx: RepairContext, p: P): Promise<PlanResult>;
  apply(ctx: RepairContext, plan: RepairPlan): Promise<void>;
  verify(ctx: RepairContext, plan: RepairPlan): Promise<string | null>;
  /** After a verified apply (undo: mark the undone manifest). */
  after?(ctx: RepairContext, plan: RepairPlan): Promise<void>;
}

export interface RepairResult {
  id: string;
  action: string;
  decision: RepairDecision;
  refusal?: Refusal;
  report: string;
  before?: RepairState;
  after?: RepairState;
  backupPath?: string;
}
