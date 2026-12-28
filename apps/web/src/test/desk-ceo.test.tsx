import type { DeskItemDto } from '@aom/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeskItem } from '../pages/Desk.tsx';
import { ceoStatus, deskItem, stubApi, U, wrap } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const show = (i: DeskItemDto) => wrap(<DeskItem item={i} now={NOW} />);
const ceoStatusRoute: [string, () => unknown] = ['GET /api/ceo/status', () => ceoStatus()];

const answered = deskItem({
  status: 'answered',
  answer: 'spaces',
  ceo: {
    actionId: U(41),
    agentName: 'Cora',
    reason: 'the ledger says spaces',
    confidence: 0.82,
    undoable: true,
    recommendation: null,
  },
});

describe('the desk: items the CEO answered', () => {
  it('says who answered, why and how sure, with an Undo for the Owner that posts and refreshes', async () => {
    const calls = stubApi('owner', [
      ceoStatusRoute,
      ['POST /api/ceo/actions/', () => ({ kind: 'inverse', message: 'The item is open again' })],
    ]);
    show(answered);
    const line = await screen.findByTestId('ceo-answered');
    expect(line).toHaveTextContent('Answered by Cora: the ledger says spaces (confidence 82%)');
    await userEvent.click(await within(line).findByRole('button', { name: 'Undo' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/undo'))?.url).toBe(`/api/ceo/actions/${U(41)}/undo`),
    );
    expect(await screen.findByText('The item is open again')).toBeInTheDocument();
  });

  it('has no Undo for someone who is not the Owner, or when it can no longer be undone', async () => {
    stubApi('admin', [ceoStatusRoute]);
    show(answered);
    const line = await screen.findByTestId('ceo-answered');
    await new Promise((r) => setTimeout(r, 30));
    expect(within(line).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('shows nothing for an item the CEO did not touch', () => {
    stubApi('owner', [ceoStatusRoute]);
    show(deskItem());
    expect(screen.queryByTestId('ceo-answered')).toBeNull();
    expect(screen.queryByTestId('ceo-recommendation')).toBeNull();
  });
});

const recommended = deskItem({
  ceo: {
    actionId: null,
    agentName: 'Cora',
    reason: null,
    confidence: null,
    undoable: false,
    recommendation: {
      actionId: U(42),
      option: 'o2',
      text: null,
      reason: 'the ledger prefers spaces',
      confidence: 0.7,
    },
  },
});

describe('the desk: a recommendation of the CEO', () => {
  it('shows what it recommends and why, preselects the option and accepts it in one click', async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    show(recommended);
    const block = await screen.findByTestId('ceo-recommendation');
    expect(block).toHaveTextContent('Cora recommends: spaces');
    expect(block).toHaveTextContent('the ledger prefers spaces');
    expect(block).toHaveTextContent('Confidence 70%');
    expect(screen.getByRole('radio', { name: /spaces/ })).toBeChecked();
    await userEvent.click(within(block).getByRole('button', { name: 'Accept recommendation' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url === `/api/desk/${U(50)}/answer`)?.body).toEqual({
        answer: 'spaces',
        optionId: 'o2',
        ledger: { scope: 'decision' },
      }),
    );
  });

  it('can be overridden: choosing another option answers with that one', async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    show(recommended);
    await userEvent.click(await screen.findByRole('radio', { name: /tabs/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/answer'))?.body).toMatchObject({ optionId: 'o1' }),
    );
  });

  it('offers a free-text recommendation too', async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    const r = recommended.ceo?.recommendation;
    show(
      deskItem({
        options: [],
        ceo: {
          ...(recommended.ceo as NonNullable<DeskItemDto['ceo']>),
          recommendation: { ...(r as NonNullable<typeof r>), option: null, text: 'Use the staging branch' },
        },
      }),
    );
    const block = await screen.findByTestId('ceo-recommendation');
    expect(block).toHaveTextContent('Cora recommends: Use the staging branch');
    await userEvent.click(within(block).getByRole('button', { name: 'Accept recommendation' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/answer'))?.body).toEqual({
        answer: 'Use the staging branch',
        ledger: { scope: 'decision' },
      }),
    );
  });

  it("labels the approval of a CEO recommendation 'Do it' and 'Not now'", async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    show(
      deskItem({
        kind: 'approval',
        subkind: 'ceo_recommendation',
        title: 'Hire a second tester',
        options: [],
        ceo: recommended.ceo as NonNullable<DeskItemDto['ceo']>,
      }),
    );
    expect(await screen.findByTestId('desk-kind')).toHaveTextContent('CEO recommendation');
    expect(screen.getByRole('button', { name: 'Not now' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Do it' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/resolve'))?.body).toEqual({ resolution: 'approved' }),
    );
  });
});

describe('the desk: Remember this for the CEO', () => {
  it('sends remember: true when the Owner ticks it', async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    show(deskItem());
    await userEvent.click(await screen.findByTestId('ceo-remember'));
    await userEvent.click(screen.getByRole('radio', { name: /spaces/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/answer'))?.body).toEqual({
        answer: 'spaces',
        optionId: 'o2',
        ledger: { scope: 'decision' },
        remember: true,
      }),
    );
  });

  it('does not send remember when it is not ticked', async () => {
    const calls = stubApi('owner', [ceoStatusRoute]);
    show(deskItem());
    await screen.findByTestId('ceo-remember');
    await userEvent.click(screen.getByRole('radio', { name: /spaces/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/answer'))).toBeDefined());
    expect(calls.find((c) => c.url.endsWith('/answer'))?.body).not.toHaveProperty('remember');
  });

  it('is only there for the Owner, and not when the organization has no CEO', async () => {
    stubApi('admin', [ceoStatusRoute]);
    show(deskItem());
    await screen.findByRole('form', { name: 'Answer' });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('ceo-remember')).toBeNull();
  });

  it('is hidden when the organization has no CEO', async () => {
    stubApi('owner', [
      ['GET /api/ceo/status', () => ceoStatus({ hired: false, state: 'none', agent: null })],
    ]);
    show(deskItem());
    await screen.findByRole('form', { name: 'Answer' });
    await waitFor(() => expect(screen.queryByTestId('ceo-remember')).toBeNull());
  });
});

describe('the desk: the CEO daily report', () => {
  const report = deskItem({
    kind: 'alert',
    subkind: 'ceo_report',
    title: 'Daily report from Cora',
    body: 'Two cards moved. One hire is recommended.',
    options: [],
    chatThreadId: U(80),
    ceoReport: {
      fallback: false,
      scores: [{ class: 'card.release', agreed: 6, total: 8 }],
      actions: [
        {
          id: U(41),
          class: 'card.release',
          mode: 'decided',
          status: 'done',
          subject: 'TOY-1',
          undoable: true,
        },
        {
          id: U(42),
          class: 'card.cancel',
          mode: 'recommended',
          status: 'recommended',
          subject: 'TOY-2',
          undoable: false,
        },
        {
          id: U(43),
          class: 'card.release',
          mode: 'decided',
          status: 'undone',
          subject: 'TOY-3',
          undoable: false,
        },
      ],
    },
  });

  it('shows the body, the last 24 hours with Undo for decided ones, the training scores and the chat link', async () => {
    const calls = stubApi('owner', [
      ceoStatusRoute,
      ['POST /api/ceo/actions/', () => ({ kind: 'inverse', message: 'TOY-1 is back in the queue' })],
    ]);
    show(report);
    expect(screen.getByText('Two cards moved. One hire is recommended.')).toBeInTheDocument();
    expect(screen.getByTestId('desk-kind')).toHaveTextContent('Daily report');
    const block = screen.getByTestId('ceo-report');
    expect(within(block).getByTestId('ceo-report-scores')).toHaveTextContent('agreed 6 of 8');
    const rows = within(block).getAllByTestId('ceo-report-action');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Release or re-queue a card: TOY-1');
    expect(rows[2]).toHaveTextContent('Undone');
    expect(screen.getByTestId('ba-chat-link')).toHaveTextContent('Discuss this with your CEO');
    expect(screen.getByTestId('ba-chat-link')).toHaveAttribute('href', `/ceo-chat/${U(80)}`);
    const undo = await within(rows[0] as HTMLElement).findByRole('button', { name: 'Undo' });
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    await userEvent.click(undo);
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(calls.some((c) => c.url === `/api/ceo/actions/${U(41)}/undo`)).toBe(true));
  });

  it('says nothing was decided for the owner when the section is empty', () => {
    stubApi('owner', [ceoStatusRoute]);
    show(report);
    expect(screen.getByTestId('ceo-report-decided')).toHaveTextContent('Decided for you');
    expect(screen.getByTestId('ceo-report-decided')).toHaveTextContent('decided nothing for you yesterday.');
  });

  it('lists what Ada did with links to the card, the DevOps request and the Desk item, the reason and Left for you', () => {
    stubApi('owner', [ceoStatusRoute]);
    const entry = (over: Record<string, unknown>) => ({
      key: String(over.key),
      kind: 'stuck' as const,
      at: '2026-10-13T08:00:00.000Z',
      saw: 'something',
      did: 'something done.',
      outcome: 'acted' as const,
      ...over,
    });
    show({
      ...report,
      ceoReport: {
        ...report.ceoReport!,
        operator: [
          entry({
            key: 'stuck:1',
            saw: 'TOY-1 had been claimed for over 2 hours with no activity',
            did: 'TOY-1 is back in the queue.',
            why: 'The card had no activity for 2 hours.',
            link: { kind: 'card', id: U(1), label: 'TOY-1' },
          }),
          entry({
            key: 'env:1',
            kind: 'environment',
            saw: 'an environment problem was reported: the test database cannot start',
            did: 'Sent it to DevOps (request 3f2a91c0).',
            link: { kind: 'devops', id: U(2), label: 'DevOps request 3f2a91c0' },
          }),
          entry({
            key: 'pin:1',
            kind: 'pin_lag',
            saw: 'a pin lags',
            did: 'Left it for you.',
            outcome: 'left_for_owner',
            why: 'your switch is set to Ask me',
            link: { kind: 'desk', id: U(3), label: 'Pin notice' },
          }),
          entry({ key: 'ci:1', kind: 'ci_red', link: { kind: 'ci', id: U(4), label: 'TOY CI' } }),
        ],
      },
    });
    const section = screen.getByTestId('ceo-report-operator');
    expect(section).toHaveTextContent('What I did (4)');
    const rows = within(section).getAllByTestId('ceo-report-operator-entry');
    expect(rows[0]).toHaveTextContent('Saw: TOY-1 had been claimed');
    expect(rows[0]).toHaveTextContent('Why: The card had no activity for 2 hours.');
    expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'TOY-1' })).toHaveAttribute(
      'href',
      '/cards/TOY-1',
    );
    expect(
      within(rows[1] as HTMLElement).getByRole('link', { name: 'DevOps request 3f2a91c0' }),
    ).toHaveAttribute('href', `/settings/computers?devopsRequest=${U(2)}`);
    expect(rows[2]).toHaveTextContent('Left for you');
    expect(within(rows[2] as HTMLElement).getByRole('link', { name: 'Pin notice' })).toHaveAttribute(
      'href',
      `/desk/${U(3)}`,
    );
    expect(rows[0]).not.toHaveTextContent('Left for you');
    expect(within(rows[3] as HTMLElement).queryByRole('link')).toBeNull();
    expect(rows[3]).toHaveTextContent('TOY CI');
  });

  it('says nothing needed Ada when the loop did nothing, and has no block on an older report', () => {
    stubApi('owner', [ceoStatusRoute]);
    const { unmount } = show({ ...report, ceoReport: { ...report.ceoReport!, operator: [] } });
    expect(screen.getByTestId('ceo-report-operator')).toHaveTextContent(
      'Nothing needed me since the last report.',
    );
    unmount();
    show(report);
    expect(screen.queryByTestId('ceo-report-operator')).toBeNull();
  });

  it('lists a decision with Correct this (recorded against the decision) and Show the change', async () => {
    const decisionId = U(70);
    const calls = stubApi('owner', [
      ceoStatusRoute,
      [
        'POST /api/ceo/corrections',
        () => ({ correctionId: U(80), memoryId: U(81), message: 'Noted', remedyResult: null }),
      ],
    ]);
    show({
      ...report,
      ceoReport: {
        ...report.ceoReport!,
        decidedForYou: [
          {
            decisionId,
            at: '2026-10-13T08:00:00.000Z',
            what: 'Cancelled TOY-9',
            why: 'It was a duplicate',
            basis: 'go_with_recommendations',
            level: 'hands_off',
            reversible: true,
            actionId: null,
            undoable: false,
            undone: false,
            corrected: false,
            subject: { kind: 'card', id: U(9), label: 'TOY-9', cardRef: 'TOY-9' },
            change: null,
            instead: [],
          },
        ],
      },
    });
    const section = screen.getByTestId('ceo-report-decided');
    expect(section).toHaveTextContent('Cancelled TOY-9');
    expect(section).toHaveTextContent('It was a duplicate');
    expect(section).toHaveTextContent('Go with your recommendations');
    expect(within(section).getByTestId(`report-decided-change-${decisionId}`)).toHaveAttribute(
      'href',
      '/cards/TOY-9',
    );
    await userEvent.click(await within(section).findByRole('button', { name: 'Correct this' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('What should I have done?'), 'Keep duplicates open');
    await userEvent.click(within(dialog).getByTestId('correct-submit'));
    await waitFor(() =>
      expect(calls.find((c) => c.url === '/api/ceo/corrections')?.body).toEqual({
        text: 'Keep duplicates open',
        makeRule: true,
        involvementDecisionId: decisionId,
        remedy: 'none',
      }),
    );
  });

  it('treats a CEO notice as an ordinary heads-up', () => {
    stubApi('owner', [ceoStatusRoute]);
    show(deskItem({ kind: 'alert', subkind: 'ceo_notice', title: 'Budget at 80%', options: [] }));
    expect(screen.getByTestId('desk-kind')).toHaveTextContent('CEO notice');
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeInTheDocument();
    expect(screen.queryByTestId('ceo-report')).toBeNull();
  });
});
