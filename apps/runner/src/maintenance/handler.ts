import { realpathSync } from 'node:fs';
import type { RestorePoint, RestorePoints } from '../box/restore-points.ts';
import type { MaintenanceKind } from '../policy/maintenance.ts';
import type { Answer, BenchmarkService } from './benchmark.ts';
import type { MaintenanceLogEvent } from './log.ts';
import { KIND_OF, MAINTENANCE_RPC } from './rpc.ts';
import { bytesText, MAINTENANCE_DEVOPS_WORDS as W } from './words.ts';

/**
 * The runner side of the `aom maintenance` verbs. The supervisor calls `handle` only after the maintenance permission
 * allowed the verb's kind for the shift's organization; every check here runs again (the permission is read on each).
 */
const RESTORE: MaintenanceKind = 'tool.folder.restore';

export interface MaintenanceShift {
  shiftId: string;
  orgId: string;
  requestId: string;
  /** The request card's repository (normalized remote). */
  remoteNormalized: string;
  /** The shift's request folder, where the benchmark output is copied at its end (null: none). */
  requestDir?: string | null;
  /** The working branch of the request card's repository (null: the server sent none; the benchmark is refused). */
  workingBranch?: string | null;
}

export interface MaintenanceServiceDeps {
  allowed: (orgId: string, kind: MaintenanceKind) => boolean;
  log: (e: MaintenanceLogEvent) => void;
  benchmark: BenchmarkService;
  points: RestorePoints;
  /** Why a tool folder cannot be swapped now (an outside run, a toolchain writer, a tool-box install); null: free. */
  busy: () => string | null;
  /** Runs `fn` while no toolchain writer can start (null: one is live). */
  withNoWriter: <T>(fn: () => T) => T | null;
  /** Folders directly in a guarded root its hash leaves out (`<tcRoot>/devops`). */
  excludeOf: (folder: string) => string[];
  /** After a restore: the pins are checked again (never written). */
  afterRestore: (folder: string) => void;
}

/** What an approved outside DevOps run can write (recorded before it starts, under the permission only). */
export interface OutsideRunWrites {
  shiftId: string;
  orgId: string;
  requestId: string;
  /** The guarded tool folders the run can write. */
  folders: string[];
}

const no = (error: string): Answer => ({ ok: false, error });
const h12 = (h: string) => h.slice(0, 12);

export class MaintenanceService {
  constructor(private readonly d: MaintenanceServiceDeps) {}

  allowed(orgId: string, method: string): boolean {
    const kind = KIND_OF[method];
    return !!kind && this.d.allowed(orgId, kind);
  }

  async handle(s: MaintenanceShift, method: string, params: Record<string, unknown>): Promise<Answer> {
    switch (method) {
      case MAINTENANCE_RPC.benchmarkStart:
        return this.d.benchmark.start({
          orgId: s.orgId,
          shiftId: s.shiftId,
          requestId: s.requestId,
          remoteNormalized: s.remoteNormalized,
          requestDir: s.requestDir ?? null,
          workingBranch: s.workingBranch ?? null,
          params,
        });
      case MAINTENANCE_RPC.benchmarkStatus:
        return this.d.benchmark.status({ orgId: s.orgId, shiftId: s.shiftId, params });
      case MAINTENANCE_RPC.restoreList:
        if (!this.d.allowed(s.orgId, RESTORE))
          return no('the maintenance permission is off for this organization on this computer');
        return {
          ok: true,
          result: {
            points: this.d.points.list(s.orgId).map((p) => ({
              id: p.id,
              folder: p.folder,
              at: p.at,
              hash: h12(p.hash),
              bytes: p.bytes,
            })),
          },
        };
      case MAINTENANCE_RPC.restore:
        return this.restore(s, params);
      default:
        return no(`\`${method}\` is not a maintenance action`);
    }
  }

  private refuseRestore(s: MaintenanceShift, folder: string, reason: string): Answer {
    this.d.log({
      shiftId: s.shiftId,
      orgId: s.orgId,
      kind: RESTORE,
      decision: 'refused',
      text: `Tool folder restore refused under the maintenance permission: ${folder || '(no folder)'}: ${reason}`,
    });
    return no(reason);
  }

