import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { DESK_WORDS } from '../pages/desk/words.ts';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const q = (n: number, over: Partial<DeskItemDto> = {}) =>
  deskItem({
    id: U(n),
    title: `Question ${n}`,
    attention: 'waiting',
    createdAt: `2026-10-0${n}T10:00:00.000Z`,
    askedBy: { kind: 'agent', agentId: U(80), agentName: 'Kim', role: 'Builder' },
    ...over,
  });

const list = (items: DeskItemDto[]) => ({
  items,
  counts: { open: items.length, waiting: items.length, fyi: 0, blocking: 0, urgent: 0 },
});

function show(state: { open: DeskItemDto[] }, extra: Array<[string, (c: never) => unknown]> = []) {
  const calls = stubApi('owner', [
    ['GET /api/desk?', (c) => (c.url.includes('status=closed') ? list([]) : list(state.open))],
    ...(extra as never[]),
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/desk']}>
          <Routes>
            <Route path="/desk" element={<Desk />} />
            <Route path="/desk/:id" element={<Desk />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { calls, qc };
}

const next = () => screen.getByRole('button', { name: DESK_WORDS.next });
const prev = () => screen.getByRole('button', { name: DESK_WORDS.previous });

describe('the Desk: the open item starts with its own state', () => {
  it('a question: typed answer, chosen option and remember are gone on the next question', async () => {
    const user = userEvent.setup();
    const rec = { option: 'o1', text: 'tabs' };
    show({
      open: [q(1), q(2, { ceo: { recommendation: rec } as never })],
    });
    const first = await screen.findByTestId(`desk-item-${U(1)}`);
    await user.type(within(first).getByLabelText(/^Note/), 'half typed');
    await user.click(within(first).getByRole('radio', { name: /spaces/ }));
    const remember = within(first).queryByTestId('ceo-remember');
    if (remember) await user.click(remember);
    await user.click(next());
    const second = await screen.findByTestId(`desk-item-${U(2)}`);
    expect(within(second).getByLabelText(/^Note/)).toHaveValue('');
    expect(within(second).getByRole('radio', { name: /tabs/ })).toBeChecked();
    expect(within(second).getByRole('radio', { name: /spaces/ })).not.toBeChecked();
    const again = within(second).queryByTestId('ceo-remember');
    if (again) expect(again).not.toBeChecked();
  });

  it('a taste rule after a notice shows its own text, and Approve sends no edit', async () => {
    const user = userEvent.setup();
    const { calls } = show(
      {
        open: [
          q(1, {
            kind: 'alert',
            subkind: null,
            title: 'A computer is offline',
            body: 'Notice text',
            options: [],
          }),
          q(2, {
            kind: 'approval',
            subkind: 'taste_rule',
            title: 'Add a taste rule?',
            body: 'Prefer reviews with data',
            options: [],
          }),
        ],
      },
      [['POST /api/desk/', () => ({ ok: true })]],
    );
    await screen.findByTestId(`desk-item-${U(1)}`);
    await user.click(next());
    await screen.findByTestId(`desk-item-${U(2)}`);
    expect(screen.getByLabelText('Rule (editable)')).toHaveValue('Prefer reviews with data');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ resolution: 'approved' });
  });

  it('an approval note is empty on the next approval', async () => {
    const user = userEvent.setup();
    const card = (n: number) => ({
      id: U(70 + n),
      ref: `GWP-${n}`,
      title: 'Card',
      stage: 'review',
      status: 'queued',
      projectKey: 'GWP',
    });
    show({
      open: [1, 2].map((n) =>
        q(n, { kind: 'approval', subkind: 'approval_step', options: [], card: card(n) as never }),
      ),
    });
    const first = await screen.findByTestId(`desk-item-${U(1)}`);
    await user.type(within(first).getByTestId('approval-desk-note'), 'my note');
    await user.click(next());
    const second = await screen.findByTestId(`desk-item-${U(2)}`);
    expect(within(second).getByTestId('approval-desk-note')).toHaveValue('');
  });

  it('a refresh of the same item keeps the typed text, the option and the edited rule', async () => {
    const user = userEvent.setup();
    const state = {
      open: [q(1), q(2, { kind: 'approval', subkind: 'taste_rule', body: 'Rule A', options: [] })],
    };
    const { qc } = show(state);
    const first = await screen.findByTestId(`desk-item-${U(1)}`);
    await user.type(within(first).getByLabelText(/^Note/), 'still here');
    await user.click(within(first).getByRole('radio', { name: /spaces/ }));
    state.open = [q(1, { title: 'Question 1 (updated)' }), state.open[1] as DeskItemDto];
    await qc.refetchQueries({ queryKey: ['desk'] });
    await waitFor(() => expect(screen.getAllByText('Question 1 (updated)').length).toBeGreaterThan(0));
    const same = screen.getByTestId(`desk-item-${U(1)}`);
    expect(within(same).getByLabelText(/^Note/)).toHaveValue('still here');
    expect(within(same).getByRole('radio', { name: /spaces/ })).toBeChecked();
    await user.click(next());
    const rule = await screen.findByLabelText('Rule (editable)');
    await user.clear(rule);
    await user.type(rule, 'Rule B');
    state.open = [
      q(1),
      q(2, { kind: 'approval', subkind: 'taste_rule', body: 'Rule A', title: 'Renamed', options: [] }),
    ];
    await qc.refetchQueries({ queryKey: ['desk'] });
    await waitFor(() => expect(screen.getAllByText('Renamed').length).toBeGreaterThan(0));
    expect(screen.getByLabelText('Rule (editable)')).toHaveValue('Rule B');
  });

  it('keyboard focus stays on Next and on Previous after a click', async () => {
    const user = userEvent.setup();
    show({ open: [q(1), q(2), q(3)] });
    await screen.findByTestId(`desk-item-${U(1)}`);
    const nextButton = next();
    await user.click(nextButton);
    await screen.findByTestId(`desk-item-${U(2)}`);
    expect(next()).toBe(nextButton);
    expect(nextButton).toHaveFocus();
    await user.click(next());
    await screen.findByTestId(`desk-item-${U(3)}`);
    const prevButton = prev();
    await user.click(prevButton);
    await screen.findByTestId(`desk-item-${U(2)}`);
    expect(prev()).toBe(prevButton);
    expect(prevButton).toHaveFocus();
  });
});

describe('the Desk: a CEO decision starts with its own state', () => {
  it('the Correct text typed on one decision is not on the next decision', async () => {
    const user = userEvent.setup();
    const decision = (n: number) =>
      q(n, {
        kind: 'alert',
        subkind: 'ceo_decision',
        options: [],
        ceoDecision: {
          question: `Question ${n}?`,
          decision: 'Keep main',
          reason: 'The default',
          confidence: 0.9,
          ceoName: 'Johnny',
          class: 'desk.answer_question',
          source: 'act',
          questionItemId: U(80 + n),
          correction: null,
          acknowledgedAt: null,
        },
      });
    show({ open: [decision(1), decision(2)] });
    const first = await screen.findByTestId(`desk-item-${U(1)}`);
    await user.click(await within(first).findByTestId('ceo-decision-correct'));
    await user.type(within(await screen.findByRole('dialog')).getByTestId('ceo-correct-text'), 'Use develop');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await user.click(next());
    const second = await screen.findByTestId(`desk-item-${U(2)}`);
    await user.click(await within(second).findByTestId('ceo-decision-correct'));
    expect(within(await screen.findByRole('dialog')).getByTestId('ceo-correct-text')).toHaveValue('');
  });
});
