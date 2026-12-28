import type { DeskItemDto } from '@aom/shared';
import { deskDecisionFor } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

/*
 * A step that waits for an approval on a computer shows one recommendation line only: the line that says nobody
 * recommends (with what the step does and that nothing runs before the approval), or Ada's recommendation, or the
 * product's. Never "Ada has no recommendation" next to a "Recommended: ..." line.
 */
afterEach(() => vi.unstubAllGlobals());

const WS = U(10);
const SUMMARY = 'install playwright-chromium for project Toy.';

const hold = (over: Record<string, unknown> = {}) => ({
  id: U(40),
  holdId: 'abcdef1234',
  workstationId: WS,
  workstationName: 'Studio',
  kind: 'env.ensure',
  kindLabel: 'preparing an environment',
  summary: SUMMARY,
  heldAt: '2026-12-28T10:00:00.000Z',
  expiresAt: '2026-12-29T10:00:00.000Z',
  online: true,
  open: true,
  closeReason: null,
  card: { id: U(30), ref: 'TOY-4', title: 'Billing' },
  devopsRequestId: null,
  approveCommand: 'guildwise-runner approve abcdef1234',
  denyCommand: 'guildwise-runner deny abcdef1234',
  passkeyKind: false,
  canRelayDeny: true,
  denyRequestedAt: null,
  denyError: null,
  ...over,
});

const base = { kind: 'alert' as const, subkind: 'workstation_hold' };
const decisionOf = (ada?: { text: string; reason: string }) =>
  deskDecisionFor({
    ...base,
    status: 'open',
    blocking: true,
    isDecision: true,
    options: [],
    recommendation: null,
    ada: ada ?? null,
  });

const holdItem = (over: Partial<DeskItemDto> = {}): DeskItemDto =>
  deskItem({
    id: U(41),
    ...base,
    title: 'Waiting for your approval on Studio',
    body: SUMMARY,
    options: [],
    blocking: true,
    attention: 'waiting',
    hold: hold(),
    decision: decisionOf(),
    ...over,
  } as Partial<DeskItemDto>);

