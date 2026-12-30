import {
  BUSINESS_CARD_TYPE_LABELS,
  type BusinessCardType,
  type CardDetailResponse,
  COMPLETION_ACTION_LABELS,
  fieldCatalogue,
  freeShiftWaitSince,
  isBusinessView,
  isMockField,
  type SubworkflowChildDto,
  type WorkflowDefinition,
  workflowHasIntegrationGuard,
  workflowUsesRepos,
} from '@aom/shared';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';
import { createContext, type FormEvent, type ReactNode, useContext, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useMentionable } from '../api/queries/agent-ux.ts';
import { useWorkflows } from '../api/queries/agents.ts';
import { useCardDiff } from '../api/queries/approval.ts';
import { useMe } from '../api/queries/auth.ts';
import {
  missingFromError,
  useCancelCard,
  useCard,
  useComment,
  useMoveCard,
  useReleaseBackoff,
  useReleaseCard,
  useReopenCard,
  useSendCardToBa,
  useSpecifyCard,
} from '../api/queries/cards.ts';
import { useDecisionPolicy, useRehomeCard } from '../api/queries/members.ts';
import { useProject } from '../api/queries/projects.ts';
import { useRuns } from '../api/queries/runs.ts';
import { ApprovalPanel } from '../components/ApprovalPanel.tsx';
import { AttachmentsPanel } from '../components/AttachmentsPanel.tsx';
import { BacklogItemsPanel } from '../components/BacklogItemsPanel.tsx';
import { BackoffBadge } from '../components/BackoffBadge.tsx';
import {
  CompletionControl,
  EditCardDialog,
  PriorityControl,
  RiskTierDialog,
} from '../components/CardEdit.tsx';
import { CardPhase } from '../components/CardPhase.tsx';
import { MentionBox } from '../components/cards/MentionBox.tsx';
import { MoveToSheet } from '../components/cards/MoveToSheet.tsx';
import { DependenciesPanel } from '../components/DependenciesPanel.tsx';
import { CardDesignGateSwitch, DesignApprovalHistory } from '../components/DesignGatePanel.tsx';
import { DiffView } from '../components/DiffView.tsx';
import { DelegationStep } from '../components/delegation/DelegationSteps.tsx';
import { AskDevOpsButton } from '../components/devops/AskDevOps.tsx';
import { CardDevOpsRequests } from '../components/devops/CardDevOpsRequests.tsx';
import { E2eChangesPanel } from '../components/E2eChangesPanel.tsx';
import { EvidencePanel, TestingLinks } from '../components/EvidencePanel.tsx';
import { AgentAvatar } from '../components/Face.tsx';
import { FinalizePanel } from '../components/FinalizePanel.tsx';
import { FreeShiftWait } from '../components/FreeShiftWait.tsx';
import { FORM_START_WORDS } from '../components/forms/FormStartPanel.tsx';
import { InvestigationPanel, MainSyncNote } from '../components/InvestigationPanel.tsx';
import { CardMailReply } from '../components/MailThreadPanel.tsx';
import { McpUsagePanel } from '../components/McpUsagePanel.tsx';
import { MergeCheckPanel, MergeCheckShown } from '../components/MergeCheckPanel.tsx';
import { NeedsSplitPanel } from '../components/NeedsSplitPanel.tsx';
import { OutboundHistory } from '../components/OutboundHistory.tsx';
import { PublicationPanel } from '../components/PublicationPanel.tsx';
import { QaPanel } from '../components/QaPanel.tsx';
import { ReviewRiskPanel, RiskBadge } from '../components/ReviewRiskPanel.tsx';
import { AgentTestRuns } from '../components/runs/AgentTestRuns.tsx';
import { RunBranchDialog } from '../components/runs/RunBranchDialog.tsx';
import { RunList } from '../components/runs/RunPanel.tsx';
import { IntegrationTestsToggle, SuiteResultsPanel } from '../components/runs/SuiteResults.tsx';
import { ShiftLog } from '../components/ShiftLog.tsx';
import { ShiftClock, ShiftStopControls } from '../components/ShiftStop.tsx';
import {
  cancellableChildren,
  SplitLinks,
  StartedByLine,
  SubworkflowsPanel,
  SubworkflowWaitLine,
} from '../components/SubworkflowsPanel.tsx';
import {
  Avatar,
  Badge,
  BottomSheet,
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorBox,
  Menu,
  MenuItem,
  MenuSeparator,
  PageHeader,
  PageSkeleton,
  Panel,
  Select,
  Spinner,
  Stepper,
  Tabs,
  TextArea,
  useToast,
} from '../components/ui.tsx';
import { WorkabilityWarning } from '../components/WorkabilityWarning.tsx';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { fieldLabel } from '../lib/cardForm.ts';
import { submissionLink } from '../lib/formStarts.ts';
import { lastGood } from '../lib/lastGood.ts';
import { moveStageOptions } from '../lib/moveStages.ts';
import { landingText } from '../lib/outcomes.ts';
import { priorityLabel } from '../lib/priority.ts';
import { stageStyle } from '../lib/stages.ts';
import { formatClockTime, formatDateTime } from '../lib/time.ts';
import { verdictRows } from '../lib/verdict-rows.ts';

type CardTab = 'brief' | 'thread' | 'shifts' | 'activity' | 'files';
const TabContext = createContext<{ mobile: boolean; active: CardTab }>({ mobile: false, active: 'brief' });
/** A section of the card page: always shown on desktop; on a phone only inside its tab. */
function Sec({ t, children }: { t: CardTab; children: ReactNode }) {
  const c = useContext(TabContext);
  if (c.mobile && c.active !== t) return null;
  return <>{children}</>;
}

function renderValue(v: unknown) {
  if (Array.isArray(v)) {
    return (
      <ul className="list-disc pl-5">
        {v.map((x, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static display list
          <li key={i}>{typeof x === 'string' ? x : JSON.stringify(x)}</li>
        ))}
      </ul>
    );
  }
  if (typeof v === 'object' && v !== null) {
    return <pre className="overflow-x-auto font-mono text-xs">{JSON.stringify(v, null, 2)}</pre>;
  }
  return <p className="whitespace-pre-wrap">{String(v)}</p>;
}

