import {
  BOOTSTRAP_WORDS,
  DEPENDENCY_CANCELLED_SUBKIND,
  DESK_SUBKIND,
  type DeskItemDto,
  GO_WITH_ADA_LABEL,
  isPhaseDeskSubkind,
  localCommandOk,
  localStepText,
  NEEDS_SPLIT_DESK_SUBKIND,
  RELEASE_SIGNATURE_SUBKIND,
  SIZE_EXCEPTION_SUBKIND,
  WORKING_BRANCH_SUBKIND,
  withCeoName,
} from '@aom/shared';
import {
  Bell,
  Bot,
  Box,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  CornerRightUp,
  type LucideIcon,
  MessageSquare,
  ShieldCheck,
  Star,
} from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '../api/client.ts';
import { useMe } from '../api/queries/auth.ts';
import { useOverrideBudget } from '../api/queries/costs.ts';
import {
  useAnswerDeskItem,
  useDesk,
  useDismissDeskItem,
  useMarkDeskItemsRead,
  useResolveDeskItem,
  useRestoreDeskItems,
} from '../api/queries/desk.ts';
import { useResolveDevOpsApproval } from '../api/queries/devops.ts';
import { useProjects } from '../api/queries/projects.ts';
import { ApprovalDeskItem } from '../components/ApprovalDeskItem.tsx';
import { BaNote, FloorReport } from '../components/BaNote.tsx';
import { ChatDrawer } from '../components/ChatDrawer.tsx';
import { PermissionDeskItem } from '../components/ceo/CeoChatExtras.tsx';
import { CeoDecisionItem, CeoDecisionsSection, isCeoDecision } from '../components/ceo/CeoDecisions.tsx';
import {
  CeoAnswered,
  CeoRecommendation,
  CeoReportBlock,
  RememberCheckbox,
} from '../components/ceo/DeskCeo.tsx';
import { GoWithAdaButton, goWithAdaChoice } from '../components/ceo/GoWithAda.tsx';
import { useCeoName, useConfiguredCeoName } from '../components/ceo/useCeoName.ts';
import { CardCopyTile } from '../components/copy-address/CopyAddress.tsx';
import { DependencyCancelledSummary } from '../components/DependencyCancelledSummary.tsx';
import { DeskLevelIcon, DeskLevelLine, deskLevelView } from '../components/DeskLevel.tsx';
import { DigestRating } from '../components/DigestRating.tsx';
import { CiBlockedActions } from '../components/desk/CiBlockedActions.tsx';
import { CI_BLOCKED_SUBKIND, CiBlockedBlock } from '../components/desk/CiBlockedBlock.tsx';
import { DevopsParkedBlock } from '../components/desk/DevopsParkedBlock.tsx';
import { EmptyRepoBlock } from '../components/desk/EmptyRepoBlock.tsx';
import { FormOfflineLinkBlock } from '../components/desk/FormOfflineLinkBlock.tsx';
import { PasskeyApprove } from '../components/desk/PasskeyApprove.tsx';
import { SizeExceptionDeskItem } from '../components/desk/SizeExceptionDeskItem.tsx';
import { VideoManualPostBlock } from '../components/desk/VideoManualPostBlock.tsx';
import { AskDevOpsButton } from '../components/devops/AskDevOps.tsx';
import { DevOpsRequestActions } from '../components/devops/DevOpsRequestActions.tsx';
import { EscalationTrail } from '../components/EscalationTrail.tsx';
import { AgentAvatar, UserAvatar } from '../components/Face.tsx';
import { isJourneyDeskSubkind, JourneyDeskItem } from '../components/JourneyDeskItem.tsx';
import { LedgerForm } from '../components/LedgerForm.tsx';
import { LocalCommand } from '../components/LocalCommand.tsx';
import { MappingForm } from '../components/MappingForm.tsx';
import { NeedsSplitSummary } from '../components/NeedsSplitPanel.tsx';
import { OutboundApproval } from '../components/OutboundApproval.tsx';
import { PhaseDeskItem } from '../components/PhaseDeskItem.tsx';
import { QaDeskItem } from '../components/QaDeskItem.tsx';
import { ShipReleaseItem } from '../components/ShipReleaseItem.tsx';
import { ReminderBadges, SnoozeSelect, UnsnoozeButton } from '../components/SnoozeReminder.tsx';
import { cx } from '../components/ui/cx.ts';
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorBox,
  FilterChip,
  PageHeader,
  Panel,
  Select,
  Skeleton,
  TextArea,
  useToast,
} from '../components/ui.tsx';
import { WorkingBranchQuestion } from '../components/WorkingBranchQuestion.tsx';
import { HeldApproveControls, WorkstationHoldDeskItem } from '../components/WorkstationHoldDeskItem.tsx';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import {
  answerChoicesOf,
  answerText,
  choiceFor,
  defaultOption,
  deskKindLabel,
  holdsText,
  LEDGER_CHOICES,
  type LedgerChoiceKey,
  markedReadText,
  recommendedChoiceIdOf,
  sortDeskItems,
  splitByAttention,
} from '../lib/desk.ts';
import { useExpertMode } from '../lib/expert-mode.ts';
import { canUseIntake } from '../lib/intake.ts';
import { focusOf } from '../lib/integrations.ts';
import { lastGood } from '../lib/lastGood.ts';
import { PASSKEY_WORDS } from '../lib/passkey-words.ts';
import { currentEndpoint } from '../lib/push.ts';
import { isShipReleaseItem } from '../lib/releaseCounts.ts';
import { serviceLink } from '../lib/service-home.ts';
import { useOrgTerms } from '../lib/terms.ts';
import { ageLabel, formatDateTime } from '../lib/time.ts';
import { DESK_WORDS } from './desk/words.ts';

type FilterKey =
  | 'all'
  | 'blocking'
  | 'questions'
  | 'approvals'
  | 'notices'
  | 'ceo'
  | 'ceoDecisions'
  | 'snoozed';
const FILTERS: Array<{ key: FilterKey; label: string; test: (i: DeskItemDto) => boolean }> = [
  { key: 'all', label: 'All', test: () => true },
  { key: 'blocking', label: 'Blocking', test: (i) => i.attention === 'waiting' },
  { key: 'questions', label: 'Questions', test: (i) => i.kind === 'question' || i.kind === 'escalation' },
  {
    key: 'approvals',
    label: 'Approvals',
    test: (i) => i.kind === 'approval' || i.kind === 'tool' || i.subkind === DESK_SUBKIND.workstationHold,
  },
  { key: 'notices', label: 'Notices', test: (i) => i.kind === 'alert' || i.kind === 'rating' },
  { key: 'ceo', label: 'Handled by CEO', test: (i) => !!i.ceo?.actionId },
  { key: 'ceoDecisions', label: 'CEO decisions', test: isCeoDecision },
  // The items you snoozed are not in the list at all: this chip opens their own view.
  { key: 'snoozed', label: 'Snoozed', test: () => false },
];

const KIND_ICON: Record<string, LucideIcon> = {
  question: CircleHelp,
  approval: ShieldCheck,
  escalation: CornerRightUp,
  alert: Bell,
  rating: Star,
  tool: Box,
};

function DeskSkeleton() {
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">Loading the desk...</span>
      <div aria-hidden="true" className="space-y-3">
        <Skeleton className="h-8 w-56" />
        {['a', 'b', 'c'].map((k) => (
          <Skeleton key={k} className="h-40 rounded-card" />
        ))}
      </div>
    </div>
  );
}

/** The item a Desk URL points at: `/desk/<id>`, `#desk-item-<id>` (cards, pushes, mails) or `#<id>` (older palette). */
export function deskTargetId(routeId: string | undefined, hash: string): string | null {
  if (routeId) return routeId;
  if (hash.startsWith('#desk-item-')) return hash.slice('#desk-item-'.length) || null;
  const bare = hash.slice(1);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bare) ? bare : null;
}

/** The item is about this card: its own card, or one of the cards it holds. */
const isAboutCard = (i: { card?: { id: string } | null; affectedCardIds: string[] }, cardId: string) =>
  i.card?.id === cardId || i.affectedCardIds.includes(cardId);

/** A filter chip's words: the CEO chips carry the name the organization gave its CEO, or the word CEO without one. */
export function filterLabel(f: { key: FilterKey; label: string }, ceoName: string | null): string {
  if (!ceoName) return f.label;
  if (f.key === 'ceo') return `Handled by ${ceoName}`;
  if (f.key === 'ceoDecisions') return `${ceoName}’s decisions`;
  return f.label;
}

