import {
  type AppDraftAnswer,
  type AppDraftDto,
  type AppDraftQuestion,
  type CardsAndScreensKind,
  cannotDoNearest,
  cardsAndScreenRows,
  type JourneyStep,
  type WhoDoesWhatKind,
  whoDoesWhat,
} from '@aom/shared';
import {
  Bot,
  CircleHelp,
  ClipboardList,
  Hourglass,
  Inbox,
  Laptop,
  type LucideIcon,
  Route,
  SquareKanban,
  User,
  UserCheck,
  Users,
  Webhook,
  Workflow,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { errorMessage } from '../../api/client.ts';
import {
  useAnswerAppDraft,
  useAppDraft,
  useDiscardAppDraft,
  useMakeAppLive,
  useOpenAppDraftPart,
  useRetryAppDraft,
  useTweakAppDraft,
} from '../../api/queries/app-drafts.ts';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import { FormRenderer } from '../../components/forms/FormRenderer.tsx';
import {
  Button,
  Callout,
  Dialog,
  ErrorBox,
  PageHeader,
  Panel,
  Select,
  Spinner,
  TextArea,
  TextInput,
} from '../../components/ui.tsx';
import { failureText, stepKindWord, stepLine, W } from './words.ts';

const STEP_ICON: Record<string, LucideIcon> = {
  gate: UserCheck,
  wait: Hourglass,
  workflow: Workflow,
  webhook_call: Webhook,
};
const stepIcon = (s: JourneyStep): LucideIcon =>
  s.kind === 'wait' && s.waitFor?.kind === 'form' ? ClipboardList : (STEP_ICON[s.kind] ?? CircleHelp);
const WHO_ICON: Record<WhoDoesWhatKind, LucideIcon> = {
  person: User,
  role: Users,
  workflow: Bot,
  computer: Laptop,
  unset: CircleHelp,
};
const SCREEN_ICON: Record<CardsAndScreensKind, LucideIcon> = {
  form: ClipboardList,
  desk_task: Inbox,
  desk_question: Inbox,
  card: SquareKanban,
  run: Route,
};
const upperFirst = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

/** One line of a panel list: an icon, the name, and a small line under it. */
function PanelRow({
  icon: Icon,
  first,
  line,
  children,
  ...rest
}: {
  icon: LucideIcon;
  first: ReactNode;
  line: ReactNode;
  children?: ReactNode;
  'data-testid'?: string;
  'data-kind'?: string;
}) {
  return (
    <li className="flex min-w-0 items-start gap-3 border-line px-4 py-3 not-first:border-t" {...rest}>
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
      {children}
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="text-sm font-medium text-fg">{first}</p>
        <div className="text-xs text-muted">{line}</div>
      </div>
    </li>
  );
}

/** What an answered question says in words: the choice that was made. */
function answerWords(a: AppDraftAnswer, dto: AppDraftDto): string {
  if (a.kind === 'text') return a.text;
  if (a.kind === 'workflow')
    return dto.choices.workflows.find((w) => w.key === a.workflowKey)?.name ?? a.workflowKey;
  if (a.kind === 'storage')
    return dto.choices.storage.find((x) => x.id === a.connectionId)?.name ?? 'Storage';
  const p = a.approver;
  if (p.kind === 'org_owner' || (p.kind === 'org_role' && p.role === 'owner')) return 'Owner';
  if (p.kind === 'org_role') return 'Admins';
  if (p.kind === 'project_owner') return 'Project owner';
  return dto.choices.members.find((m) => m.userId === p.userId)?.name ?? 'A member';
}

function QuestionControl({ q, dto, onDone }: { q: AppDraftQuestion; dto: AppDraftDto; onDone?: () => void }) {
  const answer = useAnswerAppDraft(dto.id);
  const [text, setText] = useState('');
  const send = (a: Parameters<typeof answer.mutate>[0]['answer']) =>
    answer.mutate({ version: dto.version, key: q.key, answer: a }, { onSuccess: onDone });
  const refused = answer.error ? `${W.answerRefused}: ${errorMessage(answer.error)}` : undefined;
  if (q.kind === 'text')
    return (
      <div className="flex items-end gap-2">
        <TextInput label={q.text} value={text} error={refused} onChange={(e) => setText(e.target.value)} />
        <Button size="sm" disabled={!text.trim()} onClick={() => send({ kind: 'text', text: text.trim() })}>
          Answer
        </Button>
      </div>
    );
  if (q.kind === 'storage') {
    if (!dto.choices.storage.length)
      return (
        <p>
          {q.text} {W.addStorage}:{' '}
          <Link className="underline" to="/settings/org?tab=storage">
            Storage
          </Link>
        </p>
      );
    return (
      <Select
        label={q.text}
        value=""
        error={refused}
        onChange={(e) => e.target.value && send({ kind: 'storage', connectionId: e.target.value })}
      >
        <option value="">Choose…</option>
        {dto.choices.storage.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </Select>
    );
  }
  if (q.kind === 'workflow')
    return (
      <Select
        label={q.text}
        value=""
        error={refused}
        onChange={(e) => e.target.value && send({ kind: 'workflow', workflowKey: e.target.value })}
      >
        <option value="">Choose…</option>
        {dto.choices.workflows.map((w) => (
          <option key={w.key} value={w.key}>
            {w.name}
          </option>
        ))}
      </Select>
    );
  const pick = (v: string) => {
    if (!v) return;
    if (v === 'owner') return send({ kind: 'approver', approver: { kind: 'org_role', role: 'owner' } });
    if (v === 'admin') return send({ kind: 'approver', approver: { kind: 'org_role', role: 'admin' } });
    if (v === 'project_owner') return send({ kind: 'approver', approver: { kind: 'project_owner' } });
    send({ kind: 'approver', approver: { kind: 'member', userId: v } });
  };
  return (
    <Select label={q.text} value="" onChange={(e) => pick(e.target.value)} error={refused}>
      <option value="">Choose…</option>
      <option value="owner">Owner</option>
      <option value="admin">Admins</option>
      <option value="project_owner">Project owner</option>
      {dto.choices.members.map((m) => (
        <option key={m.userId} value={m.userId}>
          {m.name}
        </option>
      ))}
    </Select>
  );
}

/** Answered questions: the choice that was made, and Change to answer again. */
function AnsweredQuestions({
  dto,
  changing,
  onChange,
}: {
  dto: AppDraftDto;
  changing: string | null;
  onChange: (key: string | null) => void;
}) {
  const open = new Set(dto.open.map((o) => o.key));
  const answered = (dto.draft?.questions ?? []).filter((x) => !open.has(x.key) && dto.answers[x.key]);
  if (!answered.length) return null;
  return (
    <section className="my-4" data-testid="answered">
      <h2 className="mb-2 font-semibold">{W.answered}</h2>
      <ul className="space-y-2">
        {answered.map((x) => (
          <li key={x.key} data-testid={`answered-${x.key}`}>
            {changing === x.key ? (
              <QuestionControl q={x} dto={dto} onDone={() => onChange(null)} />
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span>{x.text}</span>
                <strong>
                  {dto.answers[x.key] ? answerWords(dto.answers[x.key] as AppDraftAnswer, dto) : ''}
                </strong>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`change-${x.key}`}
                  onClick={() => onChange(x.key)}
                >
                  {W.change}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The draft page: panels, questions, Tweak, Open in designer, Make it live, and every state of drafting. */
export function AppDraftPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const q = useAppDraft(id);
  const retry = useRetryAppDraft(id ?? '');
  const tweak = useTweakAppDraft(id ?? '');
  const open = useOpenAppDraftPart(id ?? '');
  const live = useMakeAppLive(id ?? '');
  const discard = useDiscardAppDraft();
  const answerQ = useAnswerAppDraft(id ?? '');
  const [tweakOpen, setTweakOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [tweakText, setTweakText] = useState('');
  const [reply, setReply] = useState('');
  const [changing, setChanging] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const ceoName = useCeoName();
  if (q.isLoading) return <Spinner />;
  if (q.error || !q.data) return <ErrorBox error={q.error} />;
  const d = q.data;
  const computer = d.computer?.name ?? 'your computer';
  const draft = d.draft;
  const names = { members: d.choices.members, workflows: d.choices.workflows, computerName: computer };

  const status = (() => {
    if (d.state === 'drafting')
      return (
        <Callout tone="info" data-testid="state-drafting">
          {W.drafting(ceoName, computer)}{' '}
          {d.phase === 'received' ? 'Your computer has the request.' : 'Sending the request.'}
        </Callout>
      );
    if (d.state === 'question')
      return (
        <Callout tone="info" data-testid="state-question" title={W.asks(ceoName)}>
          <p data-testid="question-text">{d.question ?? ''}</p>
          <div className="flex items-end gap-2">
            <TextInput
              label="Your answer"
              value={reply}
              error={answerQ.error ? `${W.answerRefused}: ${errorMessage(answerQ.error)}` : undefined}
              onChange={(e) => setReply(e.target.value)}
            />
            <Button
              disabled={!reply.trim()}
              onClick={() =>
                answerQ.mutate({
                  version: d.version,
                  key: 'question',
                  answer: { kind: 'text', text: reply.trim() },
                })
              }
            >
              Answer
            </Button>
          </div>
        </Callout>
      );
    if (d.state === 'failed')
      return (
        <Callout
          tone="danger"
          data-testid={`state-failed-${d.failure ?? 'error'}`}
          actions={
            <div className="flex gap-2">
              {d.failure === 'signed_out' && (
                <Link className="underline" to="/settings/ai">
                  AI sign-in
                </Link>
              )}
              {d.failure === 'offline' && (
                <Link className="underline" to="/settings/computers">
                  Computers
                </Link>
              )}
              <Button
                size="sm"
                loading={retry.isPending}
                onClick={() => retry.mutate(undefined as never)}
                data-testid="try-again"
              >
                Try again
              </Button>
            </div>
          }
        >
          {failureText(d.failure, computer, ceoName)}
          {retry.error && (
            <p className="mt-2" role="alert" data-testid="retry-error">
              {errorMessage(retry.error)}
            </p>
          )}
        </Callout>
      );
    return null;
  })();

  return (
    <div data-testid="app-draft-page" data-state={d.state}>
      <PageHeader
        title={d.state === 'live' ? (draft?.name ?? 'Your app') : `Draft: ${draft?.name ?? 'your app'}`}
        sub={d.state === 'live' ? (d.live?.startsJourney ? W.liveSublineStarts : W.liveSubline) : W.subline}
        actions={
          d.state !== 'live' ? (
            <div className="flex flex-wrap items-center gap-2">
              {draft && (
                <p className="basis-full text-xs" data-testid="make-live-note">
                  {W.makeLiveNote}
                </p>
              )}
              <Button
                variant="ghost"
                loading={discard.isPending}
                data-testid="discard"
                onClick={() => setDiscardOpen(true)}
              >
                {W.discard}
              </Button>
              <Button
                variant="secondary"
                onClick={() => setTweakOpen(true)}
                disabled={d.state !== 'ready'}
                data-testid="tweak"
              >
                {W.tweak}
              </Button>
              <Button
                variant="secondary"
                disabled={d.state !== 'ready'}
                loading={open.isPending}
                data-testid="open-journey"
                onClick={() => open.mutate('journey', { onSuccess: (r) => navigate(`/journeys/${r.id}`) })}
              >
                {W.openInDesigner}
              </Button>
              <Button
                variant="primary"
                disabled={d.state !== 'ready' || d.open.length > 0}
                loading={live.isPending}
                data-testid="make-live"
                onClick={() => live.mutate({ version: d.version })}
              >
                {W.makeLive}
              </Button>
            </div>
          ) : null
        }
      />
      {status}
      {(live.error || open.error) && <ErrorBox error={live.error ?? open.error} />}
      {d.state === 'live' && d.live && (
        <Callout tone="success" title={W.live} data-testid="state-live">
          {d.live.startsJourney && (
            <p className="mb-2 text-sm" data-testid="live-starts-journey">
              {W.liveStartsNote}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            <Link className="underline" to={`/forms/${d.live.formId}`}>
              The form
            </Link>
            {d.live.publicUrl && (
              <span className="flex items-center gap-2" data-testid="public-link">
                <a className="underline" href={d.live.publicUrl} target="_blank" rel="noreferrer">
                  {d.live.publicUrl}
                </a>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="copy-public-link"
                  onClick={() => {
                    void navigator.clipboard?.writeText(d.live?.publicUrl ?? '');
                    setCopied(true);
                  }}
                >
                  {copied ? W.copied : W.copyLink}
                </Button>
              </span>
            )}
            <Link className="underline" to={`/journeys/${d.live.journeyId}`}>
              The journey
            </Link>
            <Button
              size="sm"
              onClick={() => navigate(`/journeys/${d.live?.journeyId}`)}
              data-testid="start-run"
            >
              Start a run
            </Button>
          </div>
        </Callout>
      )}
      {draft && d.state === 'ready' && (
        <AnsweredQuestions dto={d} changing={changing} onChange={setChanging} />
      )}
      {draft && d.state === 'ready' && d.open.length > 0 && (
        <Callout tone="warning" className="my-4">
          <section data-testid="needs-answer">
            <h2 className="mb-2 font-semibold">{W.needsAnswer}</h2>
            <ul className="space-y-3">
              {d.open.map((qq) => (
                <li key={qq.key} data-testid={`question-${qq.key}`}>
                  <QuestionControl q={qq} dto={d} />
                </li>
              ))}
            </ul>
          </section>
        </Callout>
      )}
      {draft && (
        <>
          {draft.cannotDo.length > 0 && (
            <section className="my-4 space-y-2" data-testid="cannot-do">
              {draft.cannotDo.map((c) => (
                <Callout key={`${c.limit}-${c.wish}`} tone="warning" title={W.cannotDo}>
                  {c.wish}. Nearest that works: {cannotDoNearest(c)}
                </Callout>
              ))}
            </section>
          )}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2" data-testid="panels">
            <Panel
              title={`Form: ${draft.form.settings.title}`}
              actions={
                d.opened.formId ? (
                  <Link className="underline" to={`/forms/${d.opened.formId}`}>
                    {W.inDesigner}
                  </Link>
                ) : d.state === 'ready' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="open-form"
                    loading={open.isPending}
                    onClick={() => open.mutate('form', { onSuccess: (r) => navigate(`/forms/${r.id}`) })}
                  >
                    Open form designer
                  </Button>
                ) : undefined
              }
            >
              <FormRenderer definition={draft.form} mode="readonly" />
            </Panel>
            <Panel
              title="Journey"
              padding="none"
              actions={
                d.opened.journeyId ? (
                  <Link className="underline" to={`/journeys/${d.opened.journeyId}`}>
                    {W.inDesigner}
                  </Link>
                ) : undefined
              }
            >
              <ol>
                {draft.journey.steps.map((s, i) => (
                  <PanelRow
                    key={s.id}
                    icon={stepIcon(s)}
                    data-testid={`journey-step-${s.id}`}
                    data-kind={s.kind}
                    first={`${i + 1}. ${s.label}`}
                    line={
                      <span data-testid={`step-line-${s.id}`}>
                        {s.kind === 'webhook_call' && s.url ? (
                          <span className="break-all" data-testid={`step-url-${s.id}`}>
                            {stepLine(s, d.choices)}
                          </span>
                        ) : (
                          stepLine(s, d.choices)
                        )}
                      </span>
                    }
                  >
                    <span className="sr-only">{stepKindWord(s.kind)}</span>
                  </PanelRow>
                ))}
              </ol>
            </Panel>
            <Panel title="Who does what" padding="none">
              <ul>
                {whoDoesWhat(draft, names).map((r) => (
                  <PanelRow
                    key={`${r.who}-${r.what}`}
                    icon={WHO_ICON[r.kind]}
                    first={r.who}
                    line={upperFirst(r.what)}
                  />
                ))}
              </ul>
            </Panel>
            <Panel title="Cards and screens" padding="none">
              <ul>
                {cardsAndScreenRows(draft).map((c) => (
                  <PanelRow key={c.name} icon={SCREEN_ICON[c.kind]} first={c.name} line={c.what} />
                ))}
              </ul>
            </Panel>
          </div>
        </>
      )}
      <Dialog open={discardOpen} onOpenChange={setDiscardOpen} title={W.discard} description={W.discardAsk}>
        <Button
          variant="danger"
          loading={discard.isPending}
          data-testid="discard-confirm"
          onClick={() => discard.mutate(d.id, { onSuccess: () => navigate('/apps/describe') })}
        >
          {W.discard}
        </Button>
      </Dialog>
      <Dialog open={tweakOpen} onOpenChange={setTweakOpen} title={W.tweak} description={W.tweakHint}>
        <TextArea
          label="One more sentence"
          value={tweakText}
          maxLength={500}
          onChange={(e) => setTweakText(e.target.value)}
          error={tweak.error ? errorMessage(tweak.error) : undefined}
        />
        <div className="mt-3">
          <Button
            disabled={!tweakText.trim()}
            loading={tweak.isPending}
            data-testid="tweak-send"
            onClick={() =>
              tweak.mutate(
                { version: d.version, text: tweakText.trim() },
                {
                  onSuccess: () => {
                    setTweakOpen(false);
                    setTweakText('');
                  },
                },
              )
            }
          >
            {W.tweak}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
