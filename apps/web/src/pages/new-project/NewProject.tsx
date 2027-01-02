/**
 * `/new`: a project from one sentence (boards np-01 to np-05, p-10, p-11). Ada drafts the plan on the user's computer;
 * the plan is kept as a draft and nothing is created until "Start the project".
 */
import { PLAN_STARTING_POINTS, type PlanDraftDto, type PlanSource, withCeoName } from '@aom/shared';
import { Check, Circle, FolderLock, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { ApiError } from '../../api/client.ts';
import {
  useAnswerPlanQuestion,
  useDiscardPlan,
  usePlanDraft,
  useRedraftPlan,
  useRetryPlan,
  useStartPlanDraft,
} from '../../api/queries/project-plan.ts';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorBox,
  PageSkeleton,
  Spinner,
  TextArea,
} from '../../components/ui.tsx';
import { useCanManageOrg } from '../../lib/orgRole.ts';
import { BringIn } from './BringIn.tsx';
import { B_TILE } from './bring-in-words.ts';
import { GameDrop } from './GameDrop.tsx';
import { GameSummary } from './GameSummary.tsx';
import { G_TILE, G_TILE_LINE } from './game-words.ts';
import { PlanView } from './PlanView.tsx';
import { StarterPick } from './StarterPick.tsx';
import { UploadPlanView } from './UploadPlanView.tsx';
import {
  failureWords,
  W_ANSWER_LABEL,
  W_DISCARD,
  W_DRAFT,
  W_DRAFTING,
  W_FILL_FORM,
  W_LEAD,
  W_MEMBER_LINE,
  W_MEMBER_TITLE,
  W_SAMPLE,
  W_SAVE_CLOSE,
  W_START_FROM,
  W_STARTER_TILE,
  W_STEP_CHECK,
  W_STEP_CHOOSE,
  W_STEP_READ,
  W_THIS_COMPUTER,
  W_TILES,
  W_TITLE,
  W_TRY_AGAIN,
} from './words.ts';

/** Starting a project is for the Owner and Admins; a Member who types the address is told so (the server refuses too). */
export function NewProject() {
  const manager = useCanManageOrg();
  if (!manager)
    return (
      <EmptyState
        icon={FolderLock}
        title={W_MEMBER_TITLE}
        description={W_MEMBER_LINE}
        data-testid="new-project-denied"
      />
    );
  return <PlanFlow />;
}

function PlanFlow() {
  const draft = usePlanDraft();
  const [redrafting, setRedrafting] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [picking, setPicking] = useState(false);
  // "I already have it as a web page": S2 (choose files) and S3 (the summary, `?upload=<id>` so a reload comes back).
  const [gameDrop, setGameDrop] = useState(false);
  const [params, setParams] = useSearchParams();
  const uploadId = params.get('upload');
  const showUpload = (id: string | null) => {
    setGameDrop(false);
    setParams(id ? { upload: id } : {});
  };
  if (gameDrop)
    return (
      <Shell>
        <GameDrop uploadId={uploadId} onUploaded={showUpload} onBack={() => setGameDrop(false)} />
      </Shell>
    );
  const nextGame = params.get('game');
  if (uploadId && nextGame !== null && /^\d{1,2}$/.test(nextGame)) {
    if (draft.isPending) return <PageSkeleton />;
    return (
      <Shell>
        <NextGame
          draft={draft.data}
          uploadId={uploadId}
          game={Number(nextGame)}
          onDone={() => showUpload(null)}
        />
      </Shell>
    );
  }
  if (uploadId)
    return (
      <Shell>
        <GameSummary
          uploadId={uploadId}
          draft={draft.data}
          onAddMore={() => setGameDrop(true)}
          onStartOver={() => showUpload(null)}
          onDrafted={() => showUpload(null)}
        />
      </Shell>
    );
  if (draft.isPending) return <PageSkeleton />;
  if (draft.isError) return <ErrorBox error={draft.error} onRetry={() => draft.refetch()} />;
  const d = draft.data;
  let body: React.ReactNode;
  if (bringing)
    body = (
      <BringIn
        draft={d}
        onDone={() => {
          setBringing(false);
          setRedrafting(false);
        }}
      />
    );
  else if (picking)
    body = (
      <StarterPick
        draft={d}
        onDone={() => {
          setPicking(false);
          setRedrafting(false);
        }}
        onBack={() => setPicking(false)}
      />
    );
  else if (!d || redrafting)
    body = (
      <Describe
        draft={d}
        onDone={() => setRedrafting(false)}
        onBringIn={() => setBringing(true)}
        onPickStarter={() => setPicking(true)}
        onWebGame={() => setGameDrop(true)}
      />
    );
  else if (d.state === 'started') return <Navigate to="/projects" replace />;
  else if (d.state === 'drafting') body = <Waiting draft={d} />;
  else if (d.state === 'question') body = <Question draft={d} />;
  else if (d.state === 'failed') body = <Failed draft={d} />;
  else if (d.plan?.upload) body = <UploadPlanView draft={d} />;
  else body = <PlanView draft={d} onRedraft={() => setRedrafting(true)} />;
  return <Shell>{body}</Shell>;
}

