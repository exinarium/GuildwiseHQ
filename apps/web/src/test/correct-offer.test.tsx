import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CorrectDialog as DeskCorrectDialog } from '../components/ceo/CeoDecisions.tsx';
import { CorrectButton, type CorrectTarget } from '../components/ceo/CorrectDialog.tsx';
import { deskItem, stubApi, U, wrap } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const offerOf = (over: Record<string, unknown> = {}) => ({
  kind: 'revert_card',
  label: 'Ask the team to revert it',
  detail: 'A revert card in TOY for TOY-1 (merge 1a2b3c4).',
  taken: null,
  ...over,
});
const created = {
  kind: 'revert_card',
  status: 'created',
  message: 'Revert card TOY-9 created for TOY-1 (merge 1a2b3c4).',
  card: { id: U(70), ref: 'TOY-9' },
};
const corrections = (compensation: unknown) =>
  [
    'POST /api/ceo/corrections',
    () => ({
      correctionId: U(80),
      memoryId: U(81),
      message: 'Noted: rule',
      remedyResult: null,
      compensation,
    }),
  ] as [string, () => unknown];

async function open(target: CorrectTarget = { actionId: U(41), label: 'Merge TOY-1' }) {
  wrap(<CorrectButton target={target} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Correct' }));
  const dialog = await screen.findByRole('dialog', { name: `Correct ${target.ceoName ?? 'Cora'}` });
  await user.type(within(dialog).getByLabelText('What should I have done?'), 'Ask me first');
  return { user, dialog };
}

describe('Correct this: the way back for a decision that cannot be undone', () => {
  it('shows no offer where the API has none, and sends no compensate', async () => {
    const calls = stubApi('owner', [
      ['GET /api/ceo/corrections/offer', () => ({ offer: null })],
      corrections(null),
    ]);
    const { user, dialog } = await open();
    expect(within(dialog).queryByTestId('correct-offer')).toBeNull();
    await user.click(within(dialog).getByTestId('correct-submit'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.url === '/api/ceo/corrections')?.body).toEqual({
        actionId: U(41),
        text: 'Ask me first',
        makeRule: true,
        remedy: 'none',
      }),
    );
  });

  it('shows the offer unticked: declining records the correction without compensate', async () => {
    const calls = stubApi('owner', [
      ['GET /api/ceo/corrections/offer', () => ({ offer: offerOf() })],
      corrections(null),
    ]);
    const { user, dialog } = await open();
    const box = await within(dialog).findByTestId('correct-offer-box');
    expect(box).not.toBeChecked();
    expect(within(dialog).getByText('Ask the team to revert it')).toBeInTheDocument();
    expect(within(dialog).getByText(/A revert card in TOY/)).toBeInTheDocument();
    expect(within(dialog).getByTestId('correct-cant-undo')).toBeInTheDocument();
    await user.click(within(dialog).getByTestId('correct-submit'));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === 'POST' && c.url === '/api/ceo/corrections')?.body,
      ).not.toHaveProperty('compensate'),
    );
  });

  it('names the CEO by the configured name in the words of a decision that cannot be undone', async () => {
    stubApi('owner', [['GET /api/ceo/corrections/offer', () => ({ offer: null })]]);
    const { dialog } = await open({
      actionId: U(41),
      label: 'Merge TOY-1',
      involvementDecisionId: U(42),
      irreversible: true,
      ceoName: 'Cora',
    });
    expect(within(dialog).getByTestId('correct-cant-undo')).toHaveTextContent(
      "This can't be undone. Tell Cora what you would have done; Cora will do that next time.",
    );
    expect(within(dialog).getByTestId('correct-will-remember')).toHaveTextContent(
      'Cora will remember: Ask me first',
    );
  });

  it('ticking sends compensate and the done view shows the card that was made', async () => {
    const calls = stubApi('owner', [
      ['GET /api/ceo/corrections/offer', () => ({ offer: offerOf() })],
      corrections(created),
    ]);
    const { user, dialog } = await open();
    await user.click(await within(dialog).findByTestId('correct-offer-box'));
    await user.click(within(dialog).getByTestId('correct-submit'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.url === '/api/ceo/corrections')?.body).toMatchObject({
        compensate: true,
        remedy: 'none',
      }),
    );
    const done = await within(dialog).findByTestId('correct-compensation');
    expect(done).toHaveTextContent('Revert card TOY-9 created');
    expect(within(done).getByRole('link', { name: 'TOY-9' })).toHaveAttribute('href', '/cards/TOY-9');
  });

  it('ticking switches Undo off, and a refused offer shows as a warning', async () => {
    stubApi('owner', [
      ['GET /api/ceo/corrections/offer', () => ({ offer: offerOf() })],
      corrections({ kind: 'revert_card', status: 'refused', message: 'Not done: project is archived' }),
    ]);
    const { user, dialog } = await open({ actionId: U(41), label: 'Merge TOY-1', undoLabel: 'x' } as never);
    // one way back at a time: Undo and the offer switch each other off
    await user.click(within(dialog).getByTestId('correct-undo'));
    expect(await within(dialog).findByTestId('correct-offer-box')).toBeDisabled();
    await user.click(within(dialog).getByTestId('correct-undo'));
    await user.click(within(dialog).getByTestId('correct-offer-box'));
    expect(within(dialog).getByTestId('correct-undo')).toBeDisabled();
    await user.click(within(dialog).getByTestId('correct-submit'));
    expect(await within(dialog).findByTestId('correct-compensation')).toHaveTextContent(
      'Not done: project is archived',
    );
    expect(within(dialog).getByText('Noted: rule')).toBeInTheDocument();
  });

  it('shows what an earlier accept made instead of the tick box', async () => {
    stubApi('owner', [
      [
        'GET /api/ceo/corrections/offer',
        () => ({ offer: offerOf({ taken: { ...created, status: 'already' } }) }),
      ],
    ]);
    const { dialog } = await open();
    expect(await within(dialog).findByTestId('correct-offer-taken')).toHaveTextContent(
      'Already done: Revert card TOY-9',
    );
    expect(within(dialog).queryByTestId('correct-offer-box')).toBeNull();
  });
});

