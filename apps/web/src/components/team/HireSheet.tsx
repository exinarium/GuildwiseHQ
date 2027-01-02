import { agentPlacementProblem, isBusinessRoleKey, roleGroupInView, withCeoName } from '@aom/shared';
import { type FormEvent, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useAgents, useHire, useNameSuggestions, useRoles } from '../../api/queries/agents.ts';
import { useMe } from '../../api/queries/auth.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { getLastProjectKey } from '../../lib/lastProject.ts';
import { useBusinessView } from '../../lib/orgMode.ts';
import { agentWarning, isRuntimeUnsandboxed, sandboxReasonOf, writeLimitCheck } from '../../lib/sandbox.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { ModelSelect, toChoice, unionExtras } from '../ModelSelect.tsx';
import { SandboxWarning } from '../SandboxWarning.tsx';
import {
  Button,
  Callout,
  Dialog,
  Disclosure,
  ErrorBox,
  Select,
  Skeleton,
  TextInput,
  useToast,
} from '../ui.tsx';
import { WriteLimitNotice } from '../WriteLimitNotice.tsx';
import { isOfficeOnly, OfficeRefusalNotice } from '../workstations/OfficeOnly.tsx';
import type { HirePrefill } from './AdaSuggestion.tsx';
import { leastBusyComputer } from './defaults.ts';
import { roleLineOf } from './roleLines.ts';
import {
  ALL_PROJECTS,
  CANCEL,
  DO_THIS,
  HIRE,
  joinedAs,
  MORE_HINT,
  MORE_ROLES,
  MORE_SUMMARY,
  NAME,
  NO_CHARGE,
  NO_COMPUTER_ROW,
  NO_PROJECT_PICK,
  ROLE,
  SHEET_TITLE,
  SHIELD,
  WORKS_ON,
} from './words.ts';

const ANY = '__any';

/** The reduced hire sheet: role, name and project; model, effort and computer sit under "more". Hires through `useHire`. */
export function HireSheet({
  open,
  onOpenChange,
  prefill,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  prefill?: HirePrefill | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={SHEET_TITLE}>
      <SheetForm onOpenChange={onOpenChange} prefill={prefill ?? null} />
    </Dialog>
  );
}