function statusTone(status: string) {
  if (status === 'blocked') return 'red' as const;
  if (status === 'claimed') return 'blue' as const;
  if (status === 'done') return 'green' as const;
  if (status === 'waiting' || status === 'held') return 'amber' as const;
  return 'neutral' as const;
}

const STATUS_WORD: Record<string, string> = {
  draft: 'Draft',
  queued: 'Queued',
  claimed: 'In progress',
  blocked: 'Blocked',
  waiting: 'Waiting',
  held: 'Design ready, held',
  done: 'Done',
  cancelled: 'Cancelled',
};

interface AmbiguousCandidate {
  id: string;
  ref: string;
  title: string;
  projectName: string;
}

export function CardDetail() {
  const { ref = '' } = useParams();
  const q = useCard(ref);
  // A failed refresh keeps the last good card on screen (with the error above), so a typed comment survives it.
  const data = lastGood(q);
  const workflows = useWorkflows(data?.card.projectId);
  if (q.isPending)
    return (
      <div className="mx-auto max-w-6xl">
        <PageSkeleton label="Loading card" />
      </div>
    );
  if (!data) {
    const err = q.error as {
      code?: string;
      status?: number;
      details?: { candidates?: AmbiguousCandidate[] };
    };
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title="Card" back={{ to: '/', label: 'Back to the board' }} />
        {err.status === 404 ? (
          <EmptyState
            title="Card not found"
            description={`Nothing is called ${ref}, or you do not have access to its project.`}
          />
        ) : (
          <ErrorBox error={q.error} onRetry={() => q.refetch()} />
        )}
        {err.code === 'ambiguous_ref' && (
          <ul data-testid="ambiguous-card-candidates" className="mt-3 flex flex-col gap-2">
            {(err.details?.candidates ?? []).map((c) => (
              <li key={c.id}>
                <Link
                  to={`/cards/${c.id}`}
                  className="block rounded-card border border-line bg-surface p-3 hover:border-control"
                >
                  <span className="font-mono text-sm text-muted">{c.ref}</span>{' '}
                  <span className="font-medium text-fg">{c.title}</span>
                  <span className="block text-sm text-subtle">in {c.projectName}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  const candidates = (workflows.data ?? [])
    .map((w) => w.definition)
    .filter((d) => d.key === data.card.workflowKey)
    .sort((x, y) => y.version - x.version);
  const wf = candidates.find((d) => d.version === data.card.workflowVersion) ?? candidates[0];
  return <CardDetailView data={data} workflow={wf} refreshError={q.error} onRetry={() => q.refetch()} />;
}

export function CardDetailView({
  data,
  workflow,
  refreshError,
  onRetry,
}: {
  data: CardDetailResponse;
  workflow: WorkflowDefinition | undefined;
  /** A failed refresh while the last good card is shown. */
  refreshError?: unknown;
  onRetry?: () => void;
}) {
  const { card, handoffs, transitions, activity, thread, currentShift, permissions, blockers } = data;
  const specify = useSpecifyCard(card.id);
  const sendToBa = useSendCardToBa(card.id);
  const release = useReleaseCard(card.id);
  const releaseBackoff = useReleaseBackoff(card.id);
  const policy = useDecisionPolicy(card.id);
  const rehome = useRehomeCard(card.id);
  const me = useMe();
  const projectDetail = useProject(card.projectId);
  const localCode = !!projectDetail.data?.repos?.some((r) => !r.removedAt && r.local);
  const expert = me.data?.user?.gitExpert === true;
  const business = isBusinessView(me.data?.activeOrg);
  const [dialog, setDialog] = useState<'move' | 'moveto' | 'cancel' | 'edit' | 'risk' | 'reopen' | null>(
    null,
  );
  const [confirm, setConfirm] = useState<'release' | 'rehome' | null>(null);
  const mobile = useIsMobile();
  const [tab, setTab] = useState<CardTab>('brief');
  const [searchParams] = useSearchParams();
  const changeParam = searchParams.get('change');
  const checkParam = searchParams.get('check');
  const [actionsOpen, setActionsOpen] = useState(false);
  const toast = useToast();
  const mockUi = me.data?.features?.mockUi ?? false;
  const missing = missingFromError(specify.error);
  // A draft with no repository: the BA finds it (or splits the card per repository) when a project has several.
  const sendToBaOffered = permissions.canSpecify && data.canSendToBa === true;
  const catalogue = workflow ? fieldCatalogue(workflow.fieldSet, workflow.customFields) : {};
  // Mock-runtime fields (Mock script, ...) are shown only in mock mode.
  const keys = Object.keys(card.fields).filter((k) => mockUi || !isMockField(k));
  const timeline = [
    ...transitions.map((t) => ({ ...t, sort: t.at, tie: t.id, entry: 'transition' as const })),
    ...activity.map((a) => ({ ...a, sort: a.at, tie: a.id, entry: 'activity' as const })),
    // what the card's agents delegated, as sub-steps between the transitions
    ...(data.delegations ?? []).map((d, i) => ({ ...d, sort: d.at, tie: i, entry: 'delegation' as const })),
  ].sort(
    (a, b) =>
      a.sort.localeCompare(b.sort) ||
      (a.entry === b.entry ? a.tie - b.tie : a.entry === 'transition' ? -1 : 1),
  );

  const stages = (workflow?.stages ?? []).map((st) => ({
    id: st.id,
    label: st.label,
    color: stageStyle(st.column).color,
  }));
  const active = card.status !== 'done' && card.status !== 'cancelled';
  // The integration tests switch is the owner's until the Test stage starts (then the environment and results exist).
  const testAt = (workflow?.stages ?? []).findIndex((st) => st.id === 'test');
  const testStarted =
    testAt >= 0 && (workflow?.stages ?? []).findIndex((st) => st.id === card.stage) >= testAt;
  const canRehome = permissions.canMove && !card.claimedByAgentName && active;
  const canRelease = permissions.canRelease && card.status === 'claimed';
  const canCancel = permissions.canCancel && active;
  const hasMore = canRelease || canRehome || canCancel;

  return (
    <div className="mx-auto max-w-6xl">
      {mobile && (
        <div className="mb-1 flex items-center justify-between gap-2">
          <Link
            to={`/p/${card.ref.slice(0, Math.max(0, card.ref.lastIndexOf('-')))}/board`}
            className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-fg"
            aria-label="Back to the board"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            <span>Back to the board</span>
          </Link>
          <div className="flex items-center gap-2">
            {permissions.canSpecify && card.status === 'draft' && (
              <Button variant="primary" loading={specify.isPending} onClick={() => specify.mutate(undefined)}>
                Specify
              </Button>
            )}
            {sendToBaOffered && (
              <Button loading={sendToBa.isPending} onClick={() => sendToBa.mutate(undefined)}>
                Send to BA
              </Button>
            )}
            <Button data-testid="card-actions" onClick={() => setActionsOpen(true)}>
              <MoreHorizontal aria-hidden="true" className="size-4" />
              Actions
            </Button>
          </div>
        </div>
      )}
      {/* Always rendered (it is empty without an error), so the card below keeps its place and the typed comment. */}
      <ErrorBox error={refreshError} onRetry={onRetry} />
      <PageHeader
        {...(mobile
          ? {}
          : {
              back: {
                to: `/p/${card.ref.slice(0, Math.max(0, card.ref.lastIndexOf('-')))}/board`,
                label: 'Back to the board',
              },
            })}
        // the ref chip below already shows the ref on a phone
        title={mobile ? card.title : `${card.ref} ${card.title}`}
        documentTitle={`${card.ref} ${card.title}`}
        eyebrow={
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="rounded-[6px] bg-sunken px-1.5 py-0.5 font-mono text-xs font-semibold text-muted">
              {card.ref}
            </span>
            <Badge tone={statusTone(card.status)}>{STATUS_WORD[card.status] ?? card.status}</Badge>
            <Badge>{BUSINESS_CARD_TYPE_LABELS[card.cardType as BusinessCardType] ?? card.cardType}</Badge>
            {card.reworkRound > 0 && <Badge tone="violet">Rework {card.reworkRound}</Badge>}
            <BackoffBadge backoff={card.backoff} />
            <WorkabilityWarning
              workability={data.workability}
              projectId={card.projectId}
              className="w-full max-w-xl rounded-control border"
            />
          </div>
        }
        sub={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span data-testid="card-column" className="font-medium text-fg">
              {card.column}
            </span>
            {card.claimedByAgentName ? (
              <span className="inline-flex items-center gap-1.5">
                <AgentAvatar agentId={card.claimedByAgentId} name={card.claimedByAgentName} size={20} />
                {card.claimedByAgentName}
              </span>
            ) : (
              card.status !== 'done' && card.status !== 'cancelled' && <span>Not claimed yet</span>
            )}
          </span>
        }
        actions={
          mobile ? undefined : (
            <>
              {permissions.canSpecify && card.status === 'draft' && (
                <Button
                  variant="primary"
                  loading={specify.isPending}
                  onClick={() => specify.mutate(undefined)}
                >
                  Specify
                </Button>
              )}
              {sendToBaOffered && (
                <Button
                  data-testid="send-to-ba"
                  loading={sendToBa.isPending}
                  onClick={() => sendToBa.mutate(undefined)}
                >
                  Send to BA
                </Button>
              )}
              {permissions.canEdit && workflow && (
                <Button data-testid="edit-card" onClick={() => setDialog('edit')}>
                  Edit
                </Button>
              )}
              {permissions.canMove && <Button onClick={() => setDialog('move')}>Move</Button>}
              {permissions.canReopen && workflow && (
                <Button data-testid="reopen-card" onClick={() => setDialog('reopen')}>
                  Reopen
                </Button>
              )}
              {card.repoId && card.homeWorkstationId && card.status !== 'cancelled' && (
                <RunBranchDialog
                  projectId={card.projectId}
                  card={{
                    id: card.id,
                    ref: card.ref,
                    repoId: card.repoId,
                    homeWorkstationId: card.homeWorkstationId,
                  }}
                />
              )}
              {
                <AskDevOpsButton
                  variant="quiet"
                  request={{
                    origin: 'card',
                    projectId: card.projectId,
                    cardId: card.id,
                    cardLabel: `${card.ref} ${card.title}`,
                    ...(data.workability?.ok === false && data.workability.reason
                      ? { errorText: data.workability.reason }
                      : {}),
                  }}
                />
              }
              {permissions.canReleaseBackoff && (
                <Button
                  data-testid="release-backoff"
                  loading={releaseBackoff.isPending}
                  title="Retry the card now instead of waiting for the back-off to end"
                  onClick={() => releaseBackoff.mutate(undefined)}
                >
                  Release back-off
                </Button>
              )}
              {hasMore && (
                <Menu label="More actions" trigger={<MoreHorizontal aria-hidden="true" className="size-4" />}>
                  {canRelease && (
                    <MenuItem
                      description="Let another agent claim it. The current attempt stops."
                      onSelect={() => setConfirm('release')}
                    >
                      Release
                    </MenuItem>
                  )}
                  {canRehome && (
                    <MenuItem
                      description="Forget its computer and worktree: the stage restarts from the base branch."
                      onSelect={() => setConfirm('rehome')}
                    >
                      Re-home
                    </MenuItem>
                  )}
                  {canCancel && (
                    <>
                      {(canRelease || canRehome) && <MenuSeparator />}
                      <MenuItem danger onSelect={() => setDialog('cancel')}>
                        Cancel card
                      </MenuItem>
                    </>
                  )}
                </Menu>
              )}
            </>
          )
        }
      />
      {stages.length > 0 && card.status !== 'cancelled' && (
        <div className="mb-5 rounded-card border border-line bg-surface px-4 py-3">
          <Stepper steps={stages} currentId={card.stage} label="Workflow stages" />
        </div>
      )}
      {missing.length > 0 && (
        <Callout tone="danger" role="alert" className="mb-4">
          Cannot specify yet. Missing:{' '}
          {missing.map((m) => (workflow ? fieldLabel(workflow, m) : m)).join(', ')}
        </Callout>
      )}
      {sendToBa.data?.baNotice && (
        <Callout tone="info" role="status" className="mb-4" data-testid="send-to-ba-notice">
          {sendToBa.data.baNotice}
        </Callout>
      )}
      {!missing.length && (
        <ErrorBox
          error={
            sendToBa.error ??
            specify.error ??
            release.error ??
            releaseBackoff.error ??
            rehome.error ??
            policy.error
          }
        />
      )}
      {blockers.length > 0 && (
        <Callout
          tone="warning"
          role="status"
          data-testid="card-blockers"
          className="mb-4"
          title="Waiting for your answer"
        >
          Blocked by{' '}
          {blockers.map((b, i) => (
            <span key={b.deskItemId}>
              {i > 0 && ', '}
              <Link to={`/desk#desk-item-${b.deskItemId}`} className="font-medium underline">
                {b.title}
              </Link>
              {b.wait && (
                <>
                  {' ('}
                  <FreeShiftWait wait={b.wait} testId={`card-blocker-wait-${b.deskItemId}`} />)
                </>
              )}
            </span>
          ))}
          . Answer it on the desk to put this card back in the queue.
        </Callout>
      )}

      {data.baWait && (
        <Callout tone="warning" role="status" data-testid="card-ba-wait" className="mb-4">
          BA task {freeShiftWaitSince(formatClockTime(data.baWait.since))}. The BA's computer is at its shift
          limit; once the task has waited two minutes, it gets the next free shift before a new card.
        </Callout>
      )}

      {(data.waitingOnWorkstations ?? []).map((w) => (
        <Callout
          key={w.workstationId}
          tone="warning"
          role="status"
          data-testid="card-waiting-workstation"
          className="mb-4"
        >
          Waiting for approval on <span className="font-medium">{w.workstationName}</span>
          {w.online ? '' : ' (offline)'}
          {w.count > 1 ? `: ${w.count} requests` : ''}.{' '}
          {w.mine ? (
            <>
              <Link
                to={`/settings/computers/${w.workstationId}/approvals`}
                className="font-medium underline"
                data-testid="card-waiting-approvals-link"
              >
                Open approvals page
              </Link>
              {w.deskItemId && (
                <>
                  {' · '}
                  <Link to={`/desk#desk-item-${w.deskItemId}`} className="font-medium underline">
                    Desk item
                  </Link>
                </>
              )}
            </>
          ) : (
            'Its owner decides there.'
          )}
        </Callout>
      ))}

      {changeParam && (
        <ShownChange cardId={card.id} change={changeParam} handoffs={handoffs} transitions={transitions} />
      )}
      {checkParam && (
        <MergeCheckShown cardId={card.id} checkId={checkParam} checks={data.testing?.mergeChecks} />
      )}
      <NeedsSplitPanel needsSplit={data.needsSplit} />
      <SplitLinks splitInto={data.splitInto} splitFrom={data.splitFrom} />
      <SubworkflowWaitLine data={data.subworkflows} />
      <StartedByLine data={data.subworkflows} />
      {data.testing && (
        <TestingLinks
          testing={data.testing}
          status={card.status}
          hideWaiting={data.subworkflows?.children.some((c) => c.state === 'open') ?? false}
        />
      )}
      <MainSyncNote card={card} />

      {mobile && (
        <Tabs
          label="Card sections"
          prefix="card"
          value={tab}
          onChange={(id) => setTab(id as CardTab)}
          tabs={[
            { id: 'brief', label: 'Brief' },
            {
              id: 'thread',
              label: 'Thread',
              badge: <span className="text-xs text-subtle">{thread.length}</span>,
            },
            { id: 'shifts', label: 'Shifts' },
            { id: 'activity', label: 'Activity' },
            {
              id: 'files',
              label: 'Files',
              badge: <span className="text-xs text-subtle">{(data.attachments ?? []).length}</span>,
            },
          ]}
        />
      )}
      <TabContext.Provider value={{ mobile, active: tab }}>
        <div
          className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
          {...(mobile
            ? { role: 'tabpanel', id: `card-panel-${tab}`, 'aria-labelledby': `card-tab-${tab}` }
            : {})}
        >
          <div className="flex min-w-0 flex-col gap-4">
            <Sec t="brief">
              <DependenciesPanel card={card} wait={data.workability?.dependencyWait} />
              <BacklogItemsPanel card={card} />
              <ReviewRiskPanel risk={card.reviewRisk} />
              <E2eChangesPanel entries={card.e2eChanges} />
              {data.qa && <QaPanel cardId={card.id} qa={data.qa} />}
              {data.approval && (
                <ApprovalPanel
                  cardId={card.id}
                  approval={data.approval}
                  designApproval={card.designApproval}
                />
              )}
            </Sec>
            <Sec t="shifts">
              {currentShift && currentShift.status !== 'ended' && (
                <Panel
                  title={
                    <span className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="size-2 animate-pulse-soft rounded-full bg-accent ring-1 ring-fg/20"
                      />
                      Live shift{currentShift.agentName ? ` · ${currentShift.agentName}` : ''}
                      <span className="text-sm font-normal text-subtle">{currentShift.stage}</span>
                    </span>
                  }
                >
                  <div
                    className="mb-3 flex flex-wrap items-center justify-between gap-2"
                    data-testid="shift-controls"
                  >
                    <ShiftClock shift={currentShift} />
                    {permissions.canRelease && <ShiftStopControls shift={currentShift} />}
                  </div>
                  <ShiftLog key={currentShift.id} shift={currentShift} />
                </Panel>
              )}
              <CardRuns cardId={card.id} />
              <McpUsagePanel usage={data.mcpUsage ?? []} />
            </Sec>
            <Sec t="brief">
              {data.publication && <PublicationPanel publication={data.publication} />}
              {data.formSubmission && (
                <p className="text-sm text-fg" data-testid="card-form-submission">
                  From a form submission: {data.formSubmission.formTitle}{' '}
                  <Link
                    className="underline"
                    to={submissionLink(data.formSubmission.formId, data.formSubmission.submissionId)}
                    data-testid="card-form-submission-link"
                  >
                    See where the answers are
                  </Link>
                  <span className="block text-muted" data-testid="card-form-note">
                    {FORM_START_WORDS.cardNote}
                  </span>
                </p>
              )}
              <InvestigationPanel card={card} />
              {card.designApproval && !data.approval?.design && (
                <Panel title="Design approval" data-testid="card-design-approval">
                  <DesignApprovalHistory approval={card.designApproval} />
                </Panel>
              )}
              {data.designGate && (data.designGate.canChange || data.designGate.on) && (
                <CardDesignGateSwitch cardId={card.id} gate={data.designGate} />
              )}
              {keys.length > 0 && (
                <Panel title={business ? 'Details' : 'What to build'} data-testid="card-spec">
                  <dl className="flex flex-col gap-4 text-base">
                    {keys.map((k) => (
                      <div key={k}>
                        <dt className="text-sm font-semibold text-fg">{catalogue[k]?.label ?? k}</dt>
                        <dd className="mt-1 text-muted">{renderValue(card.fields[k])}</dd>
                      </div>
                    ))}
                  </dl>
                </Panel>
              )}
            </Sec>
            <Sec t="files">
              <AttachmentsPanel
                cardId={card.id}
                attachments={data.attachments ?? []}
                canAttach={permissions.canAttach ?? false}
              />
            </Sec>
            <Sec t="shifts">
              <CardDevOpsRequests cardId={card.id} />
              <SubworkflowsPanel data={data.subworkflows} />
            </Sec>
            <Sec t="brief">
              {(data.followUps ?? []).length > 0 && (
                <section className="mt-4" aria-label="Follow-ups">
                  <h3 className="text-sm font-semibold">Follow-ups</h3>
                  <ul className="mt-1 list-disc pl-5 text-sm">
                    {(data.followUps ?? []).map((f) => (
                      <li key={f.backlogItemId}>
                        <Link to="/backlog" className="underline">
                          {f.title}
                        </Link>{' '}
                        <span className="text-subtle">
                          ({f.status}, filed from {f.cardRef})
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </Sec>
            <Sec t="thread">
              {card.origin === 'email' && <CardMailReply cardId={card.id} />}
              <ThreadPanel cardId={card.id} thread={thread} canComment={permissions.canComment} />
            </Sec>
            <Sec t="shifts">
              {data.testing && (
                <FinalizePanel
                  cardId={card.id}
                  finalize={data.testing.finalize}
                  completionAction={card.effectiveCompletionAction}
                  canAct={permissions.canMove}
                  localCode={localCode}
                />
              )}
              {data.testing && <MergeCheckPanel cardId={card.id} checks={data.testing.mergeChecks} />}
              {data.testing && <SuiteResultsPanel cardId={card.id} testing={data.testing} />}
              {data.testing && <AgentTestRuns cardId={card.id} runs={data.testing.agentRuns} />}
              {data.testing && <EvidencePanel testing={data.testing} handoffs={handoffs} />}
            </Sec>
            <Sec t="activity">
              <OutboundHistory
                cardId={card.id}
                cardRef={card.ref}
                ticket={typeof card.fields.externalRef === 'string' ? card.fields.externalRef : undefined}
                isOwner={me.data?.user.id === card.ownerUserId}
                canDraft={permissions.canMove}
              />
            </Sec>
            <Sec t="shifts">
              <Panel title={`Handoffs (${handoffs.length})`}>
                {handoffs.length === 0 && <p className="text-sm text-subtle">No handoffs yet.</p>}
                <ol className="flex flex-col gap-3" data-testid="handoffs">
                  {handoffs.map((h) => (
                    <li
                      key={h.id}
                      data-testid="handoff"
                      data-stage={h.stage}
                      data-outcome={h.outcome}
                      className="rounded-control border border-line p-3 text-base"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-xs text-subtle">
                        {h.agentName && <AgentAvatar agentId={h.agentId} name={h.agentName} size={18} />}
                        <span className="font-medium text-muted">{h.agentName ?? 'system'}</span>
                        <Badge tone={h.outcome === 'changes' || h.outcome === 'fail' ? 'red' : 'green'}>
                          {h.stage}: {h.outcome}
                        </Badge>
                        <span>{formatDateTime(h.createdAt)}</span>
                      </div>
                      {h.note && <p className="mt-2 whitespace-pre-wrap text-fg">{h.note}</p>}
                      <HandoffData data={h.data} />
                    </li>
                  ))}
                </ol>
              </Panel>
            </Sec>
          </div>

          <div className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-20 lg:self-start">
            <Sec t="brief">
              <Panel title="Details">
                <dl className="grid gap-x-4 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-1">
                  <Meta k="Stage" v={card.stage} />
                  {(!workflow || workflowUsesRepos(workflow)) && (
                    <div>
                      <dt className="text-xs font-medium text-subtle">Risk tier</dt>
                      <dd className="flex flex-wrap items-center gap-1.5 text-fg" data-testid="risk-tier">
                        <span>{card.riskTier ?? 'not set'}</span>
                        {card.riskTierOverridden && <Badge tone="violet">override</Badge>}
                        {permissions.canSetRisk && (
                          <button
                            type="button"
                            data-testid="set-risk"
                            className="text-xs text-brand-text underline"
                            onClick={() => setDialog('risk')}
                          >
                            Change
                          </button>
                        )}
                      </dd>
                    </div>
                  )}
                  {(!workflow || workflowUsesRepos(workflow)) && (
                    <>
                      {permissions.canEditCompletion ? (
                        <CompletionControl card={card} />
                      ) : expert ? (
                        <Meta
                          k="Completion action"
                          v={
                            card.effectiveCompletionAction
                              ? `${COMPLETION_ACTION_LABELS[card.effectiveCompletionAction].label}${card.completionActionSource === 'project' ? ' (project default)' : ''}`
                              : 'not set'
                          }
                        />
                      ) : (
                        <Meta k="Where it lands" v={landingText(card)} />
                      )}
                      <Meta k="Docs needed" v={card.docsNeeded ? 'yes' : 'no'} />
                      {workflow &&
                        workflowHasIntegrationGuard(workflow) &&
                        typeof card.fields.integrationTests === 'boolean' && (
                          <IntegrationTestsToggle
                            cardId={card.id}
                            value={card.fields.integrationTests}
                            editable={permissions.canMove && !testStarted}
                          />
                        )}
                      {card.designNeeded && (
                        <Meta
                          k="Investigate & design"
                          v={card.investigationOnly ? 'investigation only' : 'yes'}
                        />
                      )}
                    </>
                  )}
                  {expert && card.branchName && <Meta k="Branch" v={card.branchName} mono />}
                  {expert && verdictRows(card.lean).map((r) => <Meta key={r.k} k={r.k} v={r.v} mono />)}
                  {permissions.canEditPriority ? (
                    <PriorityControl card={card} />
                  ) : (
                    <Meta k="Priority" v={priorityLabel(card.priority)} />
                  )}
                  {(data.phase || permissions.canSetPhase) && (
                    <div className="sm:col-span-2 lg:col-span-1">
                      <dt className="sr-only">Phase</dt>
                      <dd>
                        <CardPhase
                          cardId={card.id}
                          projectId={card.projectId}
                          phase={data.phase ?? null}
                          canSet={!!permissions.canSetPhase}
                          status={card.status}
                        />
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-xs font-medium text-subtle">Who answers its questions</dt>
                    <dd className="text-fg">
                      {permissions.canMove ? (
                        <select
                          aria-label="Decision policy"
                          data-testid="decision-policy"
                          className="mt-1 h-9 w-full rounded-control border border-control bg-surface px-2 text-sm text-fg"
                          value={card.decisionPolicy}
                          disabled={policy.isPending}
                          onChange={(e) =>
                            policy.mutate(
                              { policy: e.target.value as 'owner_only' | 'any_manager' },
                              { onSuccess: () => toast.success('Decision policy updated') },
                            )
                          }
                        >
                          <option value="owner_only">Only the card owner</option>
                          <option value="any_manager">Any manager of the project</option>
                        </select>
                      ) : (
                        <span data-testid="decision-policy">
                          {card.decisionPolicy === 'any_manager'
                            ? 'Any manager of the project'
                            : 'Only the card owner'}
                        </span>
                      )}
                    </dd>
                  </div>
                </dl>
              </Panel>
            </Sec>
            <Sec t="activity">
              <Panel title="Timeline">
                <ol className="flex flex-col gap-3 text-sm" data-testid="timeline">
                  {timeline.map((t) =>
                    t.entry === 'transition' ? (
                      <li key={`t${t.id}`} className="flex flex-col border-l-2 border-line pl-3">
                        <span className="text-fg">
                          <span className="font-medium">{t.fromStage ?? 'new'}</span> →{' '}
                          <span className="font-medium">{t.toStage}</span>{' '}
                          <span className="text-xs text-subtle">({t.toStatus})</span>
                        </span>
                        <span className="text-xs text-subtle">
                          {t.reason} · {formatDateTime(t.at)}
                        </span>
                      </li>
                    ) : t.entry === 'delegation' ? (
                      <li key={`d${t.delegateId}`} data-testid="timeline-delegation">
                        <DelegationStep d={t} />
                        <span className="pl-3 text-xs text-subtle">{formatDateTime(t.at)}</span>
                      </li>
                    ) : (
                      <li
                        key={`a${t.id}`}
                        className="flex flex-col border-l-2 border-brand/40 pl-3"
                        data-testid="timeline-activity"
                        data-kind={t.kind}
                      >
                        <span className="text-fg">{t.summary}</span>
                        {t.reason && <span className="text-xs text-muted">Reason: {t.reason}</span>}
                        <span className="text-xs text-subtle">
                          {t.actorName ? `${t.actorName} · ` : ''}
                          {formatDateTime(t.at)}
                        </span>
                      </li>
                    ),
                  )}
                </ol>
              </Panel>
            </Sec>
          </div>
        </div>
      </TabContext.Provider>
      {mobile && (
        <BottomSheet
          open={actionsOpen}
          onOpenChange={setActionsOpen}
          title="Card actions"
          testId="card-actions-sheet"
        >
          <div className="flex flex-col gap-2 [&>button]:w-full [&>button]:justify-start">
            {permissions.canEdit && workflow && (
              <Button
                data-testid="edit-card"
                onClick={() => {
                  setActionsOpen(false);
                  setDialog('edit');
                }}
              >
                Edit
              </Button>
            )}
            {permissions.canMove && workflow && (
              <Button
                data-testid="move-to"
                onClick={() => {
                  setActionsOpen(false);
                  setDialog('moveto');
                }}
              >
                Move to...
              </Button>
            )}
            {permissions.canReopen && workflow && (
              <Button
                data-testid="reopen-card"
                onClick={() => {
                  setActionsOpen(false);
                  setDialog('reopen');
                }}
              >
                Reopen
              </Button>
            )}
            {permissions.canReleaseBackoff && (
              <Button
                data-testid="release-backoff"
                loading={releaseBackoff.isPending}
                onClick={() => {
                  setActionsOpen(false);
                  releaseBackoff.mutate(undefined);
                }}
              >
                Release back-off
              </Button>
            )}
            {canRelease && (
              <Button
                onClick={() => {
                  setActionsOpen(false);
                  setConfirm('release');
                }}
              >
                Release
              </Button>
            )}
            {canRehome && (
              <Button
                onClick={() => {
                  setActionsOpen(false);
                  setConfirm('rehome');
                }}
              >
                Re-home
              </Button>
            )}
            {
              <AskDevOpsButton
                variant="quiet"
                request={{
                  origin: 'card',
                  projectId: card.projectId,
                  cardId: card.id,
                  cardLabel: `${card.ref} ${card.title}`,
                }}
              />
            }
            {canCancel && (
              <Button
                variant="danger-ghost"
                onClick={() => {
                  setActionsOpen(false);
                  setDialog('cancel');
                }}
              >
                Cancel card
              </Button>
            )}
          </div>
        </BottomSheet>
      )}
      {mobile && workflow && permissions.canMove && (
        <MoveToSheet
          open={dialog === 'moveto'}
          onClose={() => setDialog(null)}
          workflow={workflow}
          card={{
            id: card.id,
            ref: card.ref,
            stage: card.stage,
            projectId: card.projectId,
            workflowKey: card.workflowKey,
            workflowVersion: card.workflowVersion,
          }}
          targetIds={data.moveTargets?.map((t) => t.id)}
        />
      )}

      <ConfirmDialog
        open={confirm === 'release'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`Release ${card.ref}?`}
        description="The agent's claim ends so another agent can take the card. The agent's work so far is saved on the card's branch."
        confirmLabel="Release card"
        pending={release.isPending}
        onConfirm={() =>
          release.mutate(undefined, {
            onSuccess: () => {
              setConfirm(null);
              toast.success(`${card.ref} released`);
            },
            onError: () => setConfirm(null),
          })
        }
      />
      <ConfirmDialog
        open={confirm === 'rehome'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`Re-home ${card.ref}?`}
        description="The card forgets its computer and worktree. The stage restarts from the base branch."
        confirmLabel="Re-home card"
        pending={rehome.isPending}
        onConfirm={() =>
          rehome.mutate(undefined, {
            onSuccess: () => {
              setConfirm(null);
              toast.success(`${card.ref} re-homed`);
            },
            onError: () => setConfirm(null),
          })
        }
      />
      {workflow && (
        <MoveDialog
          open={dialog === 'move'}
          onOpenChange={(o) => !o && setDialog(null)}
          cardId={card.id}
          workflow={workflow}
          current={card.stage}
          targetIds={data.moveTargets?.map((t) => t.id)}
        />
      )}
      {workflow && permissions.canReopen && (
        <ReopenDialog
          open={dialog === 'reopen'}
          onOpenChange={(o) => !o && setDialog(null)}
          cardId={card.id}
          workflow={workflow}
          branchName={card.branchName}
        />
      )}
      {workflow && permissions.canEdit && dialog === 'edit' && (
        <EditCardDialog
          open
          onOpenChange={(o) => !o && setDialog(null)}
          card={card}
          workflow={workflow}
          mockUi={mockUi}
        />
      )}
      {permissions.canSetRisk && dialog === 'risk' && (
        <RiskTierDialog open onOpenChange={(o) => !o && setDialog(null)} card={card} />
      )}
      <CancelDialog
        open={dialog === 'cancel'}
        onOpenChange={(o) => !o && setDialog(null)}
        cardId={card.id}
        waitingOn={cancellableChildren(card.status, data.subworkflows)}
      />
    </div>
  );
}

/** "Show the change" from the report: the handoff and the stage move that carry the decided commit (or the latest ones). */
export function ShownChange({
  cardId,
  change,
  handoffs,
  transitions,
}: {
  cardId: string;
  change: string;
  handoffs: CardDetailResponse['handoffs'];
  transitions: CardDetailResponse['transitions'];
}) {
  const sha = change === 'latest' ? null : change;
  const match = sha
    ? handoffs.filter((h) => JSON.stringify(h.data).includes(sha) || h.note.includes(sha))
    : [];
  const handoff = match.at(-1) ?? handoffs.at(-1);
  const transition = transitions.at(-1);
  const diff = useCardDiff(cardId, true, sha);
  return (
    <section
      id="shown-change"
      aria-label="The change"
      data-testid="shown-change"
      className="my-3 rounded-card border border-accent bg-surface p-3 text-sm"
    >
      <h3 className="font-semibold">The change this decision made</h3>
      {sha && <p className="font-mono text-xs text-subtle">{sha}</p>}
      {handoff ? (
        <p className="mt-1">
          <span className="text-subtle">
            {handoff.stage} · {handoff.outcome}
            {sha && match.length === 0 ? ' (latest handoff)' : ''}:
          </span>{' '}
          {handoff.note}
        </p>
      ) : (
        <p className="mt-1 text-subtle">No handoff recorded yet.</p>
      )}
      {transition && (
        <p className="mt-1 text-subtle">
          Latest move: {transition.fromStage ?? 'start'} → {transition.toStage}
          {transition.reason ? ` (${transition.reason})` : ''}
        </p>
      )}
      {diff.isLoading && <Spinner label="Loading the diff" />}
      {diff.data && (
        <div className="mt-2" data-testid="shown-change-diff">
          <DiffView diff={diff.data.body} truncated={diff.data.truncated} />
        </div>
      )}
    </section>
  );
}

function Meta({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div>
      <dt className="text-xs font-medium text-subtle">{k}</dt>
      <dd className={mono ? 'font-mono text-xs break-all text-fg' : 'text-fg'}>{v}</dd>
    </div>
  );
}

function HandoffData({ data }: { data: Record<string, unknown> }) {
  const reasons = Array.isArray(data.reasons) ? (data.reasons as string[]) : [];
  const missed = Array.isArray(data.criteriaMissed) ? (data.criteriaMissed as string[]) : [];
  const score = typeof data.score === 'number' ? data.score : null;
  const risk = data.risk === 'low' || data.risk === 'medium' || data.risk === 'high' ? data.risk : null;
  const analysis = typeof data.riskAnalysis === 'string' ? data.riskAnalysis : '';
  const qaFocus = typeof data.qaFocus === 'string' ? data.qaFocus : '';
  if (!reasons.length && !missed.length && score === null && !risk) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs" data-testid="handoff-review">
      {score !== null && <Badge>Score {score}/5</Badge>}
      {risk && <RiskBadge level={risk} />}
      {reasons.map((r) => (
        <Badge key={r} tone="red">
          {r.replaceAll('_', ' ')}
        </Badge>
      ))}
      {missed.map((m) => (
        <span key={m} className="text-subtle">
          Missed: {m}
        </span>
      ))}
      {qaFocus && <span className="basis-full text-subtle">QA focus: {qaFocus}</span>}
      {analysis && (
        <details className="basis-full" data-testid="handoff-risk-analysis">
          <summary className="cursor-pointer text-subtle">Risk analysis</summary>
          <p className="mt-1 whitespace-pre-wrap text-muted">{analysis}</p>
        </details>
      )}
    </div>
  );
}

function ThreadPanel({
  cardId,
  thread,
  canComment,
}: {
  cardId: string;
  thread: CardDetailResponse['thread'];
  canComment: boolean;
}) {
  const comment = useComment(cardId);
  const mentionable = useMentionable(cardId, canComment);
  const toast = useToast();
  const [body, setBody] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    comment.mutate(body.trim(), {
      onSuccess: (r) => {
        setBody('');
        const started = r?.mentions?.filter((m) => m.status === 'started') ?? [];
        if (started.length)
          toast.success(`${started.map((m) => m.agentName).join(', ')} will answer in the thread`);
      },
    });
  };
  return (
    <Panel>
      <h2 className="mb-3 text-lg font-semibold text-fg">Thread</h2>
      <ul className="flex flex-col gap-2" data-testid="thread">
        {thread.length === 0 && <li className="text-sm text-subtle">No messages yet.</li>}
        {thread.map((m) => (
          <li key={m.id} className="text-sm">
            <div className="flex items-center gap-1.5 text-xs text-subtle">
              {m.authorName &&
                (m.authorKind === 'agent' ? (
                  <AgentAvatar agentId={m.authorAgentId} name={m.authorName} size={16} />
                ) : (
                  <Avatar name={m.authorName} size={16} />
                ))}
              <span className="font-medium">{m.authorName ?? m.authorKind}</span>
              {/* An API key's operator user is named "<key> (API key)": mark it, it is never a person. */}
              {m.authorName?.endsWith(' (API key)') && <Badge data-testid="operator-badge">API key</Badge>}
              <Badge>{m.kind}</Badge>
              <span>{formatDateTime(m.createdAt)}</span>
            </div>
            <p className="mt-0.5 whitespace-pre-wrap">{m.body}</p>
          </li>
        ))}
      </ul>
      {canComment && (
        <form onSubmit={submit} className="mt-3 flex flex-col gap-2" aria-label="Add comment">
          <MentionBox
            label="Comment"
            value={body}
            onChange={setBody}
            agents={mentionable.data?.agents ?? []}
          />
          <ErrorBox error={comment.error} />
          <Button
            type="submit"
            variant="primary"
            disabled={!body.trim() || comment.isPending}
            className="self-start"
          >
            Post comment
          </Button>
        </form>
      )}
    </Panel>
  );
}

export function MoveDialog({
  open,
  onOpenChange,
  cardId,
  workflow,
  current,
  targetIds,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  cardId: string;
  workflow: WorkflowDefinition;
  current: string;
  /** The stages the server accepts (`moveTargets`); the shared rules apply when absent. */
  targetIds?: string[] | undefined;
}) {
  const move = useMoveCard(cardId);
  const toast = useToast();
  const stages = moveStageOptions(workflow, current, targetIds);
  const [picked, setToStage] = useState('');
  const toStage = stages.some((s) => s.id === picked) ? picked : (stages[0]?.id ?? '');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!toStage) return setErr('There is no stage to move this card to');
    if (!reason.trim()) return setErr('A reason is required');
    setErr('');
    move.mutate(
      { toStage, reason: reason.trim() },
      {
        onSuccess: (res) => {
          setReason('');
          onOpenChange(false);
          const notice = (res as { moveNotice?: string } | undefined)?.moveNotice;
          if (notice) toast.info(notice);
        },
      },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Move card"
      description="Override the workflow and move this card to another stage."
    >
      <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
        <Select label="Target stage" value={toStage} onChange={(e) => setToStage(e.target.value)}>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </Select>
        <TextArea label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} error={err} />
        <ErrorBox error={move.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Close</Button>
          <Button type="submit" variant="primary" disabled={move.isPending || !toStage}>
            Move card
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ReopenDialog({
  open,
  onOpenChange,
  cardId,
  workflow,
  branchName,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  cardId: string;
  workflow: WorkflowDefinition;
  branchName: string | null;
}) {
  const reopen = useReopenCard(cardId);
  const toast = useToast();
  const stages = workflow.stages.filter((s) => s.kind === 'agent' || s.kind === 'manual');
  const [toStage, setToStage] = useState((stages.find((s) => s.kind === 'agent') ?? stages[0])?.id ?? '');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return setErr('A reason is required');
    setErr('');
    reopen.mutate(
      { toStage, reason: reason.trim() },
      {
        onSuccess: () => {
          setReason('');
          onOpenChange(false);
          toast.success('Card reopened');
        },
      },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Reopen card"
      description={`The card goes back to work in the stage you pick. Its branch${branchName ? ` (${branchName})` : ''} is kept and the next shift continues on it; an open pull request is kept and reused when the card is finalized again.`}
    >
      <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
        <Select label="Reopen into" value={toStage} onChange={(e) => setToStage(e.target.value)}>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </Select>
        <TextArea label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} error={err} />
        <ErrorBox error={reopen.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Close</Button>
          <Button type="submit" variant="primary" disabled={reopen.isPending}>
            Reopen card
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function CancelDialog({
  open,
  onOpenChange,
  cardId,
  waitingOn = [],
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  cardId: string;
  /** Open sub-workflow children this card waits on and the viewer may cancel. */
  waitingOn?: SubworkflowChildDto[];
}) {
  const cancel = useCancelCard(cardId);
  const [reason, setReason] = useState('');
  const [alsoChildren, setAlsoChildren] = useState(false);
  const [err, setErr] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return setErr('A reason is required');
    setErr('');
    cancel.mutate(
      { reason: reason.trim(), alsoCancelChildren: waitingOn.length > 0 && alsoChildren },
      { onSuccess: () => onOpenChange(false) },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Cancel card"
      description="The card leaves the board. Any active claim is released."
    >
      <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
        <TextArea label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} error={err} />
        {waitingOn.length > 0 && (
          <label className="inline-flex items-start gap-2 text-sm" data-testid="cancel-children">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={alsoChildren}
              onChange={(e) => setAlsoChildren(e.target.checked)}
            />
            <span>
              Also cancel the card{waitingOn.length > 1 ? 's' : ''} it is waiting for:{' '}
              {waitingOn.map((c) => `${c.child.ref}${c.child.title ? ` (${c.child.title})` : ''}`).join(', ')}
              <span className="block text-xs text-subtle">
                Left unticked, {waitingOn.length > 1 ? 'they keep' : 'it keeps'} running on its own.
              </span>
            </span>
          </label>
        )}
        <ErrorBox error={cancel.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Keep card</Button>
          <Button type="submit" variant="danger" disabled={cancel.isPending}>
            Confirm cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The run environments started for this card (the panel shows state, links, expiry and logs). */
function CardRuns({ cardId }: { cardId: string }) {
  const runs = useRuns({ cardId });
  if (!runs.data || runs.data.length === 0) return null;
  return (
    <div data-testid="card-runs">
      <RunList envs={runs.data} />
    </div>
  );
}
