import { type CrewId, crewPreset, getBuiltinRole, type HireCrewRequest } from '@aom/shared';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { useAgents } from '../../api/queries/agents.ts';
import { useMe } from '../../api/queries/auth.ts';
import { useAiSeats, useHireCrew } from '../../api/queries/crews.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { agentWarning, isRuntimeUnsandboxed, sandboxReasonOf, writeLimitCheck } from '../../lib/sandbox.ts';
import { SandboxWarning } from '../SandboxWarning.tsx';
import { Button, Dialog, ErrorBox, Select } from '../ui.tsx';
import { WriteLimitNotice } from '../WriteLimitNotice.tsx';
import { AiPlanCard } from './AiPlanCard.tsx';
import { CrewPicker } from './CrewPicker.tsx';
import {
  ANY_PROJECT,
  CREW_DIALOG_HELP,
  DO_THIS,
  HIRE_CREW,
  HIRE_THE_CREW,
  NO_COMPUTER_ROW,
  PICK_A_PROJECT,
  PROJECT_LABEL,
  UNSANDBOXED_ACK,
} from './words.ts';

/** The crew's default runtime on a real computer; the server hires every role on its own default model. */
const CREW_RUNTIME = 'claude-code';

/** "Hire a crew": one call hires every agent of the chosen crew, all or nothing. */
export function CrewHireDialog({
  open,
  onOpenChange,
  initialCrew = 'product',
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initialCrew?: CrewId;
}) {
  const [crewId, setCrewId] = useState<CrewId>(initialCrew);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [ackedFor, setAckedFor] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const seats = useAiSeats();
  const hire = useHireCrew();
  const stations = useWorkstations();
  const projects = useProjects();
  const agents = useAgents();
  const me = useMe();
  const activeOrg = me.data?.activeOrg ?? null;
  const manager = activeOrg?.role === 'owner' || activeOrg?.role === 'admin';
  const orgProjects = (projects.data ?? []).filter((p) => !activeOrg || p.orgId === activeOrg.id);
  const effectiveProject = projectId ?? orgProjects[0]?.id ?? '';
  // The server picks the same computer: yours, connected first.
  const station = [...(stations.data ?? [])]
    .filter((w) => w.status === 'active')
    .sort((a, b) => Number(b.connected) - Number(a.connected))[0];
  const devops = agents.data?.find(
    (a) => a.isDevops && a.workstationId === station?.id && a.status === 'active',
  );
  const unsandboxed = !!station && isRuntimeUnsandboxed(station.runtimes, CREW_RUNTIME);
  const ackKey = station?.id ?? '';
  const acked = ackedFor === ackKey;
  const preset = crewPreset(crewId);
  // path-limited edit: the crew is one transaction, so one agent (the architect, the writer) that cannot be placed blocks it
  const checks = station
    ? preset.slots.map((s) => {
        const role = getBuiltinRole(s.roleKey);
        return role
          ? writeLimitCheck(station.runtimes, CREW_RUNTIME, {
              roleKey: role.key,
              permissions: role.permissions,
            })
          : null;
      })
    : [];
  const writeLimit = {
    problem: checks.find((c) => c?.problem)?.problem ?? null,
    unknown: checks.some((c) => c?.unknown),
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!station) errs.station = NO_COMPUTER_ROW;
    if (writeLimit.problem) errs.station = writeLimit.problem;
    if (!manager && !effectiveProject) errs.project = PICK_A_PROJECT;
    if (unsandboxed && !acked)
      errs.sandbox = 'Confirm that you accept hiring onto a computer without a private space';
    setErrors(errs);
    if (Object.keys(errs).length || !station) return;
    const body: HireCrewRequest = {
      crewId,
      workstationId: station.id,
      ...(effectiveProject ? { projectId: effectiveProject } : {}),
      ...(unsandboxed ? { acknowledgeUnsandboxed: true } : {}),
    };
    hire.mutate(body, { onSuccess: () => onOpenChange(false) });
  };

  const busy = hire.isPending;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!busy) onOpenChange(o);
      }}
      title={HIRE_CREW}
      description={CREW_DIALOG_HELP}
      size="lg"
    >
      <form onSubmit={submit} noValidate aria-label={HIRE_CREW} className="flex flex-col gap-3">
        {stations.data && !station && (
          <p
            data-testid="crew-no-computer"
            className="flex flex-wrap items-center gap-2 rounded-control border border-line bg-sunken px-3 py-2 text-sm"
          >
            <span className="text-fg">{NO_COMPUTER_ROW}</span>
            <Link to="/settings/computers" className="font-medium text-brand-text hover:underline">
              {DO_THIS}
            </Link>
          </p>
        )}
        <Select
          label={PROJECT_LABEL}
          value={effectiveProject}
          disabled={busy}
          onChange={(e) => setProjectId(e.target.value)}
          error={errors.project}
        >
          {manager && <option value="">{ANY_PROJECT}</option>}
          {orgProjects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.key} {p.name}
            </option>
          ))}
        </Select>
        <CrewPicker
          value={crewId}
          onChange={setCrewId}
          seats={seats}
          computerName={station?.name}
          devopsName={devops?.name}
          disabled={busy}
        />
        <AiPlanCard crew={preset} seats={seats} />
        <WriteLimitNotice {...writeLimit} testId="crew-write-limit" />
        {unsandboxed && station && (
          <div className="flex flex-col gap-2" data-testid="crew-unsandboxed">
            <SandboxWarning testId="crew-sandbox-warning" role="alert" lead="Warning:">
              {agentWarning(station.name, sandboxReasonOf(station.runtimes, CREW_RUNTIME))}
            </SandboxWarning>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={acked}
                onChange={(e) => setAckedFor(e.target.checked ? ackKey : '')}
                className="mt-1"
              />
              <span>{UNSANDBOXED_ACK(station.name)}</span>
            </label>
            {errors.sandbox && (
              <p role="alert" className="text-sm text-danger">
                {errors.sandbox}
              </p>
            )}
          </div>
        )}
        <ErrorBox error={hire.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!station || !!writeLimit.problem}>
            {HIRE_THE_CREW}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