function SheetForm({
  onOpenChange,
  prefill,
}: {
  onOpenChange: (o: boolean) => void;
  prefill: HirePrefill | null;
}) {
  const toast = useToast();
  const me = useMe();
  const ceoName = useCeoName();
  const stations = useWorkstations();
  const projects = useProjects();
  const agents = useAgents();
  const hire = useHire();
  const business = useBusinessView();
  const suggestions = useNameSuggestions(true, 0, 'default');
  const activeOrg = me.data?.activeOrg ?? null;
  const canAny = activeOrg?.role === 'owner' || activeOrg?.role === 'admin';

  const [roleKey, setRoleKey] = useState(prefill?.roleKey ?? '');
  const [typedName, setTypedName] = useState<string | null>(null);
  const [project, setProject] = useState(prefill?.projectId ?? '');
  const [computerId, setComputerId] = useState('');
  const [modelValue, setModelValue] = useState('');
  const [effort, setEffort] = useState('');
  const [ackedFor, setAckedFor] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const projectList = projects.data ?? [];
  const defaultProject =
    (prefill?.projectId && projectList.find((p) => p.id === prefill.projectId)?.id) ||
    projectList.find((p) => p.key === getLastProjectKey())?.id ||
    projectList.find((p) => p.orgId === activeOrg?.id)?.id ||
    projectList[0]?.id ||
    (canAny ? ANY : '');
  const projectValue =
    project && (project === ANY || projectList.some((p) => p.id === project)) ? project : defaultProject;
  const allowedProjectIds = projectValue === ANY ? null : projectValue ? [projectValue] : [];

  const roles = useRoles(projectValue && projectValue !== ANY ? projectValue : undefined);
  const hireable = useMemo(
    () => (roles.data ?? []).filter((r) => r.definition.key !== 'devops' && r.definition.key !== 'ceo'),
    [roles.data],
  );
  const view = business ? 'business' : 'dev';
  const mainRoles = hireable.filter((r) => roleGroupInView(r.definition.key, view) === 'main');
  const moreRoles = hireable.filter((r) => roleGroupInView(r.definition.key, view) === 'more');
  const effectiveRoleKey = hireable.some((r) => r.definition.key === roleKey)
    ? roleKey
    : (mainRoles[0]?.definition.key ?? hireable[0]?.definition.key ?? '');
  const role = hireable.find((r) => r.definition.key === effectiveRoleKey)?.definition;
  const seniority =
    prefill?.seniority && role?.seniorityLevels.includes(prefill.seniority as 'junior')
      ? prefill.seniority
      : (role?.seniorityLevels[0] ?? '');

  const activeStations = (stations.data ?? []).filter((w) => w.status === 'active');
  const best = leastBusyComputer(activeStations, agents.data ?? []);
  const effectiveComputer = computerId || best?.id || '';
  const station = activeStations.find((w) => w.id === effectiveComputer);
  const office = isOfficeOnly(station);
  const officeRefused = office && !!role && !isBusinessRoleKey(role.key);

  const choice = toChoice(modelValue);
  const roleRuntime = role?.defaultModel.runtime ?? '';
  const effectiveRuntime = choice?.runtime ?? roleRuntime;
  const runtimeOptions = [
    ...new Set(
      [
        roleRuntime,
        ...(station?.runtimes.filter((r) => r.available && r.id !== 'direct-model').map((r) => r.id) ?? []),
      ].filter(Boolean),
    ),
  ];
  const runtimeProblem =
    !office && role?.permissions
      ? agentPlacementProblem(effectiveRuntime, choice?.model ?? role.defaultModel.model, {
          roleKey: role.key,
          permissions: role.permissions,
        })
      : null;
  const writeLimit =
    !office && station && role?.permissions
      ? writeLimitCheck(station.runtimes, effectiveRuntime, {
          roleKey: role.key,
          permissions: role.permissions,
        })
      : { problem: null, unknown: false };
  const unsandboxed = !office && !!station && isRuntimeUnsandboxed(station.runtimes, effectiveRuntime);
  const ackKey = `${effectiveComputer}:${effectiveRuntime}`;
  const acked = ackedFor === ackKey;

  const loading = roles.isPending || projects.isPending || stations.isPending;
  const name = typedName ?? suggestions.data?.[0] ?? '';
  const noComputer = !stations.isPending && activeStations.length === 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!role) errs.role = 'Choose a role';
    if (!name.trim()) errs.name = 'A name is required';
    if (allowedProjectIds !== null && allowedProjectIds.length === 0) errs.project = NO_PROJECT_PICK;
    if (unsandboxed && !acked)
      errs.sandbox = 'Confirm that you accept hiring onto a computer without a private space';
    if (runtimeProblem) errs.runtime = runtimeProblem;
    if (writeLimit.problem) errs.runtime = writeLimit.problem;
    if (!effectiveComputer) errs.computer = 'Connect a computer first';
    setErrors(errs);
    if (Object.keys(errs).length || !role || officeRefused) return;
    hire.mutate(
      {
        name: name.trim(),
        roleKey: role.key,
        seniority: seniority as 'junior' | 'senior',
        workstationId: effectiveComputer,
        allowedProjectIds,
        ...(choice && !office ? { runtime: choice.runtime, model: choice.model } : {}),
        ...(effort && !office ? { effort } : {}),
        ...(unsandboxed && acked ? { acknowledgeUnsandboxed: true } : {}),
        capacity: 1,
      },
      {
        onSuccess: () => {
          toast.success(
            joinedAs(
              name.trim(),
              roleLineOf(
                { roleKey: role.key, seniority: 'junior', isDevops: false },
                role,
              ).title.toLowerCase(),
            ),
          );
          onOpenChange(false);
        },
      },
    );
  };

  const blocked = loading || noComputer || officeRefused || hire.isPending || !!writeLimit.problem;
  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={SHEET_TITLE}
      data-testid="hire-sheet"
      className="flex flex-col gap-4"
    >
      {loading ? (
        <div className="flex flex-col gap-3" data-testid="hire-sheet-loading">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <>
          <fieldset className="min-w-0" disabled={hire.isPending}>
            <legend className="mb-1.5 text-sm font-medium text-fg">{ROLE}</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label={ROLE}>
              {mainRoles.map((r) => (
                <RoleTile
                  key={r.definition.key}
                  r={r}
                  checked={r.definition.key === effectiveRoleKey}
                  onPick={setRoleKey}
                />
              ))}
            </div>
            {moreRoles.length > 0 && (
              <Disclosure summary={MORE_ROLES} className="mt-2">
                <div
                  className="grid grid-cols-2 gap-2 sm:grid-cols-3"
                  role="radiogroup"
                  aria-label={MORE_ROLES}
                >
                  {moreRoles.map((r) => (
                    <RoleTile
                      key={r.definition.key}
                      r={r}
                      checked={r.definition.key === effectiveRoleKey}
                      onPick={setRoleKey}
                    />
                  ))}
                </div>
              </Disclosure>
            )}
            {errors.role && (
              <p role="alert" className="mt-1 text-sm text-danger">
                {errors.role}
              </p>
            )}
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput
              label={NAME}
              value={name}
              onChange={(e) => setTypedName(e.target.value)}
              error={errors.name}
              maxLength={60}
              disabled={hire.isPending}
            />
            <Select
              label={WORKS_ON}
              value={projectValue}
              onChange={(e) => setProject(e.target.value)}
              error={errors.project}
              disabled={hire.isPending || (projectList.length === 0 && !canAny)}
            >
              {projectList.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              {canAny && <option value={ANY}>{ALL_PROJECTS}</option>}
            </Select>
          </div>
          <Disclosure summary={MORE_SUMMARY} data-testid="hire-more">
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted">{withCeoName(MORE_HINT, ceoName)}</p>
              <Select
                label="Computer"
                value={effectiveComputer}
                onChange={(e) => setComputerId(e.target.value)}
                error={errors.computer}
                disabled={hire.isPending}
              >
                {activeStations.length === 0 && <option value="">No computer connected</option>}
                {activeStations.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} {w.connected ? '(connected)' : '(offline)'}
                  </option>
                ))}
              </Select>
              {!office && (
                <>
                  <ModelSelect
                    label="Model"
                    value={modelValue}
                    onChange={setModelValue}
                    runtimes={runtimeOptions}
                    providers={[]}
                    extras={unionExtras(station ? [station] : [])}
                    defaultLabel={`Default${role?.defaultModel.model ? ` (${role.defaultModel.model})` : ''}`}
                  />
                  <Select
                    label="Effort"
                    value={effort}
                    onChange={(e) => setEffort(e.target.value)}
                    disabled={hire.isPending}
                  >
                    <option value="">
                      Default{role?.defaultModel.effort ? ` (${role.defaultModel.effort})` : ''}
                    </option>
                    {['low', 'medium', 'high'].map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </Select>
                </>
              )}
              {runtimeProblem && (
                <Callout tone="danger" role="alert" data-testid="hire-runtime-problem">
                  This role cannot run on {effectiveRuntime}: {runtimeProblem}
                </Callout>
              )}
              <WriteLimitNotice {...writeLimit} testId="hire-write-limit" />
            </div>
          </Disclosure>
          {noComputer && (
            <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="hire-no-computer">
              <span className="font-semibold text-fg">{NO_COMPUTER_ROW}</span>
              <Link to="/settings/computers" className="font-medium text-brand-text hover:underline">
                {DO_THIS}
              </Link>
            </p>
          )}
          {officeRefused && <OfficeRefusalNotice kind="code_role" reason={station?.officeReason} />}
          {unsandboxed && station && (
            <div className="flex flex-col gap-2" data-testid="hire-unsandboxed">
              <SandboxWarning testId="hire-sandbox-warning" role="alert" lead="Warning:">
                {agentWarning(station.name, sandboxReasonOf(station.runtimes, effectiveRuntime))}
              </SandboxWarning>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={acked}
                  onChange={(e) => setAckedFor(e.target.checked ? ackKey : '')}
                  className="mt-1"
                />
                <span>I understand this agent runs without a private space on {station.name}</span>
              </label>
              {errors.sandbox && (
                <p role="alert" className="text-sm text-danger">
                  {errors.sandbox}
                </p>
              )}
            </div>
          )}
          <Callout tone="info">{SHIELD}</Callout>
        </>
      )}
      <ErrorBox error={hire.error} />
      <div className="flex flex-col gap-2 border-t border-line pt-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted">{NO_CHARGE}</p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button onClick={() => onOpenChange(false)}>{CANCEL}</Button>
          <Button type="submit" variant="primary" loading={hire.isPending} disabled={blocked}>
            {HIRE}
          </Button>
        </div>
      </div>
    </form>
  );
}

function RoleTile({
  r,
  checked,
  onPick,
}: {
  r: { definition: { key: string; name: string; purpose: string } };
  checked: boolean;
  onPick: (k: string) => void;
}) {
  const line = roleLineOf({ roleKey: r.definition.key, seniority: 'junior', isDevops: false }, r.definition);
  return (
    <label
      className={`flex min-h-11 cursor-pointer flex-col gap-0.5 rounded-control border p-2.5 text-sm has-[:focus-visible]:ring-2 ${checked ? 'border-brand bg-brand-soft' : 'border-line bg-surface hover:bg-sunken'}`}
    >
      <input
        type="radio"
        name="hire-role"
        value={r.definition.key}
        checked={checked}
        onChange={() => onPick(r.definition.key)}
        className="sr-only"
        aria-label={line.title}
      />
      <span className="font-medium text-fg">{line.title}</span>
      <span className="text-xs text-muted">{line.does}</span>
    </label>
  );
}