/** The frame of every `/new` screen: Save and close, the screen, the link to the plain form. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4 sm:p-6" data-testid="new-project">
      <div className="flex justify-end">
        <ButtonLink to="/projects" variant="ghost" size="sm" data-testid="plan-save-close">
          {W_SAVE_CLOSE}
        </ButtonLink>
      </div>
      {children}
      <p className="text-sm text-muted">
        <Link
          to="/projects?new=1"
          className="text-brand-text underline-offset-2 hover:underline"
          data-testid="plan-fill-form"
        >
          {W_FILL_FORM}
        </Link>
      </p>
    </div>
  );
}

const computerOf = (d: PlanDraftDto | null | undefined) => d?.computer?.name ?? W_THIS_COMPUTER;

/** Starts a draft from a source, or redrafts the open one; shared by the sentence box, the tiles and the stack list. */
/** "Next: plan <game>" from the setting-up page: the next game of "one project per game" is sent at once. */
function NextGame({
  draft,
  uploadId,
  game,
  onDone,
}: {
  draft: PlanDraftDto | null | undefined;
  uploadId: string;
  game: number;
  onDone: () => void;
}) {
  const { send, error } = useSendPlanSource(draft, onDone);
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    void send({ kind: 'upload', uploadId, shape: 'per_game', game });
  }, [send, uploadId, game]);
  if (error) return <ErrorBox error={error} onRetry={onDone} />;
  return <Spinner label={W_DRAFTING} />;
}

export function useSendPlanSource(draft: PlanDraftDto | null | undefined, onDone: () => void) {
  const start = useStartPlanDraft();
  const redraft = useRedraftPlan();
  const plans = usePlanDraft();
  const send = async (source: PlanSource) => {
    try {
      if (draft) await redraft.mutateAsync({ version: draft.version, source });
      else await start.mutateAsync({ source });
      onDone();
    } catch (e) {
      // Another tab already has a draft: show that one.
      if (e instanceof ApiError && e.code === 'plan_draft_exists') {
        await plans.refetch();
        onDone();
      }
    }
  };
  return { send, busy: start.isPending || redraft.isPending, error: start.error ?? redraft.error };
}

/** np-01 / p-10: one sentence or a starting point. Also "Edit" beside the quoted sentence (redraft). */
function Describe({
  draft,
  onDone,
  onBringIn,
  onPickStarter,
  onWebGame,
}: {
  draft: PlanDraftDto | null | undefined;
  onDone: () => void;
  onBringIn: () => void;
  onPickStarter: () => void;
  onWebGame: () => void;
}) {
  const { send, busy, error } = useSendPlanSource(draft, onDone);
  const ceoName = useCeoName();
  const initial = draft?.source.kind === 'sentence' ? draft.source.text : '';
  const [text, setText] = useState(initial);
  return (
    <section className="flex flex-col gap-5" data-testid="plan-describe">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-fg">{W_TITLE}</h1>
        <p className="text-muted">{withCeoName(W_LEAD, ceoName)}</p>
      </div>
      <form
        className="flex flex-col gap-3 rounded-card border border-line p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim().length >= 3) void send({ kind: 'sentence', text: text.trim() });
        }}
      >
        <TextArea
          label={W_TITLE}
          placeholder={W_SAMPLE}
          value={text}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
          data-testid="plan-sentence"
        />
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || text.trim().length < 3}
            data-testid="plan-draft"
          >
            {W_DRAFT}
          </Button>
        </div>
      </form>
      {error && !(error instanceof ApiError && error.code === 'plan_draft_exists') && (
        <ErrorBox error={error} />
      )}
      <p className="text-xs font-semibold tracking-wide text-subtle uppercase">{W_START_FROM}</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="plan-tiles">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={onWebGame}
          className="col-span-2 sm:col-span-1"
          title={G_TILE_LINE}
          data-testid="plan-tile-web-game"
        >
          <Upload aria-hidden className="size-4" />
          {G_TILE}
        </Button>
        {PLAN_STARTING_POINTS.map((p) => (
          <Button
            key={p}
            variant="secondary"
            disabled={busy}
            onClick={() => void send({ kind: 'starting_point', point: p })}
            data-testid={`plan-tile-${p}`}
          >
            {W_TILES[p]}
          </Button>
        ))}
        <Button variant="secondary" disabled={busy} onClick={onBringIn} data-testid="plan-tile-existing-code">
          {B_TILE}
        </Button>
      </div>
      <div>
        <Button variant="secondary" disabled={busy} onClick={onPickStarter} data-testid="plan-pick-stack">
          {W_STARTER_TILE}
        </Button>
      </div>
    </section>
  );
}

