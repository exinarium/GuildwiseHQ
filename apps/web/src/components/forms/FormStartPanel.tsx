import {
  BUSINESS_CARD_TYPE_LABELS,
  type BusinessCardType,
  type FormStartDto,
  type FormStartHoldCause,
  type FormStartTargetInput,
} from '@aom/shared';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useJourneys } from '../../api/queries/journeys.ts';
import { useProjectWorkflows } from '../../api/queries/project-workflows.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { useFormStart, useHeldFormStarts, useSetFormStart } from '../../api/queries/public-forms.ts';
import { CARD_TYPE_LABEL } from '../../lib/builder.ts';
import { Button, ErrorBox, Field, inputCls, Panel, Spinner } from '../ui.tsx';

type Kind = FormStartTargetInput['kind'];

export const FORM_START_WORDS = {
  heading: 'When someone fills in this form',
  none: 'Only keep the answers',
  journey: 'Start a journey',
  workflow: 'Start a workflow',
  journeyPick: 'Journey',
  projectPick: 'Project',
  workflowPick: 'Workflow',
  cardTypePick: 'Card type',
  save: 'Save',
  readOnly: 'Only an Owner or Admin who owns the project it starts in can change this.',
  note: 'Each filled-in form starts one run or card, with the rights of the member who set it. A personal link never starts one. The person who fills it in sees only the thank-you text.',
  workflowNote:
    "The card gets only a name. Agents cannot read the form's answers, so write on the card what has to be done.",
  cardNote: 'Agents cannot read these answers. Write on the card what has to be done.',
  noJourney:
    "You do not own a project with a journey. Only a project's owner can start its journeys from a form.",
  noProject: "You do not own an active project. Only a project's owner can make cards in it from a form.",
  startNow: 'Start them now',
  discard: 'Discard',
} as const;

const CAUSE: Record<FormStartHoldCause, string> = {
  limit: 'the hourly limit was reached',
  setter_left: 'the member who set this may no longer start it',
  target_off: 'the journey, workflow or project is off',
  target_invalid: 'the journey or workflow needs fixing',
  failed: 'starting failed',
};

/** A card type as a person reads it: the business label, else the builder label, else the stored value. */
export const cardTypeLabel = (t: string): string =>
  BUSINESS_CARD_TYPE_LABELS[t as BusinessCardType] ?? CARD_TYPE_LABEL[t] ?? t;

/** What the current setting starts, in words. */
export function formStartSummary(d: FormStartDto): string {
  if (d.target.kind === 'journey') return `Starts the journey ${d.target.journeyName}`;
  if (d.target.kind === 'workflow')
    return `Makes a card in ${d.target.projectName} with the workflow ${d.target.workflowName ?? d.target.workflowKey} (${cardTypeLabel(d.target.cardType)})`;
  return FORM_START_WORDS.none;
}

