import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { errorMessage } from '../api/client.ts';
import {
  useCancelJourneyInstance,
  useContinueJourneyStep,
  useJourneyInstance,
  useRenameJourneyRecord,
  useRunJourneyPlaybook,
} from '../api/queries/journeys.ts';
import { InstanceHistory } from '../components/journeys/InstanceHistory.tsx';
import { InstanceWaitPanel } from '../components/journeys/InstanceWaitPanel.tsx';
import { SubmissionOpenings } from '../components/journeys/SubmissionOpenings.tsx';
import { UploadScanWarning } from '../components/journeys/UploadScan.tsx';
import {
  Badge,
  Button,
  Callout,
  ErrorBox,
  inputCls,
  PageHeader,
  PageSkeleton,
  Panel,
  useToast,
} from '../components/ui.tsx';
import { submissionLink } from '../lib/formStarts.ts';

const STATUS_TONE = {
  running: 'info',
  waiting: 'warning',
  stuck: 'danger',
  completed: 'success',
  cancelled: 'neutral',
} as const;

export { submissionLink };

/** A small Rename action for the record's name (a record started by a form gets a value-free name first). */
export function RecordRename({
  instanceId,
  recordId,
  name,
}: {
  instanceId: string;
  recordId: string;
  name: string;
}) {
  const rename = useRenameJourneyRecord(instanceId, recordId);
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  if (!editing)
    return (
      <span className="inline-flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setValue(name);
            setEditing(true);
          }}
          data-testid="record-rename"
        >
          Rename
        </Button>
      </span>
    );
  const trimmed = value.trim();
  return (
    <form
      className="inline-flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!trimmed) return;
        rename.mutate(
          { displayName: trimmed },
          { onSuccess: () => setEditing(false), onError: (err) => toast.error(errorMessage(err)) },
        );
      }}
    >
      <input
        aria-label="Name"
        className={inputCls}
        value={value}
        maxLength={200}
        onChange={(e) => setValue(e.target.value)}
        data-testid="record-rename-input"
      />
      <Button
        size="sm"
        type="submit"
        disabled={!trimmed}
        loading={rename.isPending}
        data-testid="record-rename-save"
      >
        Save
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}

/** One running (or finished) journey on a record: where it is, what can be done, and the history. */
export function JourneyInstance() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const q = useJourneyInstance(id);
  const cont = useContinueJourneyStep(id ?? '');
  const cancel = useCancelJourneyInstance(id ?? '');
  const playbook = useRunJourneyPlaybook(id ?? '');
  if (q.isLoading) return <PageSkeleton />;
  if (q.error || !q.data) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const v = q.data;
  const active = v.status !== 'completed' && v.status !== 'cancelled';
  const step = v.definition.steps.find((s) => s.id === v.currentStepId);
  const run = v.history.find((h) => h.visit === v.currentVisit);
  const fail = (e: unknown) => toast.error(errorMessage(e));

  return (
    <div>
      <PageHeader
        title={v.record.displayName}
        back={{ to: '/journeys', label: 'Journeys' }}
        sub={
          <>
            <Link className="underline" to={`/journeys/${v.journeyId}`}>
              {v.journeyName}
            </Link>{' '}
            · {v.record.type}
            {v.record.externalId ? ` · ${v.record.externalId}` : ''}{' '}
            <RecordRename instanceId={v.id} recordId={v.record.id} name={v.record.displayName} />
          </>
        }
        actions={<Badge tone={STATUS_TONE[v.status]}>{v.status}</Badge>}
      />
      {v.status === 'stuck' && (
        <Callout tone="danger" title="This journey is stuck" className="mb-4" role="alert">
          A step could not start or no handoff matched. A notice is on the desk. Fix the cause, or cancel the
          instance.
        </Callout>
      )}
      <Panel title={active ? `Now: ${step?.label ?? v.currentStepId}` : 'Finished'} className="mb-4">
        <div className="flex flex-wrap gap-2">
          {active && step && step.kind !== 'workflow' && run?.status === 'waiting' && (
            <Button
              loading={cont.isPending}
              onClick={() => cont.mutate({ visit: v.currentVisit }, { onError: fail })}
            >
              Continue past this step
            </Button>
          )}
          {active && step?.kind === 'workflow' && step.playbook && (
            <Button
              variant="secondary"
              loading={playbook.isPending}
              onClick={() =>
                playbook.mutate({ visit: v.currentVisit }, { onSuccess: (r) => nav(r.path), onError: fail })
              }
            >
              Run playbook: {step.playbook.name || step.playbook.key}
            </Button>
          )}
          {active && (
            <Button
              variant="danger"
              loading={cancel.isPending}
              onClick={() => cancel.mutate(undefined, { onError: fail })}
            >
              Cancel journey
            </Button>
          )}
        </div>
      </Panel>
      <UploadScanWarning warnings={v.warnings ?? []} />
      <Panel title="Waits, approvals and calls" className="mb-4">
        <InstanceWaitPanel instanceId={v.id} def={v.definition} active={active} />
        <p className="text-sm text-muted empty:hidden">
          Every wait shows its deadline here, and every timeout leaves a line.
        </p>
      </Panel>
      <Panel title="History" className="mb-4">
        <InstanceHistory history={v.history} />
      </Panel>
      <Panel title="Who opened the form" className="mb-4">
        <SubmissionOpenings instanceId={v.id} />
        <p className="text-sm text-muted">
          Every look at the form that started this run, and every file opened, is listed here for the project
          owners.
        </p>
      </Panel>
      <Panel title="References">
        {v.record.references.length === 0 ? (
          <p className="text-sm text-muted">No documents, form submissions or cards yet.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {v.record.references.map((r) => (
              <li key={`${r.kind}-${r.ref}`} className="[overflow-wrap:anywhere]">
                <Badge tone="neutral">{r.kind.replace('_', ' ')}</Badge> {r.label ?? ''}{' '}
                {r.kind === 'form_submission' && r.formId ? (
                  <Link
                    className="underline"
                    to={submissionLink(r.formId, r.ref)}
                    data-testid="reference-submission-link"
                  >
                    See where the answers are
                  </Link>
                ) : (
                  <span className="text-muted">{r.ref}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