  private async restore(s: MaintenanceShift, params: Record<string, unknown>): Promise<Answer> {
    const folder = typeof params.folder === 'string' ? params.folder : '';
    const pointId = typeof params.point === 'string' ? params.point : undefined;
    if (!folder.startsWith('/') || folder.length > 4000)
      return this.refuseRestore(s, folder, 'name the folder by its full path with --folder');
    if (!this.d.allowed(s.orgId, RESTORE))
      return this.refuseRestore(
        s,
        folder,
        'the maintenance permission is off for this organization on this computer',
      );
    const found = this.d.points.find(folder, s.orgId, pointId);
    if ('refusal' in found)
      return this.refuseRestore(
        s,
        folder,
        found.refusal === 'over_cap' ? W.overCap(bytesText(this.d.points.maxBytes)) : W.noPoint,
      );
    const busy = this.d.busy();
    if (busy) return this.refuseRestore(s, folder, busy);
    const point: RestorePoint = found;
    // the copies are checked and the tree is built without any lock; only the swap holds the writer lock, and an
    // outside run that started meanwhile is checked for again right before it
    let busyAtSwap: string | null = null;
    const done = await this.d.points.restore(point, this.d.excludeOf(point.folder), (fn) => {
      busyAtSwap = this.d.busy();
      return busyAtSwap ? null : this.d.withNoWriter(fn);
    });
    if (!done)
      return this.refuseRestore(
        s,
        folder,
        busyAtSwap ?? 'a tool install is writing the tool folders now; try again when it ends',
      );
    const head = `Tool folder put back under the maintenance permission: ${point.folder}, tree hash before ${h12(done.before ?? '') || '(unknown)'}, after ${h12(done.after ?? '') || '(unknown)'}, recorded ${h12(point.hash)} (${point.at})`;
    if (!done.ok) {
      this.d.log({
        shiftId: s.shiftId,
        orgId: s.orgId,
        kind: RESTORE,
        decision: 'allowed',
        text: `${head}, result failed: ${done.reason}`,
      });
      return no(`The folder was not put back: ${done.reason}. It is as it was before.`);
    }
    try {
      this.d.afterRestore(realpathSync(point.folder));
    } catch {
      // the pins are read again on the next check anyway
    }
    this.d.log({
      shiftId: s.shiftId,
      orgId: s.orgId,
      kind: RESTORE,
      decision: 'allowed',
      text: `${head}, result done; the replaced content is in ${done.replaced}`,
    });
    return {
      ok: true,
      result: {
        folder: point.folder,
        hash: point.hash,
        before: done.before,
        after: done.after,
        replaced: done.replaced,
        recorded: point.at,
      },
    };
  }

  /** Before an approved outside run starts: restore points of the tool folders it can write (only with the permission on). */
  async recordOutsideRun(run: OutsideRunWrites): Promise<void> {
    if (!this.d.allowed(run.orgId, RESTORE)) return;
    for (const folder of [...new Set(run.folders)]) {
      let r: Awaited<ReturnType<RestorePoints['record']>>;
      try {
        r = await this.d.points.record(folder, run, this.d.excludeOf(folder));
      } catch (err) {
        r = { kind: 'not_recorded', reason: err instanceof Error ? err.message : String(err) };
      }
      this.d.log({
        shiftId: run.shiftId,
        orgId: run.orgId,
        kind: RESTORE,
        decision: 'allowed',
        text:
          r.kind === 'recorded'
            ? `Tool folder state recorded under the maintenance permission before a DevOps run: ${r.point.folder} ${h12(r.point.hash)}`
            : `Tool folder state not recorded under the maintenance permission before a DevOps run: ${folder}: ${r.reason}`,
      });
    }
  }

  /** At the end of an outside run: unchanged points are dropped, changed ones kept for a restore. */
  async endOutsideRun(shiftId: string): Promise<void> {
    try {
      await this.d.points.markEnd(shiftId, this.d.excludeOf);
    } catch {
      // the index stays as it was; nothing is restorable from an unmarked point
    }
  }

  enforceGrant(): void {
    this.d.benchmark.enforceGrant();
  }

  markStale(): void {
    this.d.benchmark.markStale();
  }
}
