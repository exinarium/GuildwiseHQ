import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { REPAIR_ID, type ServerToRunnerOf } from '@aom/shared';
import type { BranchLedger } from '../../git/branch-ledger.ts';
import { branchMoves } from '../../git/branch-moves.ts';
import { tipStore } from '../../git/pushable-tips.ts';
import { detectLayout } from '../../update/layout.ts';
import { repairJobStatus, trackRepairJob } from './jobs.ts';
import { runRepair } from './service.ts';
import type { InstallRunner, RepairCard, RepairDeps, RepairResult, ShiftControl } from './types.ts';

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
  cardShiftActive: (cardRef: string, except?: ReadonlySet<string>) => boolean;
  /** The supervisor's shift and check control (clear-stopped-shift, restart-check). */
  shifts?: ShiftControl;
  /** Runs reinstall-packages' frozen install steps in the check sandbox. */
  install?: InstallRunner;
  fenceCheck?: () => Promise<string | null>;
  fenceRefresh?: () => Promise<void>;
  /** Sends one audit entry to the server; absent when the server does not store `repair` entries. */
  sendAudit?: (entry: Record<string, unknown>) => void;
  comment?: (text: string) => Promise<void>;
  /** The runner's own installation folders (default `runnerInstallRoots()`): never a repair target. */
  installRoots?: string[];
}

/**
 * The runner's own installation folder: the install root holding every version (`<root>/<version>/aom-runner`, with
 * `current` and `previous`) when this process runs from an installed layout, else the package folder it runs from.
 */
export function runnerInstallRoots(entryFile: string | undefined = process.argv[1]): string[] {
  if (!entryFile) return [];
  const layout = detectLayout(entryFile);
  if (layout) return [layout.root];
  try {
    return [dirname(dirname(realpathSync(entryFile)))];
  } catch {
    return [];
  }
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
    ...(c.projectPath ? { projectPath: c.projectPath } : {}),
    ...(c.repairChecks ? { repairChecks: c.repairChecks } : {}),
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
    privateRoots: [h.dataDir, h.policyRoot, ...(h.installRoots ?? runnerInstallRoots())],
    protectedBranches: [msg.brief.project.workingBranch, msg.worktree?.baseBranch].filter(
      (b): b is string => !!b,
    ),
    ledger: h.ledger,
    tips: tipStore(),
    moves: branchMoves(),
    cardShiftActive: h.cardShiftActive,
    ...(h.shifts ? { shifts: h.shifts } : {}),
    ...(h.install ? { install: h.install } : {}),
    ...(h.fenceCheck ? { fenceCheck: h.fenceCheck } : {}),
    ...(h.fenceRefresh ? { fenceRefresh: h.fenceRefresh } : {}),
    ...(h.sendAudit ? { sendAudit: h.sendAudit } : {}),
    ...(h.comment ? { comment: h.comment } : {}),
  };
}

/**
 * `aom repair`: runs the named action and answers with the result (a refusal is a result too, never an rpc error). A long
 * action answers `started` once its backup is written and runs on in the background (`aom repair status --id`).
 */
export async function repairRpc(h: RepairRpcHost, params: unknown): Promise<RepairResult> {
  let started: ((r: RepairResult) => void) | undefined;
  const early = new Promise<RepairResult>((resolve) => {
    started = resolve;
  });
  const action = String((params as { action?: unknown } | null)?.action ?? '').slice(0, 60);
  const run = runRepair(repairDepsFor(h), params, {
    onStarted: (id) => {
      trackRepairJob(id, action, run);
      started?.({
        id,
        action,
        decision: 'nothing_to_do',
        started: true,
        report: `${action} started; follow it with aom repair status --id ${id} --wait 10`,
      });
    },
  });
  return Promise.race([run, early]);
}

/** `aom repair status --id`: the end result of a long repair, or that it still runs. */
export function repairStatusRpc(params: unknown): ReturnType<typeof repairJobStatus> | { error: string } {
  const id = (params as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || !REPAIR_ID.test(id))
    return { error: 'usage: aom repair status --id <repair id>' };
  return repairJobStatus(id);
}
