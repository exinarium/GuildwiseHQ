/**
 * "I already have code" on `/new`: pick a repository, wait while the computer reads it, then open the same plan screen
 * with Built with, Code lives in and the tools filled in from what was found. Failed: the reason, "Try again", "Back".
 */
import {
  devopsNameOr,
  type PlanDraftDto,
  type RepoInspectionCreate,
  type RepoInspectionDto,
} from '@aom/shared';
import { Check, Circle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useDevopsName } from '../../api/queries/agents.ts';
import { useMe } from '../../api/queries/auth.ts';
import { useRedraftPlan, useStartPlanDraft } from '../../api/queries/project-plan.ts';
import {
  useInspection,
  useStartInspection,
  useWorkstationRepos,
} from '../../api/queries/repo-inspections.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { Button, ButtonLink, ErrorBox, Spinner, TextInput } from '../../components/ui.tsx';
import { settingsLink } from '../../lib/service-home.ts';
import * as B from './bring-in-words.ts';
import { AdaAvatar } from './NewProject.tsx';
import { W_THIS_COMPUTER } from './words.ts';

export function BringIn({ draft, onDone }: { draft: PlanDraftDto | null | undefined; onDone: () => void }) {
  const start = useStartInspection();
  const [id, setId] = useState<string | undefined>();
  const [last, setLast] = useState<RepoInspectionCreate | null>(null);
  const run = async (body: RepoInspectionCreate) => {
    setLast(body);
    try {
      setId((await start.mutateAsync(body)).id);
    } catch {
      // start.error is shown on the picker
    }
  };
  if (!id)
    return <Picker draft={draft} onPick={run} onBack={onDone} busy={start.isPending} error={start.error} />;
  return (
    <Reading
      id={id}
      draft={draft}
      onOpen={onDone}
      onBack={() => setId(undefined)}
      onRetry={() => last && void run(last)}
    />
  );
}

/** The computers the user may read on: the draft's, else their own active ones. */
function useComputers(draft: PlanDraftDto | null | undefined) {
  const me = useMe();
  const all = useWorkstations();
  if (draft?.computers.length) return draft.computers;
  const mine = (all.data ?? []).filter((w) => w.userId === me.data?.user.id && w.status === 'active');
  return mine.map((w) => ({ id: w.id, name: w.name }));
}

function Picker({
  draft,
  onPick,
  onBack,
  busy,
  error,
}: {
  draft: PlanDraftDto | null | undefined;
  onPick: (b: RepoInspectionCreate) => void;
  onBack: () => void;
  busy: boolean;
  error: Error | null;
}) {
  const computers = useComputers(draft);
  const repos = useWorkstationRepos();
  const [address, setAddress] = useState('');
  const computer = computers[0];
  const computerName = computer?.name ?? W_THIS_COMPUTER;
  const devops = devopsNameOr(useDevopsName(computer?.id));
  const local = repos.data ?? [];
  return (
    <section className="flex flex-col gap-5" data-testid="bring-picker">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-fg">{B.B_PICKER_TITLE}</h1>
        <p className="text-muted">{B.B_PICKER_LEAD(computerName, devops)}</p>
      </div>
      <p className="text-xs font-semibold tracking-wide text-subtle uppercase">{B.B_HAVE}</p>
      {local.length === 0 && (
        <p className="text-sm text-muted" data-testid="bring-empty">
          {B.B_NOTHING_TO_LIST}
        </p>
      )}
      {local.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="bring-local">
          <p className="text-sm font-semibold">
            {B.B_ON_COMPUTER(local[0]?.workstationName ?? computerName)}
          </p>
          {local.map((r) => (
            <Button
              key={`${r.workstationId}:${r.localKey}`}
              variant="secondary"
              disabled={busy}
              onClick={() =>
                onPick({ workstationId: r.workstationId, source: { kind: 'local', localKey: r.localKey } })
              }
              data-testid={`bring-local-${r.name}`}
            >
              {r.name}
            </Button>
          ))}
        </div>
      )}
      <form
        className="flex flex-col gap-3 rounded-card border border-line p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (computer && address.trim())
            onPick({ workstationId: computer.id, source: { kind: 'git', url: address.trim() } });
        }}
      >
        <TextInput
          label={B.B_PASTE}
          placeholder={B.B_ADDRESS_PLACEHOLDER}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          data-testid="bring-address"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onBack} type="button" data-testid="bring-back">
            {B.B_BACK}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !computer || !address.trim()}
            data-testid="bring-read"
          >
            {B.B_READ}
          </Button>
        </div>
      </form>
      {error && <ErrorBox error={error} />}
    </section>
  );
}

