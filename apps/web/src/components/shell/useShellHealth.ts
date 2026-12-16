import { useMe } from '../../api/queries/auth.ts';
import { useSetupChecklist } from '../../api/queries/setup.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { offlineNotice } from '../../lib/workstations.ts';
import { checklistVisible } from '../setup/SetupChecklist.tsx';

export type ShellHealth =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'check'; count: number; offline: number; holds: number }
  | { state: 'setup' }
  | { state: 'ok' };

/**
 * The one line of the sidebar that says whether everything works: offline computers and holds waiting for approval
 * ("things to check"), an unfinished setup, or all fine. Uses data the app already loads; no polling of its own.
 */
export function useShellHealth(holds: number | undefined, now: number = Date.now()): ShellHealth {
  const me = useMe();
  const orgId = me.data?.activeOrg?.id;
  const setup = useSetupChecklist(!!orgId);
  // Presence events refresh the list (ws/socket.ts): the shell adds no 5-second poll on every page.
  const workstations = useWorkstations({ enabled: !!orgId, refetchInterval: false });
  if (!orgId || (setup.isPending && !setup.data) || (workstations.isPending && !workstations.data))
    return { state: 'loading' };
  if ((setup.isError && !setup.data) || (workstations.isError && !workstations.data))
    return { state: 'failed' };
  const offline = (workstations.data ?? []).filter(
    (w) => w.status === 'active' && offlineNotice(w, now) !== null,
  ).length;
  const waiting = holds ?? 0;
  if (offline + waiting > 0) return { state: 'check', count: offline + waiting, offline, holds: waiting };
  if (checklistVisible(setup.data)) return { state: 'setup' };
  return { state: 'ok' };
}
