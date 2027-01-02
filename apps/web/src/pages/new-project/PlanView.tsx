/**
 * Ada's plan (np-02 to np-05, p-11): six sections that open to edit. Each section edits a copy; on "Close" the copy is
 * checked with the plan type and saved on the server, so the plan with its edits survives a reload.
 */
import {
  BUILT_WITH_OPTIONS,
  builtWithOption,
  type CrewId,
  crewCoverageLine,
  DEVOPS_FALLBACK,
  devopsNameOr,
  keyFromName,
  PLAN_MAX_FIRST_CARDS,
  type PlanDraftDto,
  type ProjectPlan,
  planCrewPreset,
  repoSlug,
  seatCheck,
  toolsForBuiltWith,
  withBuiltWith,
  withCeoName,
  workflowForPlan,
} from '@aom/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { ApiError } from '../../api/client.ts';
import { useDevopsName } from '../../api/queries/agents.ts';
import { useAiSeats } from '../../api/queries/crews.ts';
import { useEditPlan, usePlanDraft, useStartFromPlan } from '../../api/queries/project-plan.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { ContinueSetupOffer } from '../../components/bootstrap/ProjectSetup.tsx';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import { AiPlanCard } from '../../components/crew/AiPlanCard.tsx';
import { planTeamSize, RoleCounts } from '../../components/crew/RoleCounts.tsx';
import { CREW_COUNT_SUMMARY } from '../../components/crew/words.ts';
import { Button, ErrorBox, TextArea, TextInput } from '../../components/ui.tsx';
import * as B from './bring-in-words.ts';
import { checkPlan, type PlanErrors } from './check.ts';
import { AdaAvatar, DiscardButton } from './NewProject.tsx';
import * as W from './words.ts';

export type SectionId = 'built' | 'code' | 'team' | 'tools' | 'runs' | 'cards';

/** The closed summary line of each section. */
export function sectionSummaries(
  plan: ProjectPlan,
  computer: string,
  crewOver: boolean,
  /** The computer's DevOps engineer by name, or "the DevOps engineer" (`devopsNameOr`). */
  devops: string = DEVOPS_FALLBACK,
): Record<SectionId, string> {
  const bw = builtWithOption(plan.builtWith.chosen);
  const insp = plan.inspection;
  const tools =
    insp && plan.builtWith.chosen === (insp.starterId ?? '')
      ? insp.tools
      : toolsForBuiltWith(plan.builtWith.chosen);
  const repo = plan.repository;
  const code =
    repo.kind === 'none'
      ? W.W_NO_REPO
      : repo.kind === 'new'
        ? W.W_REPO_NEW_SUMMARY(repo.owner ? `${repo.owner}/${repo.name}` : repo.name)
        : repo.kind === 'local'
          ? W.W_REPO_LOCAL_SUMMARY(computer)
          : W.W_REPO_EXISTING_SUMMARY;
  const crew = planCrewPreset(plan.crew.preset);
  return {
    built: bw
      ? `${bw.name} · ${bw.tag}`
      : insp?.recognised
        ? `${B.B_FOUND}: ${insp.stacks.map((s) => s.name).join(' / ')}`
        : insp
          ? B.B_NOT_RECOGNISED(devops)
          : plan.builtWith.chosen,
    code,
    team: CREW_COUNT_SUMMARY(planTeamSize(plan), devops),
    tools: tools.length
      ? W.W_ITEMS(tools.map((t) => t.name.split(' ')[0]).join(', '), tools.length)
      : W.W_NOTHING_TO_INSTALL,
    runs: W.W_RUNS_SUMMARY(computer),
    cards: plan.firstCards.map((c, i) => `${plan.key}-${i + 1} ${c.title}`).join(' · '),
  };
}

/** The computer the plan runs on: the chosen one, else the draft's own. */
const planWorkstationId = (plan: ProjectPlan, draft: PlanDraftDto): string | undefined =>
  plan.runsOn.workstationId ?? draft.computer?.id ?? undefined;