export function Desk() {
  const t = useOrgTerms();
  const me = useMe();
  const ceoName = useConfiguredCeoName();
  const open = useDesk({ status: 'open' });
  // The last good list stays on screen while a refresh fails (with the error above), so the open item, what the
  // owner typed and an open dialog survive it; it is dropped when the session ended (401).
  const list = lastGood(open);
  const hasList = list !== undefined;
  const closed = useDesk({ status: 'closed' });
  const [chatOpen, setChatOpen] = useState(false);
  const [showLedger, setShowLedger] = useState(false);
  const [params, setParams] = useSearchParams();
  const { hash, search, pathname } = useLocation();
  const nav = useNavigate();
  const mobile = useIsMobile();
  const filterKey = (FILTERS.find((f) => f.key === params.get('filter'))?.key ?? 'all') as FilterKey;
  const filter = FILTERS.find((f) => f.key === filterKey) ?? (FILTERS[0] as (typeof FILTERS)[number]);
  const [sort, setSort] = useState<'priority' | 'oldest' | 'newest'>('priority');

  // CEO decisions are for review, not decisions waiting on you: they have their own section.
  const decisions = useMemo(() => (list?.items ?? []).filter(isCeoDecision), [list]);
  // `?card=<id>` (from a board card with several items waiting): only the items about that card.
  const cardId = params.get('card');
  const items = useMemo(
    () =>
      sortDeskItems(
        (list?.items ?? []).filter((i) => !isCeoDecision(i) && (!cardId || isAboutCard(i, cardId))),
      ),
    [list, cardId],
  );
  const cardRef = cardId
    ? ((list?.items ?? []).find((i) => i.card?.id === cardId)?.card?.ref ?? 'this card')
    : null;
  const clearCard = () => {
    const next = new URLSearchParams(params);
    next.delete('card');
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const onlyDecisions = filterKey === 'ceoDecisions';
  const onlySnoozed = filterKey === 'snoozed';
  const snoozedView = useDesk({ status: 'open', snoozed: true, enabled: onlySnoozed });
  const shown = useMemo(() => {
    if (onlyDecisions || onlySnoozed) return [];
    const f = items.filter(filter.test);
    if (sort === 'oldest') return [...f].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (sort === 'newest') return [...f].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return f;
  }, [items, filter, sort, onlyDecisions, onlySnoozed]);
  // the two sections, by the server's classification only; each keeps the order of `shown`
  const sections = useMemo(() => splitByAttention(shown), [shown]);
  const showDecisions = filterKey === 'all' || onlyDecisions;
  // the order the list shows, which Previous and Next follow: waiting, for your information, CEO decisions
  const ordered = useMemo(
    () => [...sections.waiting, ...sections.fyi, ...(showDecisions ? decisions : [])],
    [sections, decisions, showDecisions],
  );

  // The selected item: `/desk/<id>`, `#desk-item-<id>` (cards, pushes, mails) or the palette's `#<id>`. The URL is
  // left as it is. On a computer with no target the first item is open; on a phone the list shows until one is tapped.
  const routeId = useParams<{ id?: string }>().id ?? /^\/desk\/([0-9a-f-]{36})$/i.exec(pathname)?.[1];
  const targetId = deskTargetId(routeId, hash);
  const targetIndex = targetId ? ordered.findIndex((i) => i.id === targetId) : -1;
  // After an action (or anything else that closes the open item) the item now at the same place opens, or the one
  // before it when it was the last; with nothing left the list shows.
  const last = useRef<{ id: string; index: number } | null>(null);
  const gone = targetId && targetIndex < 0 && last.current?.id === targetId ? last.current : null;
  const fallbackIndex = gone ? Math.min(gone.index, ordered.length - 1) : 0;
  const selected =
    (targetIndex >= 0 ? ordered[targetIndex] : mobile && !gone ? undefined : ordered[fallbackIndex]) ?? null;
  const selectedIndex = selected ? ordered.indexOf(selected) : -1;
  const select = (id: string) => nav(`/desk/${id}${search}`);
  useEffect(() => {
    if (!hasList) return;
    if (gone) nav(selected ? `/desk/${selected.id}${search}` : `/desk${search}`, { replace: true });
    last.current = selected ? { id: selected.id, index: selectedIndex } : null;
  }, [hasList, gone, selected, selectedIndex, nav, search]);

  // A link to one item flashes it once it is rendered.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run when the list or the target changes
  useEffect(() => {
    if (!targetId) return;
    const el = document.getElementById(`desk-item-${targetId}`);
    if (!el) return;
    el.scrollIntoView?.({ block: 'nearest' });
    el.classList.add('animate-flash');
    const t = setTimeout(() => el.classList.remove('animate-flash'), 2000);
    return () => clearTimeout(t);
  }, [targetId, ordered.length]);

  const closedFor = (f: (typeof FILTERS)[number]) =>
    (closed.data?.items ?? []).filter(f.key === 'ceo' || f.key === 'ceoDecisions' ? f.test : () => true);

  const header = (
    <PageHeader
      title="Desk"
      sub={mobile ? DESK_WORDS.subPhone : DESK_WORDS.sub}
      actions={
        <>
          <Button onClick={() => setShowLedger(true)}>{t.reword('Add to ledger')}</Button>
          {canUseIntake(me.data?.activeOrg) && (
            <Button data-testid="intake-button" onClick={() => nav('/intake')}>
              Intake
            </Button>
          )}
          <Button onClick={() => setChatOpen(true)}>
            <MessageSquare aria-hidden="true" className="size-4" />
            Chat
          </Button>
        </>
      }
    />
  );

  if (open.isPending)
    return (
      <div className="mx-auto max-w-6xl">
        {header}
        <DeskSkeleton />
      </div>
    );
  const counts = list?.counts ?? { open: 0, blocking: 0, urgent: 0 };
  const waitingCount = counts.waiting ?? counts.open;
  // A chip counts what its filter shows. "Handled by CEO" and "CEO decisions" also take in the closed items (the CEO
  // closes what it handles, an acknowledged decision is closed).
  const closedCount = (f: (typeof FILTERS)[number]) =>
    f.key === 'ceo' || f.key === 'ceoDecisions' ? closedFor(f).length : 0;
  const snoozedCount = counts.snoozed ?? 0;
  const count = (f: (typeof FILTERS)[number]) =>
    f.key === 'snoozed'
      ? snoozedCount
      : (f.key === 'ceoDecisions' ? decisions.length : items.filter(f.test).length) + closedCount(f);
  const showSections = items.length > 0 && !onlyDecisions && !onlySnoozed;
  const nothingOpen = hasList && items.length === 0 && decisions.length === 0 && !onlySnoozed;
  const extras = (
    <>
      <Dialog
        open={showLedger}
        onOpenChange={setShowLedger}
        title={t.reword('Add a requirement or standing order')}
        description={t.reword(
          'Agents read the ledger before they ask. Add something they should always know.',
        )}
      >
        <LedgerForm onDone={() => setShowLedger(false)} />
      </Dialog>
      <ChatDrawer open={chatOpen} onOpenChange={setChatOpen} />
    </>
  );
  const itemView = selected && (
    <DeskItemView
      item={selected}
      index={selectedIndex}
      total={ordered.length}
      onMove={(step) => {
        const to = ordered[selectedIndex + step];
        if (to) select(to.id);
      }}
    />
  );

  // Phone (p-03): the item on its own page, with the way back to the list above it.
  if (mobile && selected)
    return (
      <div className="mx-auto max-w-3xl">
        <Link
          to={`/desk${search}`}
          data-testid="desk-back"
          className="mb-3 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-text"
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          {DESK_WORDS.all(ordered.length)}
        </Link>
        {/* Always rendered (it is empty without an error), so the item below keeps its place and its typed text. */}
        <ErrorBox error={open.error} onRetry={() => open.refetch()} />
        {itemView}
        {extras}
      </div>
    );

  const renderRow = (item: DeskItemDto) => (
    <li key={item.id}>
      <DeskListRow item={item} selected={item.id === selected?.id} onOpen={() => select(item.id)} />
    </li>
  );

  return (
    <div className="mx-auto max-w-6xl">
      {header}
      <ErrorBox error={open.error} onRetry={() => open.refetch()} />
      {extras}

      {(items.length + decisions.length > 0 ||
        snoozedCount > 0 ||
        onlySnoozed ||
        FILTERS.some((f) => (f.key === 'ceo' || f.key === 'ceoDecisions') && closedFor(f).length > 0)) && (
        <div className="sticky top-[calc(3.5rem+var(--safe-top))] max-md:top-0 z-10 -mx-4 mb-4 flex items-center gap-2 border-b border-line bg-canvas/95 px-4 py-2 backdrop-blur sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
          <div
            className="scroll-fade-x flex flex-1 gap-2 overflow-x-auto"
            role="group"
            aria-label="Filter items"
          >
            {FILTERS.filter(
              (f) =>
                (f.key !== 'ceo' && f.key !== 'ceoDecisions' && f.key !== 'snoozed') ||
                filterKey === f.key ||
                count(f) > 0 ||
                (closed.data?.items ?? []).some(f.test),
            ).map((f) => (
              <FilterChip
                key={f.key}
                pressed={filterKey === f.key}
                count={count(f)}
                onClick={() =>
                  setParams(
                    {
                      ...(f.key === 'all' ? {} : { filter: f.key }),
                      ...(cardId ? { card: cardId } : {}),
                    },
                    { replace: true, preventScrollReset: true },
                  )
                }
              >
                {filterLabel(f, ceoName)}
              </FilterChip>
            ))}
          </div>
          <label className="hidden items-center gap-2 text-sm text-muted sm:flex">
            Sort
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="h-8 rounded-control border border-control bg-surface px-2 text-sm text-fg"
            >
              <option value="priority">Priority</option>
              <option value="oldest">Oldest</option>
              <option value="newest">Newest</option>
            </select>
          </label>
        </div>
      )}

      {cardId && (
        <div data-testid="desk-card-filter" className="mb-4 flex items-center gap-2 text-sm text-muted">
          <span className="rounded-full bg-sunken px-3 py-1 font-medium text-fg">Only {cardRef}</span>
          <Button size="sm" data-testid="desk-card-filter-clear" onClick={clearCard}>
            Show all items
          </Button>
        </div>
      )}
      {nothingOpen && <DeskEmpty decidedAny={(closed.data?.items.length ?? 0) > 0} />}
      {items.length > 0 && shown.length === 0 && !onlyDecisions && !onlySnoozed && (
        <EmptyState
          icon={CheckCheck}
          tone="neutral"
          title="Nothing matches this filter"
          action={<Button onClick={() => setParams({}, { replace: true })}>Show all items</Button>}
        />
      )}
      {onlySnoozed && <SnoozedList list={snoozedView} />}
      {/* The two CEO filters also count what the CEO closed: list those here (everything else is on History). */}
      {(filterKey === 'ceo' || onlyDecisions) && <ClosedByCeo items={closedFor(filter)} />}

      {!nothingOpen && !onlySnoozed && hasList && (
        <div className="grid items-start gap-4 md:grid-cols-[minmax(260px,340px)_minmax(0,1fr)]">
          <section
            data-testid="desk-list"
            aria-label="Desk items"
            className="overflow-hidden rounded-card border border-line bg-surface shadow-sm"
          >
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <h2 className="text-sm font-semibold text-fg" data-testid="desk-counts">
                {DESK_WORDS.waiting(waitingCount)}
              </h2>
              <ButtonLink size="sm" to="/desk/history" className="ml-auto" data-testid="desk-history-link">
                {DESK_WORDS.history}
              </ButtonLink>
            </div>
            <div className="flex flex-col gap-3 p-2">
              {showSections && (shown.length > 0 || filterKey === 'all') && (
                <section aria-labelledby="desk-waiting-heading" data-testid="desk-waiting">
                  <h3
                    id="desk-waiting-heading"
                    className="mb-1 flex items-center gap-2 px-1 text-xs font-semibold text-muted"
                  >
                    Waiting on you
                    <span
                      className="tnum rounded-full bg-sunken px-2 text-xs font-medium"
                      data-testid="desk-waiting-count"
                    >
                      {sections.waiting.length}
                    </span>
                  </h3>
                  {sections.waiting.length === 0 ? (
                    <p className="px-1 text-sm text-muted" data-testid="desk-waiting-empty">
                      {filterKey === 'all'
                        ? 'Nothing is waiting on you'
                        : 'No waiting items match this filter'}
                    </p>
                  ) : (
                    <ol className="flex flex-col gap-1" aria-label="Waiting on you items">
                      {sections.waiting.map(renderRow)}
                    </ol>
                  )}
                </section>
              )}
              {showSections && sections.fyi.length > 0 && (
                <section aria-labelledby="desk-fyi-heading" data-testid="desk-fyi">
                  <div className="mb-1 flex items-center gap-2 px-1">
                    <h3
                      id="desk-fyi-heading"
                      className="flex items-center gap-2 text-xs font-semibold text-muted"
                    >
                      For your information
                      <span
                        className="tnum rounded-full bg-sunken px-2 text-xs font-medium"
                        data-testid="desk-fyi-count"
                      >
                        {sections.fyi.length}
                      </span>
                    </h3>
                    <MarkAllReadButton items={sections.fyi} />
                  </div>
                  <ol className="flex flex-col gap-1" aria-label="For your information items">
                    {sections.fyi.map(renderRow)}
                  </ol>
                </section>
              )}
              {showDecisions && <CeoDecisionsSection items={decisions} mobile onOpen={select} />}
            </div>
          </section>
          {!mobile && <div data-testid="desk-item-pane">{itemView}</div>}
        </div>
      )}
    </div>
  );
}

/** The one open item, with Previous and Next through the list (w-04 to w-07, p-03). */
function DeskItemView({
  item,
  index,
  total,
  onMove,
}: {
  item: DeskItemDto;
  index: number;
  total: number;
  onMove: (step: -1 | 1) => void;
}) {
  return (
    <div data-testid="desk-item-view">
      <div className="mb-2 flex items-center gap-2">
        <span className="tnum text-xs text-subtle" data-testid="desk-position">
          {index + 1} / {total}
        </span>
        <div className="ml-auto flex gap-1">
          <Button
            size="sm"
            aria-label={DESK_WORDS.previous}
            title={DESK_WORDS.previous}
            disabled={index <= 0}
            data-testid="desk-previous"
            onClick={() => onMove(-1)}
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
          </Button>
          <Button
            size="sm"
            aria-label={DESK_WORDS.next}
            title={DESK_WORDS.next}
            disabled={index >= total - 1}
            data-testid="desk-next"
            onClick={() => onMove(1)}
          >
            <ChevronRight aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>
      {/* Keyed by id only: another item starts with its own state, a refetch of the same item keeps what is typed.
          The key is on the inner item, not on this view, so Previous/Next stay mounted and keep focus. */}
      {isCeoDecision(item) ? (
        <CeoDecisionItem key={item.id} item={item} />
      ) : (
        <DeskItem key={item.id} item={item} />
      )}
    </div>
  );
}

/** The closed items under the "Handled by CEO" and "CEO decisions" filters, with the CEO's review of each. */
function ClosedByCeo({ items }: { items: DeskItemDto[] }) {
  if (items.length === 0) return null;
  return (
    <details className="mb-6" data-testid="desk-closed">
      <summary className="cursor-pointer text-sm font-medium text-muted hover:text-fg">
        Answered and closed ({items.length})
      </summary>
      <ul className="mt-3 flex flex-col gap-2">
        {items.map((i) => (
          <li key={i.id} data-testid={`desk-closed-${i.id}`}>
            {isCeoDecision(i) ? (
              <CeoDecisionItem item={i} />
            ) : (
              <Panel padding="compact">
                <p className="text-base font-medium text-fg">{i.title}</p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-subtle">
                  <span data-testid="desk-closed-status">
                    {i.status === 'dismissed' ? 'Dismissed' : i.status}
                  </span>
                  <AgentAnsweredBy item={i} />
                  <span>· {formatDateTime(i.answeredAt)}</span>
                </p>
                {i.answer && <p className="mt-1 text-sm whitespace-pre-wrap text-muted">{i.answer}</p>}
                <CeoAnswered item={i} />
                {i.restorable && <RestoreButton item={i} />}
              </Panel>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Board w-08: nothing is open. The sentence says where new decisions reach the user. */
function DeskEmpty({ decidedAny }: { decidedAny: boolean }) {
  const projects = useProjects();
  const [push, setPush] = useState(false);
  useEffect(() => {
    let live = true;
    void currentEndpoint().then((e) => {
      if (live) setPush(!!e);
    });
    return () => {
      live = false;
    };
  }, []);
  const description =
    projects.data && projects.data.length === 0
      ? DESK_WORDS.emptyNoProject
      : push
        ? DESK_WORDS.emptyPhone
        : DESK_WORDS.emptyDesk;
  return (
    <EmptyState
      data-testid="desk-empty"
      icon={CheckCheck}
      tone="success"
      title={DESK_WORDS.emptyTitle}
      description={description}
      action={
        decidedAny ? (
          <ButtonLink to="/desk/history" data-testid="desk-see-decided">
            {DESK_WORDS.seeWhatYouDecided}
          </ButtonLink>
        ) : undefined
      }
    />
  );
}

/** The items you snoozed, soonest back first, each with the time it comes back and Unsnooze. */
function SnoozedList({ list }: { list: ReturnType<typeof useDesk> }) {
  if (list.isPending) return <p className="text-sm text-muted">Loading snoozed items...</p>;
  // A failed refresh keeps the last good list under the error; with none (or a 401) only the error shows.
  const items = lastGood(list)?.items;
  if (!items) return <ErrorBox error={list.error} onRetry={() => list.refetch()} />;
  const error = <ErrorBox error={list.error} onRetry={() => list.refetch()} />;
  if (items.length === 0)
    return (
      <>
        {error}
        <EmptyState
          data-testid="desk-snoozed-empty"
          icon={CheckCheck}
          tone="neutral"
          title="Nothing is snoozed"
          description="Items you snooze leave your desk until the time you chose, and wait here."
        />
      </>
    );
  return (
    <>
      {error}
      <ul data-testid="desk-snoozed" aria-label="Snoozed items" className="flex flex-col gap-2">
        {items.map((i) => {
          const Icon = KIND_ICON[i.kind] ?? CircleHelp;
          return (
            <li key={i.id} data-testid={`desk-snoozed-${i.id}`}>
              <Panel padding="compact">
                <div className="flex items-center gap-3">
                  <Icon aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-base font-medium text-fg">{i.title}</p>
                    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-subtle">
                      {i.card?.ref && <span>{i.card.ref}</span>}
                      {i.followUp?.snoozedUntil && (
                        <span data-testid="snoozed-until">
                          Back {formatDateTime(i.followUp.snoozedUntil)}
                        </span>
                      )}
                    </p>
                  </div>
                  <UnsnoozeButton item={i} />
                </div>
              </Panel>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** Who asks: the agent, the colleague, or Guildwise itself. */
export function askerName(item: Pick<DeskItemDto, 'askedBy'>): string {
  return item.askedBy.agentName ?? item.askedBy.userName ?? DESK_WORDS.systemAsker;
}

/** The project key shown next to the asker: the item's project, or the one in its card's reference. */
function projectKeyOf(item: Pick<DeskItemDto, 'project' | 'card'>): string | null {
  if (item.project?.key) return item.project.key;
  const ref = item.card?.ref;
  return ref && ref.lastIndexOf('-') > 0 ? ref.slice(0, ref.lastIndexOf('-')) : null;
}

function AskerFace({ item, size }: { item: DeskItemDto; size: number }) {
  if (item.askedBy.agentName)
    return <AgentAvatar agentId={item.askedBy.agentId} name={item.askedBy.agentName} size={size} />;
  if (item.askedBy.userName) return <UserAvatar user={{ displayName: item.askedBy.userName }} size={size} />;
  return (
    <span
      aria-hidden="true"
      className="grid shrink-0 place-items-center rounded-full bg-sunken text-muted"
      style={{ width: size, height: size }}
    >
      <Bot className="size-4" />
    </span>
  );
}

/**
 * One row of the Desk list (w-04 to w-07, p-02): who asks, the question on one line, "{asker} · {PROJECT} · {age}" and
 * the level icon. The row carries `id="desk-item-<id>"` only while it is not the open item (the item itself has it then).
 */
export function DeskListRow({
  item,
  now,
  selected = false,
  onOpen,
}: {
  item: DeskItemDto;
  now?: number;
  selected?: boolean;
  onOpen: () => void;
}) {
  const level = deskLevelView(item);
  return (
    <button
      type="button"
      {...(selected ? {} : { id: `desk-item-${item.id}` })}
      data-testid={`desk-card-${item.id}`}
      data-kind={item.kind}
      data-blocking={item.blocking}
      aria-label={item.title}
      aria-description={level.label}
      aria-current={selected ? 'true' : undefined}
      onClick={onOpen}
      className={cx(
        'flex min-h-14 w-full items-center gap-3 rounded-control border-l-[3px] p-2 text-left hover:bg-sunken active:bg-sunken',
        selected && 'bg-brand-soft hover:bg-brand-soft',
        item.urgent
          ? 'border-l-danger-fill'
          : isWaiting(item)
            ? 'border-l-warning-fill'
            : 'border-l-transparent',
      )}
    >
      <AskerFace item={item} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-fg" data-testid="desk-row-title">
          {item.title}
        </span>
        <span className="mt-0.5 block truncate text-xs text-subtle" data-testid="desk-row-meta">
          {[askerName(item), projectKeyOf(item), item.card?.ref, ageLabel(item.createdAt, now)]
            .filter(Boolean)
            .join(' · ')}
        </span>
        <AttentionLine item={item} />
      </span>
      {item.urgent && <Badge tone="red">Urgent</Badge>}
      {isWaiting(item) && <Badge tone="amber">Blocking</Badge>}
      <DeskLevelIcon item={item} />
    </button>
  );
}

/**
 * Which one recommendation an open item shows: Ada's own box, the server's recommended line, the line that says there
 * is none, or that line with the standing fact of the step ('fact': a default that is not advice). Never two.
 */
export function recommendationShown(item: DeskItemDto): 'ada' | 'line' | 'fact' | 'none' {
  if (item.ceo?.recommendation) return 'ada';
  const d = item.decision;
  if (d?.recommended && d.choices.some((c) => c.id === d.recommended?.choiceId))
    return d.recommended.fact ? 'fact' : 'line';
  return 'none';
}

/**
 * Ada's recommendation as stored on the item, or one muted line when nobody recommends (never an empty box). Nothing
 * when the recommended line shows the server's recommendation instead.
 */
export function AdaRecommends({ item, box = true }: { item: DeskItemDto; box?: boolean }) {
  const ceoName = useCeoName();
  const shown = recommendationShown(item);
  if (shown === 'ada') return box ? <CeoRecommendation item={item} /> : null;
  if (item.status !== 'open' || shown === 'line') return null;
  if (item.subkind === DESK_SUBKIND.workstationHold) return <HoldNoRecommendation item={item} />;
  return (
    <p className="mt-3 text-sm text-subtle" data-testid="desk-no-recommendation">
      {withCeoName(DESK_WORDS.noRecommendation, ceoName)}
      {shown === 'fact' && ` ${item.decision?.recommended?.reason ?? ''}`}
    </p>
  );
}

/** A step that waits for an approval on a computer, with no recommendation: what it does, and that nothing runs yet. */
function HoldNoRecommendation({ item }: { item: DeskItemDto }) {
  const h = item.hold;
  const computer =
    h?.workstationName ?? (typeof item.data?.workstationName === 'string' ? item.data.workstationName : null);
  const what = (h?.summary ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/, '')
    .slice(0, 300);
  return (
    <p className="mt-3 text-sm text-subtle" data-testid="desk-no-recommendation">
      {DESK_WORDS.holdNoRecommendation}{' '}
      {what && `${DESK_WORDS.holdWhatItDoes(what, h?.card?.ref ?? null, computer)} `}
      {DESK_WORDS.holdNothingRuns(computer)}
    </p>
  );
}

/** Questions (and escalations) are answered with the option list and note; the CEO's recommendation goes in there. */
function usesAnswerForm(item: DeskItemDto): boolean {
  return (
    item.status === 'open' &&
    item.canAnswer &&
    item.subkind !== 'manual_qa' &&
    !isPhaseDeskSubkind(item.subkind) &&
    !isJourneyDeskSubkind(item.subkind) &&
    item.subkind !== 'unmapped_ticket' &&
    item.subkind !== WORKING_BRANCH_SUBKIND &&
    (item.kind === 'question' || (item.kind === 'escalation' && item.subkind !== 'vault_conflict'))
  );
}

/**
 * One desk item: who asks, what they were doing, the question, options and the answer form.
 */
export function DeskItem({ item, now, bare = false }: { item: DeskItemDto; now?: number; bare?: boolean }) {
  const t = useOrgTerms();
  const Icon = KIND_ICON[item.kind] ?? CircleHelp;
  return (
    <article
      {...(bare ? {} : { id: `desk-item-${item.id}` })}
      data-testid={`desk-item-${item.id}`}
      data-kind={item.kind}
      data-blocking={item.blocking}
      data-pinned={item.pinned}
      aria-label={item.title}
      className={cx(
        'rounded-card border border-line border-l-[3px] bg-surface p-4 shadow-sm sm:p-5',
        bare &&
          'max-md:-mx-4 max-md:-my-3 max-md:rounded-none max-md:border-0 max-md:border-l-[3px] max-md:shadow-none',
        item.urgent ? 'border-l-danger-fill' : isWaiting(item) ? 'border-l-warning-fill' : 'border-l-line',
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {item.urgent && (
          <Badge tone="red" title="Pinned: needs you first">
            <span data-testid="urgent-badge">Urgent</span>
          </Badge>
        )}
        <Badge tone="violet" icon={<Icon aria-hidden="true" />}>
          <span data-testid="desk-kind">{deskKindLabel(item, t.reword)}</span>
        </Badge>
        {isWaiting(item) && <Badge tone="amber">Blocking</Badge>}
        {(item.repeatCount ?? 1) > 1 && (
          <Badge tone="neutral" title="The same thing was raised again while this item was open">
            <span data-testid="repeat-count">x{item.repeatCount}</span>
          </Badge>
        )}
        <ReminderBadges item={item} />
        <span className="text-xs text-subtle" data-testid="affected-count">
          Affects {item.affectedCount} {item.affectedCount === 1 ? 'card' : 'cards'}
        </span>
        <span className="tnum ml-auto text-xs text-subtle" title={formatDateTime(item.createdAt)}>
          asked {ageLabel(item.createdAt, now)} ago
        </span>
        <SnoozeSelect item={item} />
        {item.markReadable && <ReadDismissButton item={item} />}
      </div>
      <AttentionLine item={item} />

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        {item.askedBy.agentName && (
          <span className="inline-flex items-center gap-1.5 font-medium text-fg" data-testid="asked-by">
            <AgentAvatar agentId={item.askedBy.agentId} name={item.askedBy.agentName} size={20} />
            {item.askedBy.agentName}
            {item.askedBy.role && <span className="font-normal text-subtle">({item.askedBy.role})</span>}
          </span>
        )}
        {item.card && (
          <Link
            to={`/cards/${item.card.ref}`}
            className="min-w-0 truncate text-brand-text hover:underline"
            data-testid="item-card"
          >
            <span className="font-mono text-xs">{item.card.ref}</span> {item.card.title}
          </Link>
        )}
      </div>
      {item.card && item.projectId && <CardCopyTile projectId={item.projectId} cardId={item.card.id} />}
      {item.doing && (
        <p className="mt-1 text-xs text-subtle" data-testid="item-doing">
          Was doing: {item.doing}
        </p>
      )}
      <h2 className="mt-3 text-lg font-semibold whitespace-pre-wrap text-fg">{item.title}</h2>
      {item.body && item.kind !== 'rating' && !localStepBlock(item) && (
        <p className="mt-1.5 text-base whitespace-pre-wrap text-muted">
          {/* a CI block shows its repositories below: only the first paragraph of the text here */}
          {item.subkind === CI_BLOCKED_SUBKIND &&
          Array.isArray((item.data as Record<string, unknown> | undefined)?.repos)
            ? item.body.split('\n\n')[0]
            : item.body}
        </p>
      )}
      {item.subkind === CI_BLOCKED_SUBKIND && item.data && (
        <CiBlockedBlock data={item.data as Record<string, unknown>} />
      )}
      {item.subkind === CI_BLOCKED_SUBKIND && item.data && item.status === 'open' && item.canAnswer && (
        <CiBlockedActions data={item.data as Record<string, unknown>} />
      )}
      {item.subkind === 'video_manual_post' && <VideoManualPostBlock data={item.data} />}
      {item.subkind === 'ceo_report' && <CeoReportBlock item={item} />}
      {item.subkind === NEEDS_SPLIT_DESK_SUBKIND && <NeedsSplitSummary data={item.data} />}
      {item.subkind === DEPENDENCY_CANCELLED_SUBKIND && <DependencyCancelledSummary data={item.data} />}
      <CeoAnswered item={item} />
      <AdaRecommends item={item} box={!usesAnswerForm(item)} />
      {item.floor && (
        <details className="mt-3" data-testid="floor-facts">
          <summary className="cursor-pointer text-sm font-medium text-muted hover:text-fg">
            The facts behind this report
          </summary>
          <FloorReport digest={item.floor} />
        </details>
      )}
      <BaNote item={item} />
      {item.hint && (
        <Callout tone="warning" className="mt-3" role="note" data-testid="desk-hint">
          {item.hint}
        </Callout>
      )}
      {item.subkind === 'playbook_input_needed' && item.data?.threadId && (
        <p className="mt-2 text-sm text-muted">
          <Link
            to={`/discovery/${item.data.threadId}`}
            className="text-brand-text underline"
            data-testid="open-playbook-session"
          >
            Open the session and answer
          </Link>
        </p>
      )}
      {item.subkind === RELEASE_SIGNATURE_SUBKIND && item.data?.projectKey && (
        <p className="mt-2 text-sm text-muted">
          <Link
            to={
              item.data.env
                ? `/p/${item.data.projectKey}/environments?${new URLSearchParams({ release: item.data.env, ...(item.data.commit ? { commit: item.data.commit } : {}) })}`
                : `/p/${item.data.projectKey}/environments#places`
            }
            className="text-brand-text underline"
            data-testid="open-release-sheet"
          >
            Open the release sheet
          </Link>
        </p>
      )}
      {item.subkind === 'definition' && (
        <p className="mt-2 text-sm text-muted">
          <Link to="/org?tab=workflows" className="text-brand-text underline" data-testid="open-org">
            Open the Organization page
          </Link>{' '}
          to see the stage table, graph and validation. Nothing is available until you approve.
        </p>
      )}
      {(item.subkind === DESK_SUBKIND.claudeAuthExpired ||
        item.subkind === DESK_SUBKIND.mcpNeedsSignIn ||
        item.subkind === 'claude_account_login' ||
        item.subkind === 'provider_account_login') && <SignInFromWeb item={item} />}
      {item.kind === 'approval' &&
        item.subkind === 'devops' &&
        typeof item.data?.devopsSwitch === 'string' && (
          <DevopsSwitchBlock
            data={item.data as Record<string, unknown>}
            repeatCount={item.repeatCount ?? 1}
          />
        )}
      {item.subkind === DESK_SUBKIND.devopsParked && item.data && (
        <DevopsParkedBlock data={item.data as Record<string, unknown>} />
      )}
      {item.subkind === DESK_SUBKIND.repoEmpty && item.data && (
        <EmptyRepoBlock data={item.data as Record<string, unknown>} />
      )}
      {item.subkind === DESK_SUBKIND.workstationLocalStep && typeof item.data?.command === 'string' && (
        <div className="mt-3" data-testid="desk-local-step">
          <LocalCommand
            command={item.data.command}
            kind={typeof item.data.stepKind === 'string' ? item.data.stepKind : 'held'}
            sentence={localStepText(
              typeof item.data.stepKind === 'string' ? item.data.stepKind : 'held',
              typeof item.data.platform === 'string' ? item.data.platform : null,
            )}
            testId="desk-local-command"
          />
        </div>
      )}
      {typeof item.data?.devopsRequestId === 'string' && (
        <div className="mt-3" data-testid="desk-devops-actions">
          <DevOpsRequestActions requestId={item.data.devopsRequestId} source="desk" />
        </div>
      )}
      {item.kind === 'rating' && item.interest && (
        <p className="mt-1 text-sm text-muted">
          From the interest{' '}
          <Link
            to={`/interests/${item.interest.id}?tab=digest`}
            className="text-brand-text underline"
            data-testid="desk-interest-link"
          >
            {item.interest.name}
          </Link>
          .
        </p>
      )}
      {item.kind === 'rating' && item.digestItems && (
        <DigestRating items={item.digestItems} canRate={item.status === 'open' && item.canAnswer} />
      )}

      {item.dedupEntries.length > 0 && (
        <Callout
          tone="warning"
          className="mt-3"
          data-testid="dedup-entries"
          title={t.reword('The ledger already has similar entries:')}
        >
          <ul className="mt-1 list-disc pl-4">
            {item.dedupEntries.map((e) => (
              <li key={e.id}>
                <span className="font-medium">{e.title}</span> ({e.scope.replace('_', ' ')}):{' '}
                {e.body.replace(/\s+/g, ' ').slice(0, 200)}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      <EscalationTrail item={item} />
      {item.status === 'open' && <RecommendedLine item={item} />}

      {item.status === 'open' && item.setupJobId && (
        <div className="mt-3">
          <ButtonLink
            to={`/new/${item.setupJobId}`}
            variant="secondary"
            size="sm"
            className="w-full sm:w-auto"
            data-testid="desk-back-to-setup"
          >
            {BOOTSTRAP_WORDS.backToSetup}
          </ButtonLink>
        </div>
      )}

      {item.status !== 'open' ? (
        <p className="mt-3 text-sm text-subtle">
          {item.status}
          {item.answer ? `: ${item.answer}` : ''}
        </p>
      ) : item.subkind === DESK_SUBKIND.workstationHold ? (
        <WorkstationHoldDeskItem item={item} />
      ) : !item.canAnswer ? (
        <p className="mt-3 text-sm text-subtle" data-testid="read-only">
          Read only:{' '}
          {item.subkind === 'manual_qa'
            ? 'only the person asked to test this card, or a project owner or manager, can answer this.'
            : item.subkind === 'approval_step'
              ? 'only the person asked to approve this card, the project owner or an organization Owner or Admin can answer this.'
              : item.card
                ? 'only the card owner can answer this.'
                : 'only the project owner can answer.'}
        </p>
      ) : item.subkind === 'ceo_permission' ? (
        <PermissionDeskItem item={item} />
      ) : isJourneyDeskSubkind(item.subkind) ? (
        <JourneyDeskItem item={item} />
      ) : item.subkind === 'form_offline_link' || item.subkind === 'form_offline_hold_expired' ? (
        <>
          <FormOfflineLinkBlock item={item} />
          <ResolveButtons item={item} />
        </>
      ) : item.subkind === 'manual_qa' ? (
        <QaDeskItem item={item} />
      ) : item.subkind === 'approval_step' ? (
        <ApprovalDeskItem item={item} />
      ) : isPhaseDeskSubkind(item.subkind) ? (
        <PhaseDeskItem item={item} />
      ) : item.subkind === 'unmapped_ticket' ? (
        <MappingForm item={item} />
      ) : item.kind === 'approval' && item.subkind === SIZE_EXCEPTION_SUBKIND ? (
        <SizeExceptionDeskItem item={item} />
      ) : item.kind === 'approval' && item.subkind === 'outbound' ? (
        <OutboundApproval item={item} />
      ) : isShipReleaseItem(item) ? (
        <ShipReleaseItem item={item} />
      ) : item.kind === 'tool' ? (
        <ToolDeskItem item={item} />
      ) : item.subkind === WORKING_BRANCH_SUBKIND ? (
        <WorkingBranchQuestion item={item} />
      ) : item.kind === 'question' || (item.kind === 'escalation' && item.subkind !== 'vault_conflict') ? (
        <AnswerForm item={item} />
      ) : (
        <ResolveButtons item={item} />
      )}
      {item.kind !== 'question' && item.kind !== 'rating' && (
        <div className="mt-3">
          <AskDevOpsButton
            variant="quiet"
            label={t.askDevOpsAbout}
            request={{
              origin: 'desk',
              deskItemId: item.id,
              deskLabel: item.title,
              errorText: item.body.slice(0, 1500),
              ...(item.projectId ? { projectId: item.projectId } : {}),
            }}
          />
        </div>
      )}
      <DeskLevelLine item={item} />
    </article>
  );
}

/** Dismiss asks first: it closes the item without an answer and tells the asker. */
/**
 * "Sign in from the web" on the two workstation sign-in notices. The server may carry `data.workstationId` and
 * `data.key` (`mcp_signin:<workstation>:<server>`) on the item. AI sign-ins go to Settings > AI accounts, MCP servers to
 * the computer's Integrations page; without a computer the page picks it.
 */
function SignInFromWeb({ item }: { item: DeskItemDto }) {
  const data = (item as { data?: { workstationId?: string; key?: string } }).data;
  const mcp = item.subkind === DESK_SUBKIND.mcpNeedsSignIn;
  const server = mcp ? data?.key?.split(':').slice(2).join(':') : undefined;
  // A project's Claude account: the key is the last part of `claude_account:<workstation>:<key>`.
  const account =
    item.subkind === 'claude_account_login' ? data?.key?.split(':').slice(2).join(':') : undefined;
  // Codex, the Gemini CLI or a provider key (S-A): `provider_account:<workstation>:<scope>:<account>`
  const provider =
    item.subkind === 'provider_account_login' ? (data?.key?.split(':').slice(2) ?? []) : undefined;
  const focus = mcp
    ? server
      ? focusOf('mcp', server)
      : 'mcp'
    : provider?.[0]
      ? focusOf(provider[0], provider[1] && provider[1] !== 'main' ? provider[1] : '')
      : account
        ? focusOf('claude-code', account)
        : 'claude-code';
  return (
    <p className="mt-2 text-sm">
      <Link
        to={serviceLink(data?.workstationId, focus, { connect: !mcp || !!server })}
        className="text-brand-text underline"
        data-testid="desk-sign-in-web"
      >
        Sign in from the web
      </Link>
    </p>
  );
}

/**
 * gate-fixes-5 (R7): what Dismiss says. On a step waiting on a workstation it only closes the notice: the step (and a held
 * request) keeps waiting there, nobody is told anything, and a held one is refused only by the local deny command.
 */
export function dismissText(item: DeskItemDto): {
  title: string;
  description: string;
  denyCommand: string | null;
} {
  if (item.subkind !== DESK_SUBKIND.workstationLocalStep)
    return {
      title: 'Dismiss without answering?',
      description: 'The item closes and the asker is told you declined. You cannot undo this.',
      denyCommand: null,
    };
  const ws =
    typeof item.data?.workstationName === 'string' && item.data.workstationName
      ? item.data.workstationName
      : 'the computer';
  const deny = typeof item.data?.denyCommand === 'string' ? item.data.denyCommand : null;
  return deny
    ? {
        title: 'Close this notice?',
        description: `This only closes the notice. The request keeps waiting on ${ws}; nobody is told you declined. Dismiss never refuses or approves it. To refuse it, run this on that computer:`,
        denyCommand: deny,
      }
    : {
        title: 'Close this notice?',
        description: `This only closes the notice. The step still waits on ${ws}, and the notice can come back while it does. Dismiss never refuses or approves it.`,
        denyCommand: null,
      };
}

/**
 * An open item the server put in Waiting on you (the Blocking badge, the "Holds" line). The server sets `attention` on every
 * item; only a DTO without it falls back to the stored `blocking`.
 */
const isWaiting = (item: DeskItemDto) =>
  item.status === 'open' && (item.attention ? item.attention === 'waiting' : item.blocking);

/** Under the item header: what a waiting item holds, or why a released item no longer needs you. */
function AttentionLine({ item }: { item: DeskItemDto }) {
  const holds = isWaiting(item) ? holdsText(item) : null;
  if (holds)
    return (
      <span className="mt-1 block text-sm font-medium text-warning-soft-fg" data-testid="desk-holds">
        {holds}
      </span>
    );
  if (item.attention === 'fyi' && item.releasedNote)
    return (
      <span className="mt-1 block text-sm text-muted" data-testid="desk-released-note">
        {item.releasedNote}
      </span>
    );
  return null;
}

/** One-click Dismiss of an FYI item that closing does nothing else to (the server says so): Undo restores it. */
function ReadDismissButton({ item }: { item: DeskItemDto }) {
  const markRead = useMarkDeskItemsRead();
  const restore = useRestoreDeskItems();
  const toast = useToast();
  return (
    <Button
      variant="ghost"
      className="max-sm:border max-sm:border-control"
      data-testid="desk-dismiss-read"
      aria-label={`Dismiss ${item.title}`}
      disabled={markRead.isPending}
      onClick={() =>
        markRead.mutate([item.id], {
          onSuccess: (res) =>
            res.dismissed.length > 0
              ? toast.success('Dismissed', { label: 'Undo', onClick: () => restore.mutate(res.dismissed) })
              : toast.info('This item needs you now, so it stays on your desk'),
          onError: (err) => toast.error(err instanceof Error ? err.message : 'Could not dismiss this item'),
        })
      }
    >
      Dismiss
    </Button>
  );
}

/** Mark all as read: one request with every FYI item shown that may be dismissed; Undo restores the batch. */
function MarkAllReadButton({ items }: { items: DeskItemDto[] }) {
  const markRead = useMarkDeskItemsRead();
  const restore = useRestoreDeskItems();
  const toast = useToast();
  const ids = items.filter((i) => i.markReadable).map((i) => i.id);
  return (
    <Button
      variant="ghost"
      className="ml-auto max-sm:border max-sm:border-control"
      data-testid="desk-mark-all-read"
      disabled={ids.length === 0 || markRead.isPending}
      onClick={() =>
        markRead.mutate(ids, {
          onSuccess: (res) => {
            const n = res.dismissed.length;
            if (n === 0) return toast.info('Nothing to mark as read');
            toast.success(markedReadText(n, res.skipped.length), {
              label: 'Undo',
              onClick: () => restore.mutate(res.dismissed),
            });
          },
          onError: (err) =>
            toast.error(err instanceof Error ? err.message : 'Could not mark the items as read'),
        })
      }
    >
      Mark all as read
    </Button>
  );
}

/** Restore a dismissed-as-read item from History: it goes back to the section its classification gives it. */
export function RestoreButton({ item }: { item: Pick<DeskItemDto, 'id' | 'title'> }) {
  const restore = useRestoreDeskItems();
  const toast = useToast();
  return (
    <Button
      variant="ghost"
      className="mt-2"
      data-testid={`desk-restore-${item.id}`}
      aria-label={`Restore ${item.title}`}
      disabled={restore.isPending}
      onClick={() =>
        restore.mutate([item.id], {
          onSuccess: (res) =>
            res.restored.length > 0
              ? toast.success('Restored')
              : res.skipped.some((x) => x.reason === 'superseded')
                ? toast.info('A newer item about the same thing is already on your desk')
                : toast.info('This item cannot be restored'),
          onError: (err) => toast.error(err instanceof Error ? err.message : 'Could not restore this item'),
        })
      }
    >
      Restore
    </Button>
  );
}

function DismissButton({ item }: { item: DeskItemDto }) {
  const dismiss = useDismissDeskItem();
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  const text = dismissText(item);
  // An FYI item that closing does nothing else to has the one-click Dismiss in its header instead.
  if (item.markReadable) return null;
  // A waiting item is never just dismissed: a question can be declined (the asker is told); anything else has its own actions.
  const waiting = isWaiting(item);
  if (waiting && item.kind !== 'question' && item.kind !== 'escalation') return null;
  const label = waiting ? 'Decline' : 'Dismiss';
  return (
    <>
      {/* A phone has no hover to hint at a bare text button: Dismiss gets an outline there. */}
      <Button variant="ghost" className="max-sm:border max-sm:border-control" onClick={() => setAsk(true)}>
        {label}
      </Button>
      <ConfirmDialog
        open={ask}
        onOpenChange={setAsk}
        title={text.title}
        description={text.description}
        confirmLabel={label}
        cancelLabel="Keep"
        pending={dismiss.isPending}
        onConfirm={() =>
          dismiss.mutate(item.id, {
            onSuccess: () => {
              setAsk(false);
              toast.success('Dismissed');
            },
            onError: (err) => {
              setAsk(false);
              toast.error(err instanceof Error ? err.message : 'Could not dismiss this item');
            },
          })
        }
      >
        {text.denyCommand ? (
          <LocalCommand
            command={text.denyCommand}
            kind="held"
            sentence="Paste this on that computer to refuse the request; the server is then told it will not run."
            testId="desk-dismiss-deny"
          />
        ) : null}
      </ConfirmDialog>
    </>
  );
}

function AnswerForm({ item }: { item: DeskItemDto }) {
  const t = useOrgTerms();
  const answer = useAnswerDeskItem();
  const toast = useToast();
  const rec = item.ceo?.recommendation ?? null;
  const recOption = rec?.option && item.options.some((o) => o.id === rec.option) ? rec.option : null;
  // an item that stored no options still has the server's answer choices: no answer needs free text
  const choices = answerChoicesOf(item);
  const recommendedId = recommendedChoiceIdOf(item);
  const [optionId, setOptionId] = useState<string | null>(
    recOption ??
      (item.options.length === 0 && choices.some((c) => c.id === recommendedId)
        ? recommendedId
        : defaultOption(item)),
  );
  const [remember, setRemember] = useState(false);
  const [typed, setTyped] = useState('');
  const [choice, setChoice] = useState<LedgerChoiceKey>('decision');
  const [err, setErr] = useState('');
  const picked = choices.find((c) => c.id === optionId) ?? null;
  const text = typed.trim() || picked?.answer || answerText(typed, optionId, item.options);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!text) return setErr('Choose an option or write an answer');
    setErr('');
    answer.mutate(
      {
        id: item.id,
        body: {
          answer: text,
          ...(picked?.optionId ? { optionId: picked.optionId } : {}),
          ledger: choiceFor(choice),
          ...(remember ? { remember: true } : {}),
        },
      },
      { onSuccess: () => toast.success('Answer sent. The agent carries on.') },
    );
  };
  // "Accept recommendation": answer with exactly what the CEO recommends.
  const acceptText = recOption ? answerText('', recOption, item.options) : (rec?.text ?? '');
  const accept = () =>
    answer.mutate(
      {
        id: item.id,
        body: {
          answer: acceptText,
          ...(recOption ? { optionId: recOption } : {}),
          ledger: choiceFor('decision'),
        },
      },
      { onSuccess: () => toast.success('Answer sent. The agent carries on.') },
    );

  return (
    <form onSubmit={submit} aria-label="Answer" className="mt-4 flex flex-col gap-4" noValidate>
      <CeoRecommendation
        item={item}
        onAccept={acceptText ? accept : undefined}
        accepting={answer.isPending}
      />
      {choices.length > 0 && (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">Options</legend>
          {choices.map((o) => (
            <label
              key={o.id}
              className={cx(
                'flex cursor-pointer items-start gap-3 rounded-card border p-3 text-base transition-colors',
                optionId === o.id ? 'border-brand bg-brand-soft' : 'border-control hover:bg-sunken',
              )}
            >
              <input
                type="radio"
                name={`option-${item.id}`}
                value={o.id}
                checked={optionId === o.id}
                onChange={() => setOptionId(o.id)}
                className="mt-0.5 size-4"
              />
              <span className="flex-1 text-fg">
                {o.label}
                {o.description && <span className="block text-sm text-muted">{o.description}</span>}
              </span>
              {recommendedId === o.id && (
                <Badge tone="green" title="The recommended choice" data-recommended="true">
                  Recommended
                </Badge>
              )}
            </label>
          ))}
        </fieldset>
      )}
      <TextArea
        label={choices.length ? 'Note (optional, replaces the option text)' : 'Answer'}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        error={err}
      />
      <RememberCheckbox checked={remember} onChange={setRemember} />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="sm:w-72">
          <Select
            label={t.reword('Add to ledger as')}
            value={choice}
            onChange={(e) => setChoice(e.target.value as LedgerChoiceKey)}
          >
            {LEDGER_CHOICES.map((c) => (
              <option key={c.key} value={c.key}>
                {t.reword(c.label)}
              </option>
            ))}
          </Select>
        </div>
        <div className="sticky-actions flex flex-col-reverse gap-2 sm:flex-row [&>button]:max-sm:w-full">
          <DismissButton item={item} />
          <Button type="submit" variant="primary" loading={answer.isPending}>
            Answer
          </Button>
        </div>
      </div>
      <ErrorBox error={answer.error} />
    </form>
  );
}

/** The pause notice of a project over its monthly budget: raise the budget, or override it for this month. */
function BudgetActions({ item }: { item: DeskItemDto }) {
  const nav = useNavigate();
  const override = useOverrideBudget('projects', item.budgetProject?.projectId ?? '');
  const toast = useToast();
  return (
    <>
      <Button
        variant="primary"
        data-testid="desk-budget-raise"
        onClick={() =>
          nav(
            item.budgetProject?.interestId
              ? `/interests/${item.budgetProject.interestId}?tab=settings#budget`
              : `/projects/${item.budgetProject?.projectId}/settings#budget`,
          )
        }
      >
        Raise budget
      </Button>
      <Button
        loading={override.isPending}
        data-testid="desk-budget-override"
        onClick={() =>
          override.mutate(undefined, { onSuccess: () => toast.success('Overridden for this month') })
        }
      >
        Override for this month
      </Button>
      <ErrorBox error={override.error} />
    </>
  );
}

/**
 * Q69: an agent started a playbook from your chat and it would run on a workstation that is not yours. Pick one of yours to start
 * it there, or decline and nothing starts. The offered workstations are the item's options.
 */
function PlaybookWorkstationActions({ item }: { item: DeskItemDto }) {
  const resolve = useResolveDeskItem();
  const toast = useToast();
  const [ws, setWs] = useState(item.options[0]?.id ?? '');
  return (
    <div
      className="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end"
      data-testid="desk-playbook-workstation"
    >
      <label className="flex flex-col gap-1 text-xs text-muted">
        Run it on
        <select
          value={ws}
          onChange={(e) => setWs(e.target.value)}
          aria-label="Computer to run the playbook on"
          className="h-9 rounded-control border border-control bg-surface px-2 text-sm text-fg"
        >
          {item.options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <Button
        variant="primary"
        disabled={!ws}
        loading={resolve.isPending}
        data-testid="desk-playbook-start"
        onClick={() =>
          resolve.mutate(
            { id: item.id, body: { resolution: 'approved', workstationId: ws } },
            { onSuccess: () => toast.success('Starting the session') },
          )
        }
      >
        Start it there
      </Button>
      <Button
        data-testid="desk-playbook-decline"
        onClick={() =>
          resolve.mutate(
            { id: item.id, body: { resolution: 'rejected' } },
            { onSuccess: () => toast.success('Declined: nothing starts') },
          )
        }
      >
        Decline
      </Button>
      <ErrorBox error={resolve.error} />
    </div>
  );
}

/**
 * A tool an agent needs installed on a computer (board w-05). Approving relays the answer; the computer checks it again
 * and installs only the tool and version it asked for. A request that needs the passkey is approved on the computer.
 */
export function ToolDeskItem({ item }: { item: DeskItemDto }) {
  const ceoName = useCeoName();
  const resolve = useResolveDeskItem();
  const toast = useToast();
  const data = item.data ?? {};
  const onList = data.onList === true;
  const needsPasskey = data.needsPasskey === true;
  const computer = typeof data.workstationName === 'string' ? data.workstationName : 'the computer';
  // the hold the tool waits on, given only to the computer's owner while it is open
  const hold = needsPasskey && item.hold?.open ? item.hold : null;
  const decide = (resolution: 'approved' | 'rejected') =>
    resolve.mutate(
      { id: item.id, body: { resolution } },
      {
        onSuccess: () => toast.success(resolution === 'approved' ? 'Approved' : 'Not now'),
        onError: (err) => toast.error(err instanceof Error ? err.message : 'Could not answer this item'),
      },
    );
  const notNow = (
    <Button variant="secondary" disabled={resolve.isPending} onClick={() => decide('rejected')}>
      Not now
    </Button>
  );
  return (
    <div className="mt-4 flex flex-col gap-3" data-testid="desk-tool">
      <div className="text-xs font-medium uppercase tracking-wide text-subtle">Tool install</div>
      {onList && (
        <div className="rounded border border-border p-3 text-sm" data-testid="desk-tool-recommendation">
          <div className="font-medium">{withCeoName('Ada recommends: approve', ceoName)}</div>
          <div className="text-subtle">
            It is on the trusted list and stays inside the agents’ private space.
          </div>
        </div>
      )}
      <div className="text-sm" data-testid="desk-tool-level">
        {needsPasskey ? (
          <>
            <span className="font-medium">Needs your passkey</span>
            <span className="text-subtle">
              {' '}
              {hold
                ? `Approve it on ${computer}: run the command there, or use your passkey.`
                : `Only the person whose computer it is can approve it, on ${computer}.`}
            </span>
          </>
        ) : (
          <>
            <span className="font-medium">Routine</span>
            <span className="text-subtle">
              {' '}
              Easy to undo and stays inside the private space. Can be decided on: watch, phone or computer.
            </span>
          </>
        )}
      </div>
      <ErrorBox error={resolve.error} />
      {hold ? (
        // one question, one place: the computer's approve command and passkey sit on the tool item itself
        <div className="flex flex-col gap-3" data-testid="desk-tool-hold">
          <HeldApproveControls hold={hold}>{notNow}</HeldApproveControls>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button
            variant="primary"
            disabled={needsPasskey}
            loading={resolve.isPending}
            onClick={() => decide('approved')}
          >
            Approve
          </Button>
          {notNow}
        </div>
      )}
    </div>
  );
}

function ResolveButtons({ item }: { item: DeskItemDto }) {
  const t = useOrgTerms();
  const expert = useExpertMode();
  const nav = useNavigate();
  const resolve = useResolveDeskItem();
  const toast = useToast();
  // A curator's taste-rule proposal can be reworded before it is approved (the edited text is what taste.md gets).
  const [rule, setRule] = useState(item.body);
  const editable =
    item.kind === 'approval' && (item.subkind === 'taste_rule' || item.subkind === 'standing_order');
  const edited = editable && rule.trim() && rule.trim() !== item.body.trim() ? rule.trim() : undefined;
  const done = (msg: string) => ({ onSuccess: () => toast.success(msg) });
  const mobile = useIsMobile();
  const [confirmApprove, setConfirmApprove] = useState(false);
  const adaChoice = goWithAdaChoice(item);
  const approveLabel =
    item.subkind === 'ceo_recommendation'
      ? 'Do it'
      : item.subkind === 'requirement_gap'
        ? 'Finish anyway'
        : item.subkind === 'large_merge'
          ? 'Approve merge'
          : item.subkind === 'repo_create'
            ? 'Create repository'
            : item.subkind === 'pack_assignment'
              ? 'Allow the pack'
              : 'Approve';
  const approve = (merge = false) =>
    resolve.mutate(
      {
        id: item.id,
        body: {
          resolution: 'approved',
          ...(edited ? { editedBody: edited } : {}),
          ...(merge ? { onDuplicate: 'merge' as const } : {}),
          // Finish anyway names the list shown: the server refuses it when the list changed meanwhile.
          ...(item.subkind === 'requirement_gap' && item.data?.gapListKey
            ? { gapListKey: item.data.gapListKey }
            : {}),
        },
      },
      {
        onSuccess: () => {
          setConfirmApprove(false);
          toast.success(
            item.subkind === 'ceo_recommendation'
              ? 'Done'
              : item.subkind === 'requirement_gap'
                ? 'Finishing; follow-ups filed'
                : merge
                  ? t.reword('Merged into the ledger')
                  : 'Approved',
          );
        },
        onError: (err) => {
          setConfirmApprove(false);
          // The sheet scrolls under the sticky bar: say it where the thumb is as well as above the buttons.
          toast.error(err instanceof Error ? err.message : 'Could not approve this item');
        },
      },
    );
  // The normal Reject button and Go with Ada's recommendation (when she recommends rejecting) share this handler.
  const reject = () =>
    resolve.mutate(
      { id: item.id, body: { resolution: 'rejected' } },
      done(
        item.subkind === 'ceo_recommendation'
          ? 'Not now'
          : item.subkind === 'requirement_gap'
            ? 'Kept open: back to Build'
            : 'Rejected',
      ),
    );
  // A standing order that repeats a live one is refused (409): offer to merge it into that order, or to dismiss it.
  const duplicate =
    resolve.error instanceof ApiError && resolve.error.code === 'duplicate_order' ? resolve.error : null;
  return (
    <div className="mt-4 flex flex-col gap-3">
      {/* On a phone an approval is two taps: the button, then a confirmation sheet (no accidental thumb approvals). */}
      <ConfirmDialog
        open={confirmApprove}
        onOpenChange={setConfirmApprove}
        title={`${approveLabel}?`}
        description={item.title}
        confirmLabel={approveLabel}
        tone="primary"
        pending={resolve.isPending}
        onConfirm={() => approve()}
      />
      {editable && (
        <TextArea
          label={
            item.subkind === 'standing_order' ? t.reword('Standing order (editable)') : 'Rule (editable)'
          }
          value={rule}
          onChange={(e) => setRule(e.target.value)}
        />
      )}
      {duplicate ? (
        <Callout
          tone="warning"
          role="alert"
          data-testid="desk-duplicate"
          title={t.reword('Already in the ledger')}
        >
          <p>{duplicate.message}</p>
          <Button
            className="mt-2"
            data-testid="desk-merge"
            loading={resolve.isPending}
            onClick={() => approve(true)}
          >
            Merge into that order
          </Button>
        </Callout>
      ) : (
        <ErrorBox error={resolve.error} />
      )}
      {/* On a phone: the primary action on top, Dismiss and Reject side by side under it (a short bar, nothing below the fold). */}
      <div
        className={cx(
          'sticky-actions gap-2 sm:flex sm:flex-row sm:flex-wrap [&>button]:max-sm:w-full',
          item.kind === 'approval' ? 'max-sm:grid max-sm:grid-cols-2' : 'flex flex-col-reverse',
        )}
      >
        {item.subkind === 'requirement_gap' ? null : <DismissButton item={item} />}
        {item.kind === 'approval' && item.subkind === 'playbook_workstation' ? (
          <PlaybookWorkstationActions item={item} />
        ) : item.kind === 'approval' ? (
          <>
            <Button onClick={reject}>
              {item.subkind === 'ceo_recommendation'
                ? 'Not now'
                : item.subkind === 'requirement_gap'
                  ? 'Keep it open'
                  : item.subkind === 'pack_assignment'
                    ? 'Decline'
                    : 'Reject'}
            </Button>
            {/* gate-fixes-3 (d): a DevOps switch item answers with its own Allow once / Always allow, never a plain Approve */}
            {devopsAllowShown(item) ? null : item.subkind === 'large_merge' && item.passkeyApproval ? (
              // a merge that needs a passkey: the passkey sheet takes the place of the confirmation (never a password or code)
              <PasskeyApprove
                className="max-sm:order-first max-sm:col-span-2 [&>button]:max-sm:w-full"
                itemId={item.id}
                title={item.title}
                label={PASSKEY_WORDS.approveMerge}
                versionLabel={item.passkeyApproval.versionLabel}
                disabled={resolve.isPending}
                submit={(passkey) =>
                  resolve.mutateAsync({ id: item.id, body: { resolution: 'approved', passkey } })
                }
                testId="desk-approve"
              />
            ) : (
              <Button
                variant="primary"
                className="max-sm:order-first max-sm:col-span-2"
                loading={resolve.isPending}
                data-testid="desk-approve"
                onClick={() => (mobile ? setConfirmApprove(true) : approve())}
              >
                {approveLabel}
              </Button>
            )}
            {adaChoice === 'approved' && item.subkind === 'large_merge' && item.passkeyApproval ? (
              <PasskeyApprove
                className="max-sm:order-first max-sm:col-span-2 [&>button]:max-sm:w-full"
                itemId={item.id}
                title={item.title}
                label={GO_WITH_ADA_LABEL}
                versionLabel={item.passkeyApproval.versionLabel}
                disabled={resolve.isPending}
                submit={(passkey) =>
                  resolve.mutateAsync({ id: item.id, body: { resolution: 'approved', passkey } })
                }
                testId="desk-go-with-ada"
              />
            ) : adaChoice === 'approved' ? (
              <GoWithAdaButton
                className="max-sm:order-first max-sm:col-span-2"
                loading={resolve.isPending}
                onGo={() => (mobile ? setConfirmApprove(true) : approve())}
              />
            ) : adaChoice === 'rejected' ? (
              <GoWithAdaButton
                className="max-sm:order-first max-sm:col-span-2"
                loading={resolve.isPending}
                onGo={reject}
              />
            ) : null}
          </>
        ) : item.subkind === 'budget_paused' && item.budgetProject ? (
          <BudgetActions item={item} />
        ) : item.subkind === 'provider_cap_paused' || item.subkind === 'provider_cap_warning' ? (
          <>
            <Button
              variant="primary"
              data-testid="desk-provider-cap-open"
              onClick={() => nav('/settings/providers')}
            >
              Open Model providers
            </Button>
            <Button
              onClick={() =>
                resolve.mutate({ id: item.id, body: { resolution: 'acknowledged' } }, done('Acknowledged'))
              }
            >
              Acknowledge
            </Button>
          </>
        ) : item.subkind === 'repo_create_failed' || item.subkind === 'release_failed' ? (
          // Also for alerts the server stored without options: Retry queues the same request again (a stopped release
          // continues from the step that failed).
          <Button
            variant="primary"
            onClick={() =>
              resolve.mutate({ id: item.id, body: { resolution: 'approved' } }, done('Retrying'))
            }
          >
            Retry
          </Button>
        ) : (
          <>
            {item.subkind === 'tester_bottleneck' && (
              <Button
                variant="primary"
                data-testid="hire-tester"
                onClick={() =>
                  nav(`/agents?hire=tester${item.projectId ? `&projectId=${item.projectId}` : ''}`)
                }
              >
                Hire tester
              </Button>
            )}
            <Button
              variant={item.subkind === 'tester_bottleneck' ? 'secondary' : 'primary'}
              onClick={() =>
                resolve.mutate({ id: item.id, body: { resolution: 'acknowledged' } }, done('Acknowledged'))
              }
            >
              {item.subkind === 'vault_conflict'
                ? t.reword('Conflict resolved, resume sync')
                : item.subkind === DESK_SUBKIND.devopsParked
                  ? 'Hide'
                  : 'Acknowledge'}
            </Button>
          </>
        )}
      </div>
      {item.subkind === 'large_merge' && (
        <p className="text-xs text-subtle">
          {expert
            ? 'Approving merges into the working branch. It cannot be undone from here.'
            : 'Approving puts this change live on main. It cannot be undone from here.'}
        </p>
      )}
    </div>
  );
}

/** Who an agent (not the manager) answered a question as: a CEO answer is labelled a CEO decision. */
export function agentAnswerLabel(
  item: Pick<DeskItemDto, 'answeredByAgentName' | 'answeredByAgentRole'>,
): string | null {
  if (!item.answeredByAgentName) return null;
  return item.answeredByAgentRole === 'ceo'
    ? `Decided by ${item.answeredByAgentName}`
    : `Answered by ${item.answeredByAgentName}${item.answeredByAgentRole ? ` (${item.answeredByAgentRole})` : ''}`;
}

export function AgentAnsweredBy({ item }: { item: DeskItemDto }) {
  const label = agentAnswerLabel(item);
  if (!label) return null;
  return (
    <span className="inline-flex items-center gap-1.5" data-testid="answered-by">
      <AgentAvatar agentId={item.answeredByAgentId} name={item.answeredByAgentName ?? ''} size={18} />
      <Badge tone={item.answeredByAgentRole === 'ceo' ? 'violet' : 'neutral'}>{label}</Badge>
      <span>(without reaching the desk)</span>
    </span>
  );
}

/**
 * gate-fixes-3 (d): does `DevopsSwitchBlock` show its Allow once / Always allow buttons for this item (then the plain
 * Approve is hidden: approving the request without the switch data opened nothing the box needed)?
 */
export function devopsAllowShown(item: Pick<DeskItemDto, 'kind' | 'subkind' | 'data'>): boolean {
  const d = item.data as Record<string, unknown> | undefined;
  return (
    item.kind === 'approval' &&
    item.subkind === 'devops' &&
    typeof d?.devopsSwitch === 'string' &&
    typeof d.requestId === 'string' &&
    typeof d.exactCommand === 'string'
  );
}

/** A step waiting on the workstation shows its sentence and command in the copy box, so its text body is not repeated. */
/**
 * UAT 1.10.0 finding 3: a DevOps request that waits for a switch of the workstation. The text names the switch; this adds
 * the one-click way to the switch and, for Install, the copy-paste command for the computer itself.
 */
export function DevopsSwitchBlock({
  data,
  repeatCount = 1,
}: {
  data: Record<string, unknown>;
  /** A12.3: how many requests wait on this one item (the item's counter). */
  repeatCount?: number;
}) {
  const label = typeof data.switchLabel === 'string' ? data.switchLabel : 'the switch';
  const name =
    typeof data.workstationName === 'string' && data.workstationName ? data.workstationName : 'the computer';
  const command = typeof data.command === 'string' && localCommandOk(data.command) ? data.command : null;
  // runner-authority-fixes T10: the guard refused this exact command; allow it once, or always (the switch goes on)
  const requestId = typeof data.requestId === 'string' ? data.requestId : null;
  const exact = typeof data.exactCommand === 'string' ? data.exactCommand : null;
  const always = data.allowAlways === true;
  // gate-fixes-1 F3: where only the switch helps (a boxed request's Docker), no "Allow once"; the one button turns it on
  const once = data.allowOnce !== false;
  const switchOnly = !once && data.devopsSwitch === 'allowDocker';
  const resolve = useResolveDevOpsApproval();
  const [error, setError] = useState<string | null>(null);
  const allow = (scope: 'once' | 'always') => {
    if (!requestId) return;
    setError(null);
    resolve.mutate(
      { id: requestId, resolution: 'approved', scope },
      { onError: (e) => setError(e instanceof Error ? e.message : String(e)) },
    );
  };
  return (
    <div className="mt-3 flex flex-col gap-2" data-testid="desk-devops-switch">
      {requestId && exact && (
        <div className="flex flex-col gap-2" data-testid="desk-devops-allow">
          <code className="whitespace-pre-wrap break-all text-xs" data-testid="desk-devops-allow-command">
            {exact}
          </code>
          <div className="flex flex-wrap gap-2">
            {once ? (
              <Button
                onClick={() => allow('once')}
                disabled={resolve.isPending}
                data-testid="desk-devops-allow-once"
              >
                Allow once
              </Button>
            ) : null}
            {always || switchOnly ? (
              <Button
                onClick={() => allow('always')}
                disabled={resolve.isPending}
                data-testid="desk-devops-allow-always"
              >
                {switchOnly ? 'Turn on Docker' : 'Always allow'}
              </Button>
            ) : null}
          </div>
          {typeof data.alwaysPath === 'string' && always && (
            <p className="text-xs text-muted" data-testid="desk-devops-allow-path">
              Always allow adds {data.alwaysPath} for {name}.
            </p>
          )}
          {error && (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      {repeatCount > 1 && (
        <p className="text-xs text-muted" data-testid="desk-devops-switch-more">
          {repeatCount - 1} more request{repeatCount - 1 === 1 ? '' : 's'} wait for the same switch. Turning
          it on (or Always allow) lets all of them go on. Allow once applies to the command above only.
        </p>
      )}
      <Link
        to={
          typeof data.workstationId === 'string'
            ? `/settings/computers?open=${data.workstationId}`
            : '/settings/computers'
        }
        className="text-brand-text underline"
        data-testid="desk-devops-switch-link"
      >
        Turn on “{label}” for {name}
      </Link>
      {command && (
        <LocalCommand command={command} kind="devops.install" testId="desk-devops-switch-command" />
      )}
    </div>
  );
}

function localStepBlock(item: { subkind?: string | null; data?: { command?: string } | null }): boolean {
  return (
    item.subkind === DESK_SUBKIND.workstationLocalStep &&
    typeof item.data?.command === 'string' &&
    localCommandOk(item.data.command)
  );
}

/** The one recommended choice of an open item and its one-line reason (who recommends: Ada, the asker or the rule). */
export function RecommendedLine({ item }: { item: DeskItemDto }) {
  const ceoName = useCeoName();
  const d = item.decision;
  const rec = d?.recommended;
  if (!d || !rec || recommendationShown(item) !== 'line') return null;
  const choice = d.choices.find((c) => c.id === rec.choiceId);
  if (!choice) return null;
  const who =
    rec.by === 'ada'
      ? withCeoName('Ada recommends', ceoName)
      : rec.by === 'asker'
        ? `Recommended by ${item.askedBy.agentName ?? item.askedBy.userName ?? 'the asker'}`
        : 'Recommended';
  return (
    <p className="mt-3 text-sm text-muted" data-testid="desk-recommended">
      <span className="font-medium text-fg">
        {who}: {choice.label}.
      </span>{' '}
      {rec.reason}
    </p>
  );
}
