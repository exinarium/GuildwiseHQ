import type { CardDetailResponse, DevOpsRequestDto, WorkstationDto } from '@aom/shared';
import { codeWorkflowV1, FREE_SHIFT_WAIT_QUESTION_DETAIL, freeShiftWaitSince } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaWaitNotice, BlockedReasonNotice } from '../components/BoardCardNotices.tsx';
import { DevOpsPanel } from '../components/DevOpsPanel.tsx';
import { CardDevOpsRequests } from '../components/devops/CardDevOpsRequests.tsx';
import { FreeShiftWait } from '../components/FreeShiftWait.tsx';
import { formatClockTime } from '../lib/time.ts';
import { CardDetailView } from '../pages/CardDetail.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const AT = '2026-12-26T09:00:00.000Z';
const SINCE = '2026-12-26T09:20:00.000Z';
const WAIT = { reason: 'shift_limit' as const, since: SINCE };
/** The text every place shows, built from the shared wording. */
const TEXT = freeShiftWaitSince(formatClockTime(SINCE));

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const request = (over: Partial<DevOpsRequestDto>): DevOpsRequestDto => ({
  id: ID(50),
  workstationId: ID(11),
  workstationName: 'Desk',
  devopsAgentId: ID(60),
  devopsAgentName: 'Atlas',
  threadId: ID(70),
  requestedBy: { kind: 'user', id: ID(80), name: 'Pat' },
  cardId: ID(90),
  cardRef: 'GWP-1',
  summary: 'Install the toolchain',
  status: 'queued',
  approval: null,
  resultSummary: null,
  createdAt: AT,
  updatedAt: AT,
  actions: { cancel: true, retry: false, retryBlocked: null },
  ...over,
});

let served: DevOpsRequestDto[] = [];
beforeEach(() => {
  served = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).startsWith('/api/devops/requests') ? json({ requests: served }) : json({}),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { qc, view };
}

const ws = (): WorkstationDto =>
  ({
    id: ID(11),
    userId: ID(1),
    name: 'Desk',
    platform: 'linux',
    hostname: 'desk',
    runnerVersion: '0.1.0',
    status: 'active',
    connected: true,
    lastSeenAt: AT,
    runtimes: [],
    repos: [],
    pairedAt: AT,
    devopsAccess: { allowInstall: false, allowDocker: true, allowedPaths: [], sudo: false },
  }) as WorkstationDto;

describe('DevOps panel', () => {
  it('a queued request with a wait says so next to its badge; one without shows only the badge', async () => {
    served = [
      request({ id: ID(51), summary: 'Waits for a shift', wait: WAIT }),
      request({ id: ID(52), summary: 'Plain queued' }),
    ];
    wrap(<DevOpsPanel w={ws()} />);
    const waiting = await screen.findByTestId('devops-request-Waits for a shift');
    const shown = within(waiting).getByTestId('devops-free-shift-wait');
    expect(shown).toHaveTextContent(TEXT);
    // Right after the queued badge.
    expect(shown.previousElementSibling).toHaveTextContent(/queued/i);
    const plain = screen.getByTestId('devops-request-Plain queued');
    expect(within(plain).queryByTestId('devops-free-shift-wait')).toBeNull();
    expect(screen.getAllByTestId('devops-free-shift-wait')).toHaveLength(1);
  });

  it('a request that is no longer queued shows no wait, even with a stale key', async () => {
    served = [request({ summary: 'Running now', status: 'running', wait: WAIT })];
    wrap(<DevOpsPanel w={ws()} />);
    await screen.findByTestId('devops-request-Running now');
    expect(screen.queryByTestId('devops-free-shift-wait')).toBeNull();
  });
});

describe('card page: DevOps requests', () => {
  it('shows the wait while it lasts and drops it on the next refresh after it ends', async () => {
    served = [request({ wait: WAIT })];
    const { qc } = wrap(<CardDevOpsRequests cardId={ID(90)} />);
    expect(await screen.findByTestId(`card-devops-wait-${ID(50)}`)).toHaveTextContent(TEXT);

    served = [request({})];
    await act(() => qc.refetchQueries());
    await waitFor(() => expect(screen.queryByTestId(`card-devops-wait-${ID(50)}`)).toBeNull());
    expect(screen.getByTestId(`card-devops-${ID(50)}`)).toBeInTheDocument();
  });

  it('a queued request without a wait looks as before', async () => {
    served = [request({})];
    wrap(<CardDevOpsRequests cardId={ID(90)} />);
    const row = await screen.findByTestId(`card-devops-${ID(50)}`);
    expect(row).toHaveTextContent('Install the toolchain');
    expect(screen.queryByTestId(`card-devops-wait-${ID(50)}`)).toBeNull();
  });
});