/** The Share tab's "When someone fills in this form": keep the answers, start a journey, or start a workflow. */
export function FormStartPanel({ formId }: { formId: string }) {
  const start = useFormStart(formId);
  const set = useSetFormStart(formId);
  const held = useHeldFormStarts(formId);
  const journeys = useJourneys();
  const projects = useProjects();
  const [kind, setKind] = useState<Kind>('none');
  const [journeyId, setJourneyId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [workflowKey, setWorkflowKey] = useState('');
  const [cardType, setCardType] = useState('');
  const workflows = useProjectWorkflows(kind === 'workflow' && projectId ? projectId : undefined);

  const d = start.data;
  useEffect(() => {
    if (!d) return;
    setKind(d.target.kind);
    if (d.target.kind === 'journey') setJourneyId(d.target.journeyId);
    if (d.target.kind === 'workflow') {
      setProjectId(d.target.projectId);
      setWorkflowKey(d.target.workflowKey);
      setCardType(d.target.cardType);
    }
  }, [d]);

  if (start.isLoading) return <Spinner />;
  if (start.error || !d) return <ErrorBox error={start.error} />;
  const W = FORM_START_WORDS;
  const can = d.canChange;
  // Only what the person owns: the server refuses the rest when the setting is saved.
  const ownedProjects = (projects.data ?? []).filter((p) => p.myRole === 'owner' && p.status === 'active');
  const ownedIds = new Set(ownedProjects.map((p) => p.id));
  const ownedJourneys = (journeys.data ?? []).filter((j) => ownedIds.has(j.projectId));
  const project = ownedProjects.find((p) => p.id === projectId);
  const enabled = workflows.data?.enabled ?? [];
  const workflow = enabled.find((w) => w.workflowKey === workflowKey);
  const cardTypes = workflow?.cardTypes ?? [];
  const input = (): FormStartTargetInput | null =>
    kind === 'none'
      ? { kind: 'none' }
      : kind === 'journey'
        ? journeyId
          ? { kind: 'journey', journeyId }
          : null
        : project && workflow
          ? {
              kind: 'workflow',
              projectId: project.id,
              workflowKey: workflow.workflowKey,
              ...(cardType && cardTypes.includes(cardType) ? { cardType } : {}),
            }
          : null;
  const body = input();
  const pickProject = (id: string) => {
    setProjectId(id);
    // The project's main workflow is the first choice; the person can pick another enabled one.
    setWorkflowKey(ownedProjects.find((p) => p.id === id)?.workflowKey ?? '');
    setCardType('');
  };

  return (
    <Panel className="flex flex-col gap-3" data-testid="form-start-panel">
      <h3 className="text-lg font-semibold text-fg">{W.heading}</h3>
      <p className="text-sm text-fg" data-testid="form-start-summary">
        {formStartSummary(d)}
        {d.target.kind === 'journey' && (
          <>
            {' '}
            <Link className="underline" to={`/journeys/${d.target.journeyId}`}>
              Open the journey
            </Link>
          </>
        )}
        {d.setBy && d.setAt && (
          <span className="text-muted">
            {' '}
            · Set by {d.setBy.name} on {d.setAt.slice(0, 10)}
          </span>
        )}
      </p>
      {can ? (
        <fieldset className="space-y-2" aria-label={W.heading}>
          {(['none', 'journey', 'workflow'] as const).map((k) => (
            <label key={k} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="form-start-kind"
                value={k}
                checked={kind === k}
                onChange={() => setKind(k)}
                data-testid={`form-start-${k}`}
              />
              {W[k]}
            </label>
          ))}
          {kind === 'journey' &&
            (ownedJourneys.length === 0 && journeys.data && projects.data ? (
              <p className="text-sm text-muted" data-testid="form-start-no-journey">
                {W.noJourney}
              </p>
            ) : (
              <Field label={W.journeyPick} htmlFor="form-start-journey">
                <select
                  id="form-start-journey"
                  className={inputCls}
                  value={journeyId}
                  onChange={(e) => setJourneyId(e.target.value)}
                  data-testid="form-start-journey-pick"
                >
                  <option value="">Choose a journey</option>
                  {ownedJourneys.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.name}
                    </option>
                  ))}
                </select>
              </Field>
            ))}
          {kind === 'workflow' && (
            <p className="text-sm text-muted" data-testid="form-start-workflow-note">
              {W.workflowNote}
            </p>
          )}
          {kind === 'workflow' &&
            (ownedProjects.length === 0 && projects.data ? (
              <p className="text-sm text-muted" data-testid="form-start-no-project">
                {W.noProject}
              </p>
            ) : (
              <Field label={W.projectPick} htmlFor="form-start-project">
                <select
                  id="form-start-project"
                  className={inputCls}
                  value={projectId}
                  onChange={(e) => pickProject(e.target.value)}
                  data-testid="form-start-project-pick"
                >
                  <option value="">Choose a project</option>
                  {ownedProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
            ))}
          {kind === 'workflow' && projectId && (
            <Field label={W.workflowPick} htmlFor="form-start-workflow">
              <select
                id="form-start-workflow"
                className={inputCls}
                value={workflowKey}
                onChange={(e) => {
                  setWorkflowKey(e.target.value);
                  setCardType('');
                }}
                data-testid="form-start-workflow-pick"
              >
                <option value="">Choose a workflow</option>
                {enabled.map((w) => (
                  <option key={w.workflowKey} value={w.workflowKey}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {kind === 'workflow' && workflow && cardTypes.length > 1 && (
            <Field label={W.cardTypePick} htmlFor="form-start-card-type">
              <select
                id="form-start-card-type"
                className={inputCls}
                value={cardType}
                onChange={(e) => setCardType(e.target.value)}
                data-testid="form-start-card-type-pick"
              >
                <option value="">The workflow's first type</option>
                {cardTypes.map((t) => (
                  <option key={t} value={t}>
                    {cardTypeLabel(t)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Button
            size="sm"
            disabled={!body}
            loading={set.isPending}
            onClick={() => body && set.mutate(body)}
            data-testid="form-start-save"
          >
            {W.save}
          </Button>
          {set.error && <ErrorBox error={set.error} />}
        </fieldset>
      ) : (
        <p className="text-sm text-muted" data-testid="form-start-readonly">
          {W.readOnly}
        </p>
      )}
      {!can && d.target.kind === 'workflow' && (
        <p className="text-sm text-muted" data-testid="form-start-workflow-note">
          {W.workflowNote}
        </p>
      )}
      <p className="text-xs text-muted">{W.note}</p>
      {d.held.length > 0 && (
        <div className="space-y-2" data-testid="form-start-held">
          {d.held.map((h) => (
            <p key={h.cause} className="text-sm">
              {h.count} submission{h.count === 1 ? ' is' : 's are'} waiting: {CAUSE[h.cause]}.
            </p>
          ))}
          {can && (
            <div className="flex gap-2">
              <Button
                size="sm"
                loading={held.isPending && held.variables === 'start'}
                onClick={() => held.mutate('start')}
                data-testid="form-start-held-start"
              >
                {W.startNow}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={held.isPending && held.variables === 'discard'}
                onClick={() => held.mutate('discard')}
                data-testid="form-start-held-discard"
              >
                {W.discard}
              </Button>
            </div>
          )}
          {held.error && <ErrorBox error={held.error} />}
        </div>
      )}
    </Panel>
  );
}
