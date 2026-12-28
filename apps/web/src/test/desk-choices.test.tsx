import type { DeskItemDto } from '@aom/shared';
import { deskDecisionFor } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { answerChoicesOf } from '../lib/desk.ts';
import { DeskItem } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const decisionOf = (i: Partial<DeskItemDto>) =>
  deskDecisionFor({
    kind: i.kind ?? 'escalation',
    subkind: i.subkind ?? null,
    status: 'open',
    blocking: true,
    isDecision: i.kind === 'approval',
    options: i.options ?? [],
    recommendation: null,
  });

// An escalation that waited before every question had choices (options []), with Ada's note on it.
const parked = (): DeskItemDto => {
  const base = { kind: 'escalation' as const, subkind: 'loop_parked', options: [] };
  return deskItem({
    id: U(1),
    ...base,
    title: 'GWP-1 is parked: the same failure three times',
    blocking: true,
    attention: 'waiting',
    canAnswer: true,
    baNote: 'Ada: this looked at the loop; the spec misses the env name.',
    decision: decisionOf(base),
  } as Partial<DeskItemDto>);
};

function show(items: DeskItemDto[]) {
  const calls = stubApi('owner', [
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
    ['POST /api/desk/', () => ({ item: items[0] })],
  ]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          {items.map((i) => (
            <div key={i.id} data-testid={`desk-card-${i.id}`}>
              <DeskItem item={i} />
            </div>
          ))}
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('answer choices', () => {
  it('stored options come first and are sent with their id', () => {
    const c = answerChoicesOf({ options: [{ id: 'o1', label: 'Yes' }], decision: null });
    expect(c).toEqual([{ id: 'o1', label: 'Yes', optionId: 'o1', answer: 'Yes' }]);
  });
  it("an item without options gets the server's answer choices, sent with the option id they name", () => {
    const item = parked();
    const c = answerChoicesOf(item);
    expect(c.map((x) => x.id)).toEqual(['to_ba', 'retry', 'cancel_card']);
    expect(c.map((x) => x.optionId)).toEqual(['to_ba', 'retry', 'cancel_card']);
  });
  it('"use your own judgement" names no option: it is sent as its text only', () => {
    const base = { kind: 'question' as const, subkind: null, options: [] };
    const c = answerChoicesOf({ options: [], decision: decisionOf(base) });
    const own = c.find((x) => x.id === 'own_judgement');
    expect(own?.optionId).toBeNull();
    expect(own?.answer).toMatch(/best judgement/);
  });
});

describe('a waiting item with an Ada note keeps its choices on the Desk', () => {
  it('shows the choices, the recommended one and its reason, and answers without typing', async () => {
    const calls = show([parked()]);
    const card = await screen.findByTestId(`desk-card-${U(1)}`);
    expect(within(card).getByTestId('desk-recommended')).toHaveTextContent(
      'Recommended: Send to the BA to rework the card.',
    );
    // one recommendation line only: never also "Ada has no recommendation"
    expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
    expect(within(card).getByLabelText(/Try again as it is/)).toBeInTheDocument();
    expect(within(card).getByLabelText(/Cancel the card/)).toBeInTheDocument();
    expect(within(card).getByLabelText(/Send to the BA/)).toBeChecked();
    await userEvent.click(within(card).getByLabelText(/Try again as it is/));
    await userEvent.click(within(card).getByRole('button', { name: /^Answer/ }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/answer'))).toBe(true),
    );
    const post = calls.find((c) => c.url.endsWith('/answer'));
    // the picked choice's option id goes with the answer, so the server performs its action
    expect(post?.body).toMatchObject({ answer: 'Try again as it is', optionId: 'retry' });
  });

  it('answering an options-empty item with the recommended choice posts its option id', async () => {
    const calls = show([parked()]);
    const card = await screen.findByTestId(`desk-card-${U(1)}`);
    await userEvent.click(within(card).getByRole('button', { name: /^Answer/ }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/answer'))).toBe(true),
    );
    const post = calls.find((c) => c.url.endsWith('/answer'));
    expect(post?.body).toMatchObject({ answer: 'Send to the BA to rework the card', optionId: 'to_ba' });
  });

  it('a requirement gap with an Ada note shows her recommendation line and both buttons', async () => {
    const base = { kind: 'approval' as const, subkind: 'requirement_gap', options: [] };
    show([
      deskItem({
        id: U(2),
        ...base,
        title: 'GWP-2 would finish without a requirement',
        attention: 'waiting',
        canAnswer: true,
        baNote: 'Ada: only a doc link is missing.',
        decision: decisionOf(base),
      } as Partial<DeskItemDto>),
    ]);
    const card = await screen.findByTestId(`desk-card-${U(2)}`);
    expect(within(card).getByTestId('desk-recommended')).toHaveTextContent('Recommended: Keep it open.');
    // one recommendation line only: never also "Ada has no recommendation"
    expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
    expect(within(card).getByRole('button', { name: /Finish anyway/ })).toBeEnabled();
    expect(within(card).getByRole('button', { name: /Keep it open/ })).toBeEnabled();
  });
});
