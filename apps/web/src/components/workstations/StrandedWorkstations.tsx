import { useState } from 'react';
import { useAgentHomes } from '../../api/queries/agent-move.ts';
import { useCanManageOrg } from '../../lib/orgRole.ts';
import { unlinkReasonText } from '../../lib/unlinkReason.ts';
import { MoveAllAgentsDialog } from '../agents/MoveAllAgentsDialog.tsx';
import { Button } from '../ui.tsx';
import { RetireWorkstationDialog } from './RetireWorkstationDialog.tsx';

/** Owner/Admin: workstations that were unpaired but still hold the organization's agents; retiring one hands them over. */
export function StrandedWorkstations() {
  const canManage = useCanManageOrg();
  const homes = useAgentHomes(canManage);
  const [retire, setRetire] = useState<{ id: string; name: string } | null>(null);
  const [movingAll, setMovingAll] = useState<{ id: string; name: string } | null>(null);
  const stranded = (homes.data ?? []).filter((h) => h.status === 'unlinked' && h.agentCount > 0);
  if (!canManage || (stranded.length === 0 && !movingAll)) return null;
  // The dialog stays mounted while a move is open: moving the last worker empties the homes row, and the result must stay.
  return (
    <section className="mt-6" data-testid="stranded-workstations" aria-labelledby="stranded-title">
      <h2 id="stranded-title" className="mb-2 text-sm font-medium">
        Removed computers that still have agents
      </h2>
      <ul className="flex flex-col gap-2">
        {stranded.map((h) => (
          <li
            key={h.id}
            className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <span className="flex flex-col gap-0.5">
              <span>
                {h.name} ({h.ownerName}), {h.agentCount} {h.agentCount === 1 ? 'agent' : 'agents'}
              </span>
              {unlinkReasonText(h.unlinkedBy) && (
                <span className="text-xs text-muted" data-testid="stranded-reason">
                  {unlinkReasonText(h.unlinkedBy)}
                </span>
              )}
            </span>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Move all agents from ${h.name}`}
                onClick={() => setMovingAll({ id: h.id, name: h.name })}
              >
                Move all agents from this computer
              </Button>
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Hand over agents of ${h.name}`}
                onClick={() => setRetire({ id: h.id, name: h.name })}
              >
                Hand over agents
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <RetireWorkstationDialog workstation={retire} onClose={() => setRetire(null)} />
      <MoveAllAgentsDialog
        key={movingAll?.id ?? 'none-all'}
        source={movingAll}
        onClose={() => setMovingAll(null)}
      />
    </section>
  );
}
