import type { MaintenanceKind } from '../policy/maintenance.ts';

/**
 * The `aom maintenance` verbs. The runner answers them itself, and only while the maintenance permission is on for the
 * shift's organization; otherwise they take exactly today's path (the box refusal, or the server).
 */
export const MAINTENANCE_RPC = {
  benchmarkStart: 'maintenance.benchmark.start',
  benchmarkStatus: 'maintenance.benchmark.status',
  restoreList: 'maintenance.restore.list',
  restore: 'maintenance.restore',
} as const;

export const KIND_OF: Readonly<Record<string, MaintenanceKind>> = {
  [MAINTENANCE_RPC.benchmarkStart]: 'review.benchmark.main_signin',
  [MAINTENANCE_RPC.benchmarkStatus]: 'review.benchmark.main_signin',
  [MAINTENANCE_RPC.restoreList]: 'tool.folder.restore',
  [MAINTENANCE_RPC.restore]: 'tool.folder.restore',
};

export const isMaintenanceRpc = (method: string): boolean => Object.hasOwn(KIND_OF, method);

/** The maintenance verbs that only read (a run's state, the restore points): a read-only scan keeps them as today. */
export const MAINTENANCE_READ_RPC: ReadonlySet<string> = new Set([
  MAINTENANCE_RPC.benchmarkStatus,
  MAINTENANCE_RPC.restoreList,
]);

/** A maintenance verb that changes the machine: every one not listed as read-only (a read-only scan never reaches it). */
export const isMaintenanceChangeRpc = (method: string): boolean =>
  isMaintenanceRpc(method) && !MAINTENANCE_READ_RPC.has(method);