function show(item: DeskItemDto) {
  stubApi('owner', [
    [
      `GET /api/workstations/${WS}/approvals`,
      () => ({ online: true, reportedAt: null, items: [], relays: [] }),
    ],
    [
      `GET /api/workstations/${WS}/passkeys`,
      () => ({ passkeys: [], rpId: 'localhost', origin: 'http://localhost' }),
    ],
  ]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <div data-testid="card">
            <DeskItem item={item} />
          </div>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return screen.getByTestId('card');
}

describe('the recommendation line of a step that waits for an approval on a computer', () => {
  it('with no recommendation: says so, what the step does and that nothing runs before the approval', () => {
    const card = show(holdItem());
    expect(within(card).getByTestId('desk-no-recommendation')).toHaveTextContent(
      'Nobody recommends a choice for this step. What it does: install playwright-chromium for project Toy for TOY-4 on Studio. Nothing runs until you approve it on Studio.',
    );
    expect(within(card).queryByTestId('desk-recommended')).toBeNull();
    expect(card.textContent).not.toMatch(/Recommended:/);
    expect(card.textContent).not.toMatch(/has no recommendation/);
    expect(within(card).getByTestId('desk-no-recommendation').textContent).not.toContain('env.ensure');
    expect(card.querySelector('[data-recommended]')).toBeNull();
    expect(within(card).getByTestId('workstation-hold-item')).toBeInTheDocument();
  });

  it('without a summary: still one line, without the "what it does" part', () => {
    const card = show(holdItem({ hold: hold({ summary: '' }) } as unknown as Partial<DeskItemDto>));
    const line = within(card).getByTestId('desk-no-recommendation');
    expect(line).toHaveTextContent(
      'Nobody recommends a choice for this step. Nothing runs until you approve it on Studio.',
    );
    expect(line.textContent).not.toContain('What it does');
  });

  it("with Ada's recommendation: shows it once with its reason, and no other recommendation line", () => {
    const reason = 'The project has no browser tests yet.';
    const card = show(
      holdItem({
        ceo: {
          actionId: null,
          agentName: 'Ada',
          reason: null,
          confidence: null,
          undoable: false,
          recommendation: {
            actionId: U(60),
            option: null,
            text: 'Deny',
            reason,
            confidence: 0.8,
            choice: null,
          },
        },
        decision: decisionOf({ text: 'Deny', reason }),
      }),
    );
    const box = within(card).getByTestId('ceo-recommendation');
    expect(box).toHaveTextContent('Deny');
    expect(box).toHaveTextContent(reason);
    expect(within(card).getAllByText(reason)).toHaveLength(1);
    expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
    expect(within(card).queryByTestId('desk-recommended')).toBeNull();
  });

  it("with the product's recommendation: shows it once with its reason, and no 'no recommendation' line", () => {
    const reason = 'The card needs the browser for its end-to-end tests.';
    const d = decisionOf();
    const card = show(
      holdItem({
        decision: d ? { ...d, recommended: { choiceId: 'approve', reason, by: 'rule' } } : null,
      }),
    );
    expect(within(card).getAllByTestId('desk-recommended')).toHaveLength(1);
    expect(within(card).getByTestId('desk-recommended')).toHaveTextContent(`Recommended: Approve. ${reason}`);
    expect(within(card).getAllByText(reason)).toHaveLength(1);
    expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
    expect(card.textContent).not.toMatch(/has no recommendation|Nobody recommends/);
  });

  it.each([
    ['answered', 'Refused on Studio', 'answered: Refused on Studio'],
    ['dismissed', null, 'dismissed'],
  ] as const)(
    'a closed (%s) hold shows its status as before and no recommendation line',
    (status, answer, line) => {
      const card = show(holdItem({ status, answer, decision: null } as Partial<DeskItemDto>));
      expect(within(card).getByText(line)).toBeInTheDocument();
      expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
      expect(within(card).queryByTestId('desk-recommended')).toBeNull();
      expect(within(card).queryByTestId('workstation-hold-item')).toBeNull();
    },
  );
});

describe('the hold badge', () => {
  it('names the kind of step in plain words, never its code', () => {
    const card = show(holdItem());
    expect(within(card).getByTestId('hold-kind')).toHaveTextContent('preparing an environment');
    expect(within(card).getByTestId('workstation-hold-item').textContent).not.toContain('env.ensure');
  });

  it('shows no badge rather than the code when the plain label is missing', () => {
    const card = show(holdItem({ hold: hold({ kindLabel: undefined }) } as unknown as Partial<DeskItemDto>));
    expect(within(card).queryByTestId('hold-kind')).toBeNull();
    expect(within(card).getByTestId('workstation-hold-item').textContent).not.toContain('env.ensure');
  });
});

describe('a standing default that is a fact about the step, not advice', () => {
  const approvalItem = (subkind: string) => {
    const b = { kind: 'approval' as const, subkind, options: [] };
    return deskItem({
      id: U(42),
      ...b,
      title: 'Ada asks to run a step',
      blocking: true,
      attention: 'waiting',
      decision: deskDecisionFor({
        ...b,
        status: 'open',
        blocking: true,
        isDecision: true,
        recommendation: null,
      }),
    } as Partial<DeskItemDto>);
  };

  it.each([
    ['ceo_permission', 'Nothing runs until you allow it.'],
    ['something_new', 'Nothing changes until you approve it.'],
  ])('%s: says it as a plain sentence in the one line, never after "Recommended"', (subkind, fact) => {
    const card = show(approvalItem(subkind));
    expect(within(card).getByTestId('desk-no-recommendation')).toHaveTextContent(
      `Ada has no recommendation for this one. ${fact}`,
    );
    expect(within(card).queryByTestId('desk-recommended')).toBeNull();
    expect(card.textContent).not.toMatch(/Recommended/);
    expect(within(card).getAllByText(new RegExp(fact.replace('.', '\\.')))).toHaveLength(1);
  });

  it('a default that is advice still shows as the one Recommended line', () => {
    const card = show(approvalItem('large_merge'));
    expect(within(card).getByTestId('desk-recommended')).toHaveTextContent(/^Recommended: /);
    expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull();
  });
});