/** Waiting: the steps follow real events (saved, taken by the computer, the answer). */
function Waiting({ draft }: { draft: PlanDraftDto }) {
  const ceoName = useCeoName();
  const received = draft.phase === 'received';
  const steps: { text: string; state: 'done' | 'running' | 'todo' }[] = [
    { text: W_STEP_READ, state: 'done' },
    { text: W_STEP_CHECK(computerOf(draft)), state: received ? 'done' : 'running' },
    { text: W_STEP_CHOOSE, state: received ? 'running' : 'todo' },
  ];
  return (
    <section className="flex flex-col items-center gap-4 pt-10 text-center" data-testid="plan-waiting">
      <AdaAvatar />
      <h1 className="text-2xl font-semibold text-fg">{withCeoName(W_DRAFTING, ceoName)}</h1>
      <ol className="flex flex-col gap-2 text-left text-sm">
        {steps.map((s) => (
          <li
            key={s.text}
            data-state={s.state}
            className={s.state === 'todo' ? 'flex items-center gap-2 text-subtle' : 'flex items-center gap-2'}
          >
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

/** Ada could not plan from what she was told: her "I need to know..." question and an answer box. */
function Question({ draft }: { draft: PlanDraftDto }) {
  const answer = useAnswerPlanQuestion();
  const [text, setText] = useState('');
  return (
    <section className="flex flex-col gap-4" data-testid="plan-question">
      <div className="flex items-start gap-3">
        <AdaAvatar />
        <h1 className="text-xl font-semibold text-fg" data-testid="plan-question-text">
          {draft.question}
        </h1>
      </div>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) answer.mutate({ version: draft.version, answer: text.trim() });
        }}
      >
        <TextArea
          label={W_ANSWER_LABEL}
          value={text}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
          data-testid="plan-answer"
        />
        {answer.error && <ErrorBox error={answer.error} />}
        <div className="flex justify-end gap-2">
          <DiscardButton />
          <Button
            type="submit"
            variant="primary"
            disabled={!text.trim() || answer.isPending}
            data-testid="plan-answer-send"
          >
            {W_DRAFT}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Failed: what went wrong, in plain words, and "Try again". Nothing is shown of a plan that did not pass. */
function Failed({ draft }: { draft: PlanDraftDto }) {
  const retry = useRetryPlan();
  const ceoName = useCeoName();
  const w = failureWords(draft.failure ?? 'error', computerOf(draft), draft.offlineSince, ceoName);
  return (
    <section
      className="flex flex-col items-center gap-3 pt-10 text-center"
      data-testid="plan-failed"
      data-failure={draft.failure ?? 'error'}
    >
      <AdaAvatar />
      <h1 className="text-xl font-semibold text-fg">{w.headline}</h1>
      <p className="text-muted">{w.line}</p>
      {retry.error && <ErrorBox error={retry.error} />}
      <div className="flex gap-2">
        <DiscardButton />
        <Button
          variant="primary"
          onClick={() => retry.mutate()}
          disabled={retry.isPending}
          data-testid="plan-retry"
        >
          {W_TRY_AGAIN}
        </Button>
      </div>
    </section>
  );
}

export function DiscardButton() {
  const discard = useDiscardPlan();
  const navigate = useNavigate();
  return (
    <Button
      variant="ghost"
      disabled={discard.isPending}
      onClick={() => discard.mutate(undefined, { onSuccess: () => navigate('/projects') })}
      data-testid="plan-discard"
    >
      {W_DISCARD}
    </Button>
  );
}

export function AdaAvatar() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-brand-soft text-lg font-semibold text-brand-soft-fg"
    >
      G
    </span>
  );
}