export function PlanView({ draft, onRedraft }: { draft: PlanDraftDto; onRedraft: () => void }) {
  const ceoName = useCeoName();
  const plan = draft.plan as ProjectPlan;
  const planComputer =
    draft.computers.find((c) => c.id === plan.runsOn.workstationId) ?? draft.computer ?? null;
  const computer = planComputer?.name ?? W.W_THIS_COMPUTER;
  const devopsName = useDevopsName(planWorkstationId(plan, draft));
  const devops = devopsNameOr(devopsName);
  const seats = useAiSeats();
  const projects = useProjects();
  const edit = useEditPlan();
  const refetch = usePlanDraft().refetch;
  const start = useStartFromPlan();
  const navigate = useNavigate();
  const [open, setOpen] = useState<SectionId | null>(null);
  const [local, setLocal] = useState<ProjectPlan>(plan);
  const [errors, setErrors] = useState<PlanErrors>({});
  const [keyTouched, setKeyTouched] = useState(false);
  const takenKeys = (projects.data ?? []).map((p) => p.key);
  const crew = planCrewPreset(local.crew.preset);
  const savedCrew = planCrewPreset(plan.crew.preset);
  const crewOver = savedCrew ? seatCheck(savedCrew, seats) === 'over' : false;
  const summaries = sectionSummaries(plan, computer, crewOver, devops);
  // A second click lands before the button re-renders as disabled: only the first one may send.
  const starting = useRef(false);
  const onStart = async () => {
    if (starting.current) return;
    starting.current = true;
    let jobId: string;
    try {
      jobId = (await start.mutateAsync({ version: draft.version })).jobId;
    } catch {
      starting.current = false; // start.error shows the refusal; the user may try again
      return;
    }
    navigate(`/new/${jobId}`);
  };

  /** Checks and saves the open copy. True when the section may close. */
  const save = async (): Promise<boolean> => {
    if (JSON.stringify(local) === JSON.stringify(plan)) return true;
    const bad = checkPlan(local, takenKeys);
    if (bad) {
      setErrors(bad);
      return false;
    }
    try {
      const d = await edit.mutateAsync({ version: draft.version, plan: local });
      if (d.plan) setLocal(d.plan);
      setErrors({});
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'project_key_taken') setErrors({ key: W.W_KEY_TAKEN });
      else if (e instanceof ApiError && e.code === 'plan_changed') await refetch();
      else if (e instanceof ApiError && e.code === 'plan_secret') setErrors({ plan: W.W_SECRET });
      else setErrors({ plan: e instanceof Error ? e.message : String(e) });
      return false;
    }
  };

  const toggle = async (id: SectionId) => {
    if (open && !(await save())) return;
    if (open === id) {
      setOpen(null);
      return;
    }
    setLocal(open ? local : plan);
    setKeyTouched(false);
    setOpen(id);
  };

  const sectionProps = (id: SectionId) => ({
    id,
    open: open === id,
    summary: summaries[id],
    onToggle: () => void toggle(id),
    error: open === id ? errors.plan : undefined,
  });

  const setName = (name: string) =>
    setLocal((p) => {
      const next = { ...p, name, key: keyTouched ? p.key : keyFromName(name) || p.key };
      if (next.repository.kind === 'new' || next.repository.kind === 'local')
        next.repository = { ...next.repository, name: repoSlug(name) };
      return next;
    });

  const analyst = crew?.slots.find((s) => s.roleKey === 'ba')?.name ?? 'Margaret';
  const pickId = plan.builtWith.pick?.id;
  const choices = plan.builtWith.pick ? [plan.builtWith.pick, ...plan.builtWith.alternatives] : [];
  const insp = local.inspection;
  const src = draft.source;
  const sourceLine =
    src.kind === 'sentence'
      ? `“${src.text}”`
      : src.kind === 'starter'
        ? W.W_FROM_STARTER(builtWithOption(src.starterId)?.name ?? src.starterId)
        : src.kind === 'repository'
          ? B.B_FROM_REPO(plan.inspection?.repoName ?? '')
          : null;
  const found = insp?.recognised ? insp.stacks.map((s) => s.name).join(' / ') : '';

  return (
    <section className="flex flex-col gap-6" data-testid="plan-view">
      <div className="flex items-start gap-3">
        <AdaAvatar />
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold text-fg" data-testid="plan-heading">
            {W.W_PLAN_FOR(plan.name)}
          </h1>
          {sourceLine && (
            <p className="text-muted">
              {sourceLine}{' '}
              <Button variant="link" size="sm" onClick={onRedraft} data-testid="plan-redraft">
                {W.W_EDIT}
              </Button>
            </p>
          )}
        </div>
      </div>
      <ContinueSetupOffer name={local.name} />
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          <Section {...sectionProps('built')} title={W.W_BUILT_WITH}>
            <div role="radiogroup" aria-label={W.W_BUILT_WITH} className="flex flex-col gap-2">
              {insp && !insp.recognised && (
                <p className="text-sm text-muted" data-testid="plan-not-recognised">
                  {B.B_NOT_RECOGNISED(devops)}
                </p>
              )}
              {found && (
                <p className="text-sm text-muted" data-testid="plan-found">
                  {B.B_FOUND}: {found}
                </p>
              )}
              {choices.map((c) => {
                const o = builtWithOption(c.id);
                return (
                  <label key={c.id} className="flex items-start gap-2 rounded-control border border-line p-3">
                    <input
                      type="radio"
                      name="plan-built-with"
                      checked={local.builtWith.chosen === c.id}
                      onChange={() => setLocal((p) => withBuiltWith(p, c.id, { repoOwner: draft.repoOwner }))}
                      data-testid={`plan-built-${c.id}`}
                    />
                    <span className="flex flex-col">
                      <span className="text-sm font-semibold">
                        {o?.name ?? c.id}
                        {c.id === pickId && (
                          <span className="ml-2 text-xs text-brand-soft-fg">
                            {withCeoName(W.W_ADAS_PICK, ceoName)}
                          </span>
                        )}
                      </span>
                      <span className="text-xs text-muted">{c.reason}</span>
                    </span>
                  </label>
                );
              })}
              <details>
                <summary className="cursor-pointer text-xs">{W.W_KNOW_WHAT}</summary>
                <select
                  aria-label={W.W_KNOW_WHAT}
                  className="mt-2 rounded-control border border-line p-2 text-sm"
                  value={local.builtWith.chosen}
                  onChange={(e) =>
                    setLocal((p) => withBuiltWith(p, e.target.value, { repoOwner: draft.repoOwner }))
                  }
                  data-testid="plan-built-any"
                >
                  {local.builtWith.chosen === '' && (
                    <option value="" disabled>
                      {B.B_NOT_RECOGNISED_SHORT}
                    </option>
                  )}
                  {BUILT_WITH_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </details>
            </div>
          </Section>

          <Section {...sectionProps('code')} title={W.W_CODE_LIVES}>
            <div className="flex flex-col gap-3">
              <TextInput
                label={W.W_NAME}
                value={local.name}
                maxLength={120}
                error={errors.name}
                onChange={(e) => setName(e.target.value)}
                data-testid="plan-name"
              />
              <TextInput
                label={W.W_KEY}
                value={local.key}
                maxLength={10}
                error={errors.key}
                onChange={(e) => {
                  setKeyTouched(true);
                  setLocal((p) => ({ ...p, key: e.target.value.toUpperCase() }));
                }}
                data-testid="plan-key"
              />
              {local.repository.kind === 'none' ? (
                <p className="text-sm text-muted">{W.W_NO_REPO}</p>
              ) : (
                <RepoChoice plan={local} computer={computer} draft={draft} onChange={setLocal} />
              )}
              {errors.repository && (
                <p role="alert" className="text-sm text-danger">
                  {errors.repository}
                </p>
              )}
            </div>
          </Section>

          <Section {...sectionProps('team')} title={W.W_TEAM}>
            <RoleCounts
              plan={local}
              staffing={draft.staffing}
              onChange={(crew) => setLocal((p) => ({ ...p, crew }))}
            />
          </Section>

          <Section {...sectionProps('tools')} title={W.W_TOOLS(computer)}>
            {local.tools.length === 0 ? (
              <p className="text-sm text-muted">{W.W_NOTHING_TO_INSTALL}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {local.tools.map((t, i) => {
                  const tool = insp?.tools.find((x) => x.id === t.id);
                  const name = tool?.name ?? toolsForBuiltWith(local.builtWith.chosen)[i]?.name ?? t.id;
                  return (
                    <li key={t.id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={name}
                        aria-checked={t.install}
                        checked={t.install}
                        onChange={(e) =>
                          setLocal((p) => ({
                            ...p,
                            tools: p.tools.map((x, j) => (j === i ? { ...x, install: e.target.checked } : x)),
                          }))
                        }
                        data-testid={`plan-tool-${t.id}`}
                      />
                      <span className="flex-1">{name}</span>
                      <span className="text-xs text-subtle" data-testid={`plan-tool-state-${t.id}`}>
                        {tool ? (tool.state === 'present' ? B.B_INSTALLED : B.B_MISSING) : W.W_TRUSTED}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="mt-2 text-xs text-subtle">{W.W_TOOLS_HINT(computer, devops)}</p>
          </Section>

          <Section {...sectionProps('runs')} title={W.W_WHERE}>
            <p className="text-sm text-muted">{W.W_RUNS_DETAIL(devops)}</p>
            {draft.computers.length > 1 && (
              <div role="radiogroup" aria-label={W.W_WHERE} className="mt-3 flex flex-col gap-2">
                {draft.computers.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="plan-runs-on"
                      checked={local.runsOn.workstationId === c.id}
                      onChange={() => setLocal((p) => ({ ...p, runsOn: { workstationId: c.id } }))}
                      data-testid={`plan-runs-${c.id}`}
                    />
                    {c.name}
                  </label>
                ))}
              </div>
            )}
          </Section>
        </div>

        <div className="flex flex-col gap-3">
          <Section {...sectionProps('cards')} title={W.W_FIRST_CARDS}>
            <ol className="flex flex-col gap-3">
              {local.firstCards.map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: cards have no id until they are created
                <li key={i} className="flex flex-col gap-2" data-testid={`plan-card-${i}`}>
                  <TextInput
                    label={`${local.key}-${i + 1} ${W.W_CARD_TITLE}`}
                    value={c.title}
                    maxLength={120}
                    onChange={(e) => setCard(setLocal, i, { title: e.target.value })}
                    data-testid={`plan-card-title-${i}`}
                  />
                  <TextArea
                    label={W.W_CARD_DESCRIPTION}
                    rows={2}
                    value={c.description}
                    maxLength={500}
                    onChange={(e) => setCard(setLocal, i, { description: e.target.value })}
                  />
                  {local.firstCards.length > 1 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setLocal((p) => ({ ...p, firstCards: p.firstCards.filter((_, j) => j !== i) }))
                      }
                      data-testid={`plan-card-remove-${i}`}
                    >
                      {W.W_REMOVE_CARD}
                    </Button>
                  )}
                </li>
              ))}
            </ol>
            {errors.firstCards && (
              <p role="alert" className="text-sm text-danger">
                {errors.firstCards}
              </p>
            )}
            {local.firstCards.length < PLAN_MAX_FIRST_CARDS && (
              <Button
                variant="secondary"
                size="sm"
                className="mt-2"
                onClick={() =>
                  setLocal((p) => ({
                    ...p,
                    firstCards: [...p.firstCards, { title: '', description: '' }],
                  }))
                }
                data-testid="plan-card-add"
              >
                {W.W_ADD_CARD}
              </Button>
            )}
          </Section>
          <p className="text-xs text-subtle">{W.W_CARDS_HINT(analyst)}</p>
          <AiPlanCard
            seats={seats}
            team={{ size: planTeamSize(local), computer, runnerSlots: planComputer?.maxShifts ?? null }}
          />
          {start.error && <ErrorBox error={start.error} />}
          <Button
            variant="primary"
            size="lg"
            disabled={open !== null || start.isPending}
            onClick={onStart}
            data-testid="plan-start"
          >
            {W.W_START}
          </Button>
          <p className="text-center text-xs text-subtle">{W.W_START_HINT}</p>
          <DiscardButton />
        </div>
      </div>
    </section>
  );
}

function setCard(
  setLocal: React.Dispatch<React.SetStateAction<ProjectPlan>>,
  i: number,
  patch: Partial<ProjectPlan['firstCards'][number]>,
) {
  setLocal((p) => ({ ...p, firstCards: p.firstCards.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
}

function RepoChoice({
  plan,
  computer,
  draft,
  onChange,
}: {
  plan: ProjectPlan;
  computer: string;
  draft: PlanDraftDto;
  onChange: React.Dispatch<React.SetStateAction<ProjectPlan>>;
}) {
  const kind = plan.repository.kind;
  const slug = repoSlug(plan.name);
  const path = draft.repoOwner ? `${draft.repoOwner}/${slug}` : slug;
  const options = [
    { k: 'new' as const, title: `${W.W_REPO_NEW}: ${path}`, line: W.W_REPO_NEW_LINE },
    { k: 'existing' as const, title: W.W_REPO_EXISTING, line: W.W_REPO_EXISTING_LINE },
    { k: 'local' as const, title: W.W_REPO_LOCAL(computer), line: W.W_REPO_LOCAL_LINE },
  ];
  return (
    <div role="radiogroup" aria-label={W.W_CODE_LIVES} className="flex flex-col gap-2">
      {options.map((o) => (
        <label key={o.k} className="flex items-start gap-2 rounded-control border border-line p-3">
          <input
            type="radio"
            name="plan-repo"
            checked={kind === o.k}
            onChange={() =>
              onChange((p) => ({
                ...p,
                repository:
                  o.k === 'new'
                    ? { kind: 'new', owner: draft.repoOwner, name: slug }
                    : o.k === 'local'
                      ? { kind: 'local', name: slug }
                      : { kind: 'existing', remote: '', name: '' },
              }))
            }
            data-testid={`plan-repo-${o.k}`}
          />
          <span className="flex flex-col">
            <span className="text-sm font-semibold">{o.title}</span>
            <span className="text-xs text-muted">{o.line}</span>
          </span>
        </label>
      ))}
      {plan.repository.kind === 'existing' && (
        <TextInput
          label={W.W_REPO_ADDRESS}
          value={plan.repository.remote}
          maxLength={300}
          onChange={(e) => {
            const remote = e.target.value.trim();
            const name =
              remote
                .replace(/\.git$/, '')
                .split(/[/:]/)
                .filter(Boolean)
                .pop() ?? '';
            onChange((p) => ({ ...p, repository: { kind: 'existing', remote, name } }));
          }}
          data-testid="plan-repo-remote"
        />
      )}
    </div>
  );
}

function Section({
  id,
  title,
  summary,
  open,
  onToggle,
  error,
  children,
}: {
  id: SectionId;
  title: string;
  summary: string;
  open: boolean;
  onToggle: () => void;
  error?: string | undefined;
  children: ReactNode;
}) {
  const panel = `plan-section-${id}-panel`;
  return (
    <section className="rounded-card border border-line" data-testid={`plan-section-${id}`}>
      <button
        type="button"
        className="flex w-full items-center gap-3 p-4 text-left"
        aria-expanded={open}
        aria-controls={panel}
        onClick={onToggle}
        data-testid={`plan-toggle-${id}`}
      >
        <span className="flex flex-1 flex-col">
          <span className="text-xs font-semibold tracking-wide text-subtle uppercase">{title}</span>
          <span className="font-medium text-fg" data-testid={`plan-summary-${id}`}>
            {summary}
          </span>
        </span>
        <span className="hidden text-xs text-subtle sm:inline">{open ? W.W_CLOSE : W.W_CHANGE}</span>
        {open ? (
          <ChevronDown aria-hidden="true" className="size-4" />
        ) : (
          <ChevronRight aria-hidden="true" className="size-4" />
        )}
      </button>
      {open && (
        <div id={panel} className="border-t border-line p-4">
          {children}
          {error && (
            <p role="alert" className="mt-2 text-sm text-danger" data-testid="plan-section-error">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** One line: what the chosen crew leaves out or covers with a stand-in on the project's workflow (nothing for a full crew). */
export function CrewCoverage({ plan }: { plan: Pick<ProjectPlan, 'crew' | 'builtWith'> }) {
  const crew = planCrewPreset(plan.crew.preset);
  const def = workflowForPlan(plan.builtWith.chosen);
  const line = crew && def ? crewCoverageLine(crew, def) : null;
  if (!line) return null;
  return (
    <p data-testid="plan-crew-coverage" className="mt-2 text-sm text-muted">
      {line}
    </p>
  );
}