function Reading({
  id,
  draft,
  onOpen,
  onBack,
  onRetry,
}: {
  id: string;
  draft: PlanDraftDto | null | undefined;
  onOpen: () => void;
  onBack: () => void;
  onRetry: () => void;
}) {
  const q = useInspection(id);
  const devopsName = useDevopsName(q.data?.workstationId);
  const open = useStartPlanDraft();
  const redraft = useRedraftPlan();
  // Opens the plan once per attempt. A refusal stops here and is shown with "Try again" and "Back";
  // it is never re-sent on its own (the mutation objects change identity with their state).
  const opened = useRef(false);
  const [openError, setOpenError] = useState<unknown>(null);
  const i = q.data;
  const openPlan = (done: RepoInspectionDto) => {
    opened.current = true;
    setOpenError(null);
    const source = { kind: 'repository' as const, inspectionId: done.id };
    const go = draft
      ? redraft.mutateAsync({ version: draft.version, source })
      : open.mutateAsync({ source, workstationId: done.workstationId });
    void go.then(onOpen).catch((err: unknown) => setOpenError(err ?? new Error('failed')));
  };
  useEffect(() => {
    if (i?.state === 'done' && !opened.current) openPlan(i);
  });
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  if (openError && i)
    return (
      <section className="flex flex-col gap-3 pt-10" data-testid="bring-open-failed">
        <ErrorBox error={openError} onRetry={() => openPlan(i)} />
        <div className="flex justify-center">
          <Button variant="ghost" onClick={onBack} data-testid="bring-open-back">
            {B.B_BACK}
          </Button>
        </div>
      </section>
    );
  if (!i) return <Spinner />;
  const computer = i.workstationName || W_THIS_COMPUTER;
  const devops = devopsNameOr(devopsName);
  if (i.state === 'failed')
    return (
      <section
        className="flex flex-col items-center gap-3 pt-10 text-center"
        data-testid="bring-failed"
        data-failure={i.failure ?? 'clone_failed'}
      >
        <AdaAvatar />
        <h1 className="text-xl font-semibold text-fg">{B.B_FAILED(i.repoName, devops)}</h1>
        <p className="text-muted">
          {B.failureLine(i.failure ?? 'clone_failed', computer, i.message, devops)}
        </p>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onBack} data-testid="bring-failed-back">
            {B.B_BACK}
          </Button>
          {(i.failure === 'no_access' || i.failure === 'outside_limit') && (
            <ButtonLink
              to={settingsLink('code', { computer: i.workstationId })}
              data-testid="bring-open-code-hosting"
            >
              {B.B_OPEN_CODE_HOSTING}
            </ButtonLink>
          )}
          <Button variant="primary" onClick={onRetry} data-testid="bring-retry">
            {B.B_TRY_AGAIN}
          </Button>
        </div>
      </section>
    );
  const steps: { text: string; state: 'done' | 'running' | 'todo' }[] = [
    ...(i.source === 'git' ? [{ text: B.B_STEP_GET, state: 'running' as const }] : []),
    { text: B.B_STEP_WORK_OUT, state: i.source === 'git' ? ('todo' as const) : ('running' as const) },
    { text: B.B_STEP_TOOLS(computer), state: 'todo' as const },
  ];
  if (i.state === 'done') for (const s of steps) s.state = 'done';
  return (
    <section className="flex flex-col items-center gap-4 pt-10 text-center" data-testid="bring-waiting">
      <AdaAvatar />
      <h1 className="text-2xl font-semibold text-fg">{B.B_WAITING(i.repoName, devops)}</h1>
      <ol className="flex flex-col gap-2 text-left text-sm">
        {steps.map((s) => (
          <li key={s.text} data-state={s.state} className="flex items-center gap-2">
            {s.state === 'done' ? (
              <Check aria-hidden="true" className="size-4 text-success" />
            ) : s.state === 'running' ? (
              <Spinner inline label={s.text} />
            ) : (
              <Circle aria-hidden="true" className="size-4" />
            )}
            {s.text}
          </li>
        ))}
      </ol>
    </section>
  );
}
