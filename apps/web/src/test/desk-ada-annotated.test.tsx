import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCeoDecision } from '../components/ceo/CeoDecisions.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

const realMatchMedia = window.matchMedia;
function setMobile(mobile: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: mobile ? /max-width:\s*767/.test(query) : /min-width:\s*(1024|768|640)px/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
});

// The GWP-356 item as an older server sent it: open, annotated, with the CEO decision block written onto it.
const gap = (over: Partial<DeskItemDto> = {}): DeskItemDto =>
  deskItem({
    id: U(1),
    kind: 'approval',
    subkind: 'requirement_gap',
    title: 'GWP-356 would finish without: pin it. Finish anyway, or keep it open?',
    attention: 'waiting',
    pinned: true,
    canAnswer: true,
    ceo: {
      actionId: U(50),
      agentName: 'Ada',
      reason: 'Only a nit is left.',
      confidence: 0.8,
      undoable: false,
      recommendation: {
        actionId: U(50),
        option: null,
        text: 'Finish anyway',
        reason: 'Only a nit is left.',
        confidence: 0.8,
        choice: 'approved',
      },
    },
    ceoDecision: {
      question: 'x',
      decision: 'Annotated',
      reason: 'Only a nit is left.',
      confidence: 0.8,
      ceoName: 'Ada',
      class: 'desk.triage',
      source: 'act',
      questionItemId: U(1),
      correction: null,
      acknowledgedAt: null,
    },
    ...over,
  } as Partial<DeskItemDto>);

function show(items: DeskItemDto[]) {
  stubApi('owner', [
    [
      'GET /api/desk?',
      (c) => {
        const list = c.url.includes('status=closed') ? [] : items;
        return {
          items: list,
          counts: { open: list.length, waiting: list.length, fyi: 0, blocking: 0, urgent: 0 },
        };
      },
    ],
  ]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <Desk />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('an item Ada annotated stays on the owner desk', () => {
  it('is not a CEO decision while it is open, or once a person resolved it', () => {
    expect(isCeoDecision(gap())).toBe(false);
    expect(isCeoDecision(gap({ status: 'answered', answeredByUserId: U(9) }))).toBe(false);
    expect(isCeoDecision(gap({ status: 'answered', answeredByUserId: null }))).toBe(true);
  });

  for (const mobile of [false, true]) {
    it(`lists it under Waiting on you on the ${mobile ? 'phone' : 'computer'}`, async () => {
      setMobile(mobile);
      show([gap()]);
      const waiting = await screen.findByTestId('desk-waiting');
      expect(within(waiting).getByTestId(`desk-card-${U(1)}`)).toBeInTheDocument();
      expect(screen.queryByTestId('ceo-decisions')).toBeNull();
    });
  }
});