describe('Correct this decision (desk)', () => {
  const item = () =>
    deskItem({
      id: U(50),
      ceoDecision: {
        question: 'Retire Marlowe?',
        decision: 'Retired Marlowe',
        reason: 'idle',
        confidence: 0.9,
        ceoName: 'Ada',
        class: 'agent.retire',
        source: 'act',
        questionItemId: null,
      },
    } as never);

  it('offers hire again, sends compensate and keeps the result on screen', async () => {
    const hired = {
      kind: 'hire_again',
      status: 'created',
      message: 'Quill was hired in place of Marlowe: a senior builder.',
      agent: { id: U(71), name: 'Quill' },
    };
    const calls = stubApi('owner', [
      [
        'GET /api/ceo/corrections/offer?deskItemId',
        () => ({
          offer: offerOf({
            kind: 'hire_again',
            label: 'Hire again',
            detail: 'A new senior builder on Laptop.',
          }),
        }),
      ],
      ['POST /api/desk/', () => ({ item: item(), applied: null, compensation: hired })],
    ]);
    wrap(<DeskCorrectDialog item={item()} open onOpenChange={() => {}} />);
    const user = userEvent.setup();
    await user.type(await screen.findByTestId('ceo-correct-text'), 'Keep him');
    await user.click(await screen.findByTestId('ceo-correct-offer-box'));
    await user.click(screen.getByTestId('ceo-correct-submit'));
    await waitFor(() =>
      expect(calls.find((c) => c.url === `/api/desk/${U(50)}/ceo-decision/correct`)?.body).toMatchObject({
        correction: 'Keep him',
        compensate: true,
        applyNow: false,
      }),
    );
    const done = await screen.findByTestId('ceo-correct-compensation');
    expect(done).toHaveTextContent('Quill was hired');
    expect(within(done).getByRole('link', { name: 'Quill' })).toHaveAttribute('href', '/agents');
  });

  it('declined: closes as before with no compensate', async () => {
    const calls = stubApi('owner', [
      ['GET /api/ceo/corrections/offer?deskItemId', () => ({ offer: offerOf() })],
      ['POST /api/desk/', () => ({ item: item(), applied: null, compensation: null })],
    ]);
    const onOpenChange = vi.fn();
    wrap(<DeskCorrectDialog item={item()} open onOpenChange={onOpenChange} />);
    const user = userEvent.setup();
    await user.type(await screen.findByTestId('ceo-correct-text'), 'Keep him');
    await screen.findByTestId('ceo-correct-offer-box');
    await user.click(screen.getByTestId('ceo-correct-submit'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(calls.find((c) => c.method === 'POST')?.body).not.toHaveProperty('compensate');
  });
});