const detail = (blockers: CardDetailResponse['blockers']) =>
  ({
    card: {
      id: ID(10),
      ref: 'TEST01-4',
      title: 'Draft it',
      cardType: 'feature',
      stage: 'build',
      status: 'blocked',
      projectId: ID(2),
      number: 4,
      workflowKey: 'code',
      workflowVersion: 1,
      column: 'Build',
      fields: {},
      ownerUserId: ID(1),
      decisionPolicy: 'owner_only',
      riskTierOverridden: false,
      docsNeeded: false,
      completionAction: 'pr',
      repoId: null,
      baseBranch: 'main',
      branchName: null,
      homeWorkstationId: null,
      parentCardId: null,
      origin: 'manual',
      scheduled: false,
      claimedByAgentId: null,
      claimedByAgentName: null,
      claimedAt: null,
      blockedSince: null,
      dependencies: [],
      createdAt: AT,
      updatedAt: AT,
      queuedAt: null,
      finalizedAt: null,
      riskTier: null,
      assignee: null,
      blocked: true,
      reworkRound: 0,
      priority: 3,
    },
    handoffs: [],
    transitions: [],
    activity: [],
    threadId: ID(10),
    thread: [],
    currentShift: null,
    permissions: {
      canEdit: false,
      canSpecify: false,
      canMove: false,
      canRelease: false,
      canCancel: false,
      canReopen: false,
      canComment: true,
      canSetRisk: false,
    },
    blockers,
  }) as unknown as CardDetailResponse;

describe('card page: blockers', () => {
  const view = (d: CardDetailResponse) => <CardDetailView data={d} workflow={codeWorkflowV1} />;

  it('an agent question that waits gets the suffix; the other blocker is unchanged', () => {
    wrap(
      view(
        detail([
          { deskItemId: ID(30), title: 'Retry delay?', wait: WAIT },
          { deskItemId: ID(31), title: 'Which port?' },
        ]),
      ),
    );
    const callout = screen.getByTestId('card-blockers');
    expect(screen.getByTestId(`card-blocker-wait-${ID(30)}`)).toHaveTextContent(TEXT);
    expect(screen.queryByTestId(`card-blocker-wait-${ID(31)}`)).toBeNull();
    expect(callout).toHaveTextContent(
      `Blocked by Retry delay? (${TEXT}), Which port?. Answer it on the desk to put this card back in the queue.`,
    );
  });

  it('without a wait the callout reads as before, and the suffix goes when the wait ends', () => {
    const { view: r } = wrap(view(detail([{ deskItemId: ID(30), title: 'Retry delay?', wait: WAIT }])));
    expect(screen.getByTestId(`card-blocker-wait-${ID(30)}`)).toBeInTheDocument();
    r.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>{view(detail([{ deskItemId: ID(30), title: 'Retry delay?' }]))}</MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId(`card-blocker-wait-${ID(30)}`)).toBeNull();
    expect(screen.getByTestId('card-blockers')).toHaveTextContent(
      'Blocked by Retry delay?. Answer it on the desk to put this card back in the queue.',
    );
  });
});

describe('one wording everywhere', () => {
  it("the board's Blocked notice, the BA wait notice and the new places use the shared text", () => {
    wrap(
      <>
        <BlockedReasonNotice
          reason={{ deskItemId: ID(30), kind: 'question', title: 'Retry delay?', others: 0, wait: WAIT }}
        />
        <BaWaitNotice wait={WAIT} />
        <FreeShiftWait wait={WAIT} testId="fsw" />
      </>,
    );
    expect(screen.getByTestId('blocked-reason')).toHaveTextContent(`Blocked: Retry delay? (${TEXT})`);
    expect(screen.getByTestId('blocked-reason').getAttribute('title')).toBe(
      `Blocked: Retry delay? (${TEXT}) ${FREE_SHIFT_WAIT_QUESTION_DETAIL}`,
    );
    expect(screen.getByTestId('ba-wait')).toHaveTextContent(`BA task ${TEXT}`);
    expect(screen.getByTestId('fsw').textContent).toBe(TEXT);
    expect(TEXT).toBe(`waits for a free shift since ${formatClockTime(SINCE)}`);
  });

  it('renders nothing without a wait', () => {
    wrap(<FreeShiftWait wait={undefined} testId="fsw" />);
    expect(screen.queryByTestId('fsw')).toBeNull();
  });
});
