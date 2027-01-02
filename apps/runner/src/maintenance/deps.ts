import type { MaintenanceAction } from '@aom/shared';
import type { MaintenanceKind } from '../policy/maintenance.ts';

/**
 * What the code acting under the maintenance permission needs from the runner: the grant check (a fresh read of the
 * policy on every call) and the DevOps log writer.
 */
export interface MaintenanceDeps {
  /** Why the action is refused for this organization (null: allowed). Reads the policy on every call. */
  refusal: (orgId: string, kind: MaintenanceKind) => string | null;
  /** One DevOps log entry of an action done or refused under the permission. */
  log: (entry: {
    orgId: string;
    sessionRef: string;
    shiftKind?: 'devops' | 'release_prep';
    rule: string;
    command: string;
    maintenance: MaintenanceAction;
  }) => void;
  /** A vault clone on this computer under the vault's lock (null: that vault is not configured here). */
  withVault?: <T>(vaultId: string, fn: (dir: string) => Promise<T>) => Promise<T> | null;
}

/** One shift's view of the permission for one action kind. */
export interface MaintenanceScope {
  orgId: string;
  /** Checks the grant again (switching it off stops the action before its next step). */
  refusal: () => string | null;
  /** Logs the action's result (refused, written, ...). */
  log: (command: string, maintenance: MaintenanceAction) => void;
}

export function maintenanceScope(
  deps: MaintenanceDeps,
  orgId: string,
  kind: MaintenanceKind,
  shiftId: string,
): MaintenanceScope {
  return {
    orgId,
    refusal: () => deps.refusal(orgId, kind),
    log: (command, maintenance) =>
      deps.log({
        orgId,
        sessionRef: shiftId,
        shiftKind: 'devops',
        rule: `maintenance:${kind}`,
        command,
        maintenance,
      }),
  };
}
