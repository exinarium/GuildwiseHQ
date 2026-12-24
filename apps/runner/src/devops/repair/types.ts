import type { RepairActionName, RepairCheck, RepairDecision } from '@aom/shared';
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
  /** The project's sub folder in the repository (where `reinstall-packages` installs). */
  projectPath?: string;
  /** What `restart-check` may run for this card, as the server listed it. Absent: an older server. */
  repairChecks?: RepairCheck[];
}

/** Evidence that a shift has stopped, or why it still counts as running (`clear-stopped-shift`). */
export type StopEvidence =
  | {
      stopped: true;
      cardRef: string;
      kind: string;
      projectKey?: string;
      leftovers: string[];
      record: Record<string, unknown>;
    }
  | { stopped: false; why: string };

/** The result of one restarted check (`restart-check`). */
export interface RepairCheckRun {
  status: 'passed' | 'failed' | 'error' | 'timeout' | 'skipped';
  summary: string;
  durationMs: number;
  logPath?: string;
}

/** What the supervisor gives the shift and check repairs (GWP-598). */
export interface ShiftControl {
  /** The shift ids the runner holds for a card that count as stopped now. */
  stoppedShifts(cardRef: string): string[];
  /** Is shift `S` stopped (no process, past the grace period, no report in flight)? */
  stopEvidence(shiftId: string): StopEvidence;
  /** Re-checks and clears what a stopped shift left; the list of what was cleared, or the reason it still runs. */
  clearStopped(shiftId: string): { cleared: string[] } | { running: string };
  /** Is a dependency install running in this folder (`aom devops install`)? */
  installRunning?(dir: string): boolean;
  /** Runs one check of the card in the check sandbox, offline, without the shift cache. */
  runRepairCheck?(input: {
    check: RepairCheck;
    worktree: string;
    headSha: string;
    logDir: string;
    signal: AbortSignal;
    /** The card's base (its changed paths narrow a unit run as in a handoff). */
    baseBranch?: string;
  }): Promise<RepairCheckRun>;
}

/** One frozen install step of `reinstall-packages`. */
export interface InstallStep {
  /** Folder relative to the worktree. */
  dir: string;
  tool: 'pnpm' | 'npm' | 'yarn' | 'bun';
  args: string[];
}

/** Runs the frozen, offline install steps in the check sandbox (injected; the supervisor uses the run-step launcher). */
export type InstallRunner = (input: {
  worktree: string;
  steps: InstallStep[];
  signal: AbortSignal;
}) => Promise<Array<{ label: string; ok: boolean; ms: number; output: string }>>;

/** Everything the service needs from the supervisor; injected so the flow can be tested on temporary repositories. */
export interface RepairDeps {
  /** The runner's private data folder: backups go to `<dataDir>/repairs`, the audit to `<dataDir>/logs`. */
  dataDir: string;
  /** Where the runner makes card worktrees (`paths.worktrees`). */
  worktreesRoot: string;
  card: RepairCard | null;
  by: {
    shiftId: string;
    agentId?: string;
    requestId?: string;
    /** `ceo`: Ada ran it through the server's `repair.run`; absent: a DevOps shift. */
    kind?: 'devops' | 'ceo';
    name?: string;
    /** Why Ada could run it: the ground the server measured. */
    ground?: 'stuck' | 'offline' | 'devops_problem';
  };
  orgId?: string;
  /** The caller is a DevOps shift. */
  isDevops: boolean;
  /**
   * Who calls: a DevOps shift (`aom repair`, default) or Ada through the server's `repair.run` command. A `ceo` caller may
   * run only the runner's own `CEO_ALLOWED` list, only with the per-computer permission, and never while any shift of
   * the card runs.
   */
  caller?: 'devops' | 'ceo';
  /** For a `ceo` caller: is the per-computer permission (maintenance kind `repair.ada`) on? Read on every call. */
  adaAllowed?: () => boolean;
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
  /** Is a shift of this card running now (any role)? `except`: shift ids that do not count (a stopped one). */
  cardShiftActive?: (cardRef: string, except?: ReadonlySet<string>) => boolean;
  /** The supervisor's shift and check control (clear-stopped-shift, restart-check). */
  shifts?: ShiftControl;
  /** Runs reinstall-packages' install steps. */
  install?: InstallRunner;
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
  /** Aborted when a long action runs out of its budget. */
  signal?: AbortSignal;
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
  /** Set: `undo` refuses this action's records with `cannot_undo` and this reason; the report has no undo hint. */
  undoable?: { reason: string };
  /**
   * Action-owned backup, after the generic one and before `apply`: writes what it keeps under `dir` (or its own
   * folder) and returns the manifest's `extra`. A throw means `backup_failed` and nothing runs.
   */
  backupExtra?(ctx: RepairContext, plan: RepairPlan, dir: string): Promise<Record<string, unknown>>;
  /** Puts back what `backupExtra` kept (rollback and undo); the differences left (empty: restored). */
  restoreExtra?(ctx: RepairContext, extra: Record<string, unknown>): Promise<string[]>;
  /** A long action: the clone lock is released after the backup; apply runs with the worktree held, in the budget. */
  long?: { budgetMs: number };
  /** Holder ids (shift ids) the "a shift works in the folder" rule ignores for this request. */
  busyExcept?(deps: RepairDeps, params: P): Promise<string[]>;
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
  /** The rpc's answer for a long action that runs on in the background (not audited; its end is). */
  started?: boolean;
}
