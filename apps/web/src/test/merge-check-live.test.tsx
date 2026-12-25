import type { BoardCard, MergeCheckBrief } from '@aom/shared';
import { QueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CardTile } from '../components/BoardView.tsx';
import { keysForEvent } from '../ws/invalidate.ts';
import { LiveSocket } from '../ws/socket.ts';

/** The board follows the merge queue live: every MergeCheck* event refetches the board and the card page. */
class FakeWs {
  static last: FakeWs;
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeWs.last = this;
  }
  send() {}
  close() {
    this.onclose?.();
  }
}

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const CARD = '0192f3a0-0000-7000-8000-000000000101';
const key = (k: readonly unknown[]) => JSON.stringify(k);

const event = (type: string, stream: string, seq: number) => ({
  seq,
  type,
  streamId: stream,
  payload: {},
  actor: { kind: 'system' as const, id: null },
  projectId: PROJECT,
  createdAt: new Date().toISOString(),
});

describe('merge check live updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWs);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('queue events on the project and card streams refetch the board and the card', () => {
    const project = keysForEvent({
      type: 'MergeCheckBatchDispatched',
      streamId: `project-${PROJECT}`,
      projectId: PROJECT,
    }).map(key);
    expect(project).toEqual(expect.arrayContaining([key(['board']), key(['card'])]));
    const card = keysForEvent({ type: 'MergeCheckQueued', streamId: `card-${CARD}`, projectId: PROJECT }).map(
      key,
    );
    expect(card).toEqual(expect.arrayContaining([key(['board', PROJECT]), key(['card'])]));
  });

  it('a queue event arriving on the socket invalidates the board once after the batching window', () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const s = new LiveSocket(qc);
    s.start();
    FakeWs.last.onopen?.();
    s.handle({ type: 'ready', seq: 1 });
    spy.mockClear();
    s.handle({ type: 'event', event: event('MergeCheckBatchDispatched', `project-${PROJECT}`, 2) } as never);
    s.handle({ type: 'event', event: event('MergeCheckEntryRequeued', `project-${PROJECT}`, 3) } as never);
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    const boards = spy.mock.calls.filter(
      (c) => key((c[0] as { queryKey: unknown[] }).queryKey) === key(['board']),
    );
    expect(boards).toHaveLength(1);
    s.stop();
  });
});

describe('the tile follows new board data without a reload', () => {
  const brief = (place: number): MergeCheckBrief => ({
    checkId: '0192f3a0-0000-7000-8000-000000000301',
    state: 'queued',
    repoName: 'acme/toy',
    branch: 'development',
    place,
    queueLength: 2,
    batchSize: null,
    retest: null,
    paused: null,
    note: null,
    queuedAt: new Date().toISOString(),
    startedAt: null,
    runningSince: null,
    finishedAt: null,
    durationMs: null,
    failingCount: 0,
    fixCards: [],
  });
  const tile = (m: MergeCheckBrief): BoardCard => ({
    id: CARD,
    ref: 'TOY-1',
    title: 'Queued',
    cardType: 'feature',
    stage: 'finalize',
    status: 'waiting',
    waitingFor: 'merge_check',
    assignee: null,
    updatedAt: new Date().toISOString(),
    queuedAt: null,
    riskTier: null,
    blocked: false,
    reworkRound: 0,
    priority: 2,
    mergeCheck: m,
  });

  it('the place moves from 2nd to next when the refetched board says so', () => {
    const ui = (m: MergeCheckBrief) => (
      <MemoryRouter>
        <ul>
          <CardTile card={tile(m)} projectId={PROJECT} />
        </ul>
      </MemoryRouter>
    );
    const { rerender } = render(ui(brief(2)));
    expect(screen.getByTestId('merge-check').textContent).toContain('2nd in queue of 2');
    rerender(ui(brief(1)));
    expect(screen.getByTestId('merge-check').textContent).toContain('next in queue of 2');
  });
});
