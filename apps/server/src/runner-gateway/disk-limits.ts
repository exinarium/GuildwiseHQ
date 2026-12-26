import { DISK_GUARD_CAPABILITY, type DiskLimitsWire, GIB } from '@aom/shared';
import { exec, one, type Queryable } from '../db/sql.ts';

/** The owner's low-disk limits on a workstation row, in bytes for the runner (null: not chosen). */
export const diskLimitsWire = (row: {
  disk_warn_gb?: number | null;
  disk_stop_gb?: number | null;
}): DiskLimitsWire => ({
  warnBytes: row.disk_warn_gb == null ? null : Math.round(Number(row.disk_warn_gb) * GIB),
  stopBytes: row.disk_stop_gb == null ? null : Math.round(Number(row.disk_stop_gb) * GIB),
});

/** Drops `disk.limits` commands still waiting: a newer value (or `welcome`, which carries the setting) replaces them. */
export async function dropStaleDiskLimitCommands(db: Queryable, workstationId: string): Promise<void> {
  await exec(
    db,
    `UPDATE runner_commands SET status='failed', last_error='superseded' WHERE workstation_id=$1 AND type='disk.limits' AND status IN ('pending','sent')`,
    [workstationId],
  );
}

/** Whether the workstation's runner applies disk limits (it announced `disk-guard:1`); null when it never connected. */
export async function runnerAppliesDiskLimits(db: Queryable, workstationId: string): Promise<boolean | null> {
  const r = await one(db, 'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
    workstationId,
  ]);
  return r ? ((r.capabilities ?? []) as string[]).includes(DISK_GUARD_CAPABILITY) : null;
}
