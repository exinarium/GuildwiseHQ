import { clonePolicy, DEFAULT_CEO_POLICY, involvementPreset } from '@aom/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ceoStatus, renderCeoPage, stubApi } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

type PutBody = { policy: typeof DEFAULT_CEO_POLICY; confirmDelegation?: boolean };
const putBody = (calls: Array<{ method: string; url: string; body: unknown }>): PutBody | undefined =>
  calls.find((c) => c.method === 'PUT' && c.url === '/api/ceo/policy')?.body as PutBody | undefined;

const policyRoute = (canEdit = true): [string, () => unknown] => [
  'GET /api/ceo/policy',
  () => ({ policy: clonePolicy(DEFAULT_CEO_POLICY), defaults: DEFAULT_CEO_POLICY, canEdit }),
];

describe('the CEO authority tab', () => {
  it('shows a decide / recommend / never radio per class, with the current mode checked', async () => {
    stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    const row = await screen.findByTestId('ceo-class-desk.answer_question');
    expect(within(row).getByRole('radio', { name: 'Answer agent questions: Decide' })).toBeChecked();
    expect(within(row).getByRole('radio', { name: 'Answer agent questions: Recommend' })).not.toBeChecked();
    expect(within(row).getByRole('radio', { name: 'Answer agent questions: Never' })).not.toBeChecked();
    const cancel = screen.getByTestId('ceo-class-card.cancel');
    expect(within(cancel).getByRole('radio', { name: 'Cancel a card: Recommend' })).toBeChecked();
    // hard-never matters are not listed at all
    expect(screen.queryByText(/billing/i)).toBeNull();
  });

  it('lists filing and approving documents with their defaults and notes, and saves a change', async () => {
    const calls = stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    const file = await screen.findByTestId('ceo-class-document.file');
    const fileName = "File a document in a project's knowledge (vault)";
    expect(within(file).getByRole('radio', { name: `${fileName}: Decide` })).toBeChecked();
    expect(file).toHaveTextContent('Documents Ada files wait for approval in Documents.');
    const approve = screen.getByTestId('ceo-class-document.approve');
    const approveName = 'Approve documents the team files';
    expect(within(approve).getByRole('radio', { name: `${approveName}: Recommend` })).toBeChecked();
    expect(within(approve).getByRole('radio', { name: `${approveName}: Decide` })).not.toBeChecked();
    expect(approve).toHaveTextContent(/Documents you upload are never touched/);
    await userEvent.click(within(approve).getByRole('radio', { name: `${approveName}: Decide` }));
    await userEvent.click(screen.getByTestId('ceo-policy-save'));
    await waitFor(() => expect(putBody(calls)?.policy.classes['document.approve']?.mode).toBe('decide'));
    expect(putBody(calls)?.policy.classes['document.file']?.mode).toBe('decide');
  });

  it('has no training lock: staffing rows are plain, editable rows', async () => {
    stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    const row = await screen.findByTestId('ceo-class-agent.hire');
    expect(within(row).getByRole('radio', { name: 'Hire an agent: Decide' })).toBeEnabled();
    expect(screen.queryByTestId('ceo-lock-agent.hire')).toBeNull();
    expect(screen.queryByText(/training/i)).toBeNull();
    expect(screen.queryByText(/Graduate on the Overview tab/)).toBeNull();
  });

  it('saves a changed mode and shows the new version', async () => {
    let version = 1;
    const calls = stubApi('owner', [
      ['GET /api/ceo/status', () => ceoStatus()],
      [
        'PUT /api/ceo/policy',
        (c) => {
          version = 2;
          const body = c.body as { policy: typeof DEFAULT_CEO_POLICY };
          return { policy: { ...body.policy, version }, defaults: DEFAULT_CEO_POLICY, canEdit: true };
        },
      ],
      [
        'GET /api/ceo/policy',
        () => ({
          policy: { ...clonePolicy(DEFAULT_CEO_POLICY), version },
          defaults: DEFAULT_CEO_POLICY,
          canEdit: true,
        }),
      ],
    ]);
    renderCeoPage('?tab=authority');
    const save = await screen.findByTestId('ceo-policy-save');
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: 'Cancel a card: Never' }));
    expect(save).toBeEnabled();
    await userEvent.click(save);
    await waitFor(() => {
      expect(putBody(calls)?.policy.classes['card.cancel']?.mode).toBe('never');
    });
    await waitFor(() => expect(screen.getByTestId('ceo-policy-version')).toHaveTextContent('version 2'));
  });

  it('shows the working-branch delegation as on by default, so the owner can take it back', async () => {
    stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    expect(
      await screen.findByRole('button', { name: /Take back: Choosing which branch a repository works on/ }),
    ).toBeInTheDocument();
  });

  it('delegating an owner-reserved matter names the risk and sends confirmDelegation', async () => {
    const calls = stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    await userEvent.click(await screen.findByRole('button', { name: 'Delegate: Production deploys' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('ceo-delegate-dialog')).toHaveTextContent('Production deploys');
    expect(within(dialog).getByTestId('ceo-delegate-dialog')).toHaveTextContent(/impossible to undo/);
    // nothing is sent before the confirmation
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delegate' }));
    await waitFor(() => {
      expect(putBody(calls)?.confirmDelegation).toBe(true);
      expect(putBody(calls)?.policy.delegated).toEqual(['working_branch', 'production_deploy']);
    });
  });

  it('lets the Owner map desk items, move the confidence slider and edit limits', async () => {
    const calls = stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    await userEvent.click(await screen.findByRole('radio', { name: 'Desk Any approval: Decide' }));
    const hires = screen.getByLabelText('Hires per day');
    await userEvent.clear(hires);
    await userEvent.type(hires, '4');
    await userEvent.click(screen.getByTestId('ceo-policy-save'));
    await waitFor(() => {
      expect(putBody(calls)?.policy.desk['approval:*']).toBe('decide');
      expect(putBody(calls)?.policy.limits.maxHiresPerDay).toBe(4);
    });
    expect(screen.getByTestId('ceo-min-confidence')).toHaveValue('0.75');
  });

  it('shows the allowed range for a per-subject limit outside 1 to 200, saves nothing, and saves 200', async () => {
    const calls = stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    const field = await screen.findByLabelText('Actions per subject per day');
    const save = screen.getByTestId('ceo-policy-save');
    expect(screen.getByText(/A subject is one card, agent, project/)).toBeInTheDocument();
    for (const bad of ['201', '0']) {
      await userEvent.clear(field);
      await userEvent.type(field, bad);
      expect(screen.getByText('1 to 200')).toBeInTheDocument();
      expect(field).toBeInvalid();
      expect(save).toBeDisabled();
    }
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await userEvent.clear(field);
    await userEvent.type(field, '200');
    expect(screen.queryByText('1 to 200')).toBeNull();
    await userEvent.click(save);
    await waitFor(() => expect(putBody(calls)?.policy.limits.maxActionsPerSubjectPerDay).toBe(200));
  });

  it('resets to the defaults after a confirmation', async () => {
    const calls = stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    await userEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.some((c) => c.url === '/api/ceo/policy/reset')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/ceo/policy/reset')).toBe(true));
  });

  it('with the default policy the reset dialog lists no delegations to restore', async () => {
    stubApi('owner', [['GET /api/ceo/status', () => ceoStatus()], policyRoute()]);
    renderCeoPage('?tab=authority');
    await userEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByTestId('ceo-reset-delegations')).toBeNull();
  });

  it('after a take-back, one reset confirmation names the working branch and shows the reset policy', async () => {
    let version = 1;
    const takenBack = () => ({ ...clonePolicy(DEFAULT_CEO_POLICY), delegated: [], version });
    const calls = stubApi('owner', [
      ['GET /api/ceo/status', () => ceoStatus()],
      [
        'POST /api/ceo/policy/reset',
        () => {
          version = 2;
          return {
            policy: { ...clonePolicy(DEFAULT_CEO_POLICY), version },
            defaults: DEFAULT_CEO_POLICY,
            canEdit: true,
          };
        },
      ],
      [
        'GET /api/ceo/policy',
        () => ({
          policy: version === 1 ? takenBack() : { ...clonePolicy(DEFAULT_CEO_POLICY), version },
          defaults: DEFAULT_CEO_POLICY,
          canEdit: true,
        }),
      ],
    ]);
    renderCeoPage('?tab=authority');
    const wb = 'Choosing which branch a repository works on';
    expect(await screen.findByRole('button', { name: new RegExp(`^Delegate: ${wb}`) })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    const dialog = await screen.findByRole('dialog');
    const list = within(dialog).getByTestId('ceo-reset-delegations');
    expect(list).toHaveTextContent(wb);
    expect(list).toHaveTextContent(/without asking you/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(screen.getByTestId('ceo-policy-version')).toHaveTextContent('version 2'));
    const resets = calls.filter((c) => c.method === 'POST' && c.url === '/api/ceo/policy/reset');
    expect(resets).toHaveLength(1);
    expect(resets[0]?.body).toEqual({ confirmDelegation: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await screen.findByRole('button', { name: new RegExp(`^Take back: ${wb}`) })).toBeInTheDocument();
  });

  it('is read only for an Admin: disabled radios, no Save, no Delegate', async () => {
    stubApi('admin', [['GET /api/ceo/status', () => ceoStatus({ isOwner: false })], policyRoute(false)]);
    renderCeoPage('?tab=authority');
    expect(await screen.findByTestId('ceo-authority-readonly')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Answer agent questions: Decide' })).toBeDisabled();
    expect(screen.queryByTestId('ceo-policy-save')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delegate/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).toBeNull();
    expect(screen.getByTestId('ceo-policy-version')).toHaveTextContent('Policy version 1');
  });

  describe('rows set by the involvement level', () => {
    const atLevel = (level: 'check_ins' | 'hands_off', version = 1) => ({
      policy: { ...clonePolicy(DEFAULT_CEO_POLICY), involvement: involvementPreset(level), version },
      defaults: DEFAULT_CEO_POLICY,
      canEdit: true,
    });
    const statusRoute: [string, () => unknown] = ['GET /api/ceo/status', () => ceoStatus()];

    it('shows the label, a link and disabled radios with the level value; other rows stay editable', async () => {
      stubApi('owner', [statusRoute, ['GET /api/ceo/policy', () => atLevel('check_ins')]]);
      renderCeoPage('?tab=authority');
      const cancel = await screen.findByTestId('ceo-class-card.cancel');
      expect(within(cancel).getByTestId('ceo-governed')).toHaveTextContent('Set by your involvement level');
      expect(within(cancel).getByRole('link', { name: /Go to the switch/ })).toHaveAttribute(
        'href',
        '/settings/ada',
      );
      expect(within(cancel).getByRole('radio', { name: 'Cancel a card: Decide' })).toBeChecked();
      expect(within(cancel).getByRole('radio', { name: 'Cancel a card: Decide' })).toBeDisabled();
      const other = screen.getByTestId('ceo-class-card.reprioritise');
      expect(within(other).queryByTestId('ceo-governed')).toBeNull();
      for (const radio of within(other).getAllByRole('radio')) expect(radio).toBeEnabled();
    });

    it('shows governed reserved and desk rows without Delegate or Take back', async () => {
      stubApi('owner', [statusRoute, ['GET /api/ceo/policy', () => atLevel('check_ins')]]);
      renderCeoPage('?tab=authority');
      const reserved = await screen.findByTestId('ceo-reserved');
      expect(within(reserved).getAllByTestId('ceo-governed').length).toBeGreaterThan(0);
      expect(within(reserved).getAllByText('Delegated to the CEO').length).toBeGreaterThan(0);
      expect(screen.queryByRole('button', { name: /^Take back: Merging/ })).toBeNull();
      const desk = screen.getByTestId('ceo-desk-map');
      expect(within(desk).getAllByTestId('ceo-governed').length).toBeGreaterThan(0);
      for (const li of desk.querySelectorAll('li[data-governed="true"]'))
        for (const radio of within(li as HTMLElement).getAllByRole('radio')) expect(radio).toBeDisabled();
    });

    it('shows the governed rows of the new level once the policy refreshes', async () => {
      let level: 'check_ins' | 'hands_off' = 'check_ins';
      stubApi('owner', [
        statusRoute,
        ['GET /api/ceo/policy', () => atLevel(level, level === 'check_ins' ? 1 : 2)],
        [
          'PUT /api/ceo/policy',
          () => {
            level = 'hands_off';
            return atLevel('hands_off', 2);
          },
        ],
      ]);
      renderCeoPage('?tab=authority');
      const retire = await screen.findByTestId('ceo-class-agent.retire');
      expect(within(retire).getByRole('radio', { name: /Recommend/ })).toBeChecked();
      await userEvent.click(
        within(screen.getByTestId('ceo-class-card.reprioritise')).getByRole('radio', { name: /Never/ }),
      );
      await userEvent.click(screen.getByTestId('ceo-policy-save'));
      await waitFor(() =>
        expect(
          within(screen.getByTestId('ceo-class-agent.retire')).getByRole('radio', { name: /Decide/ }),
        ).toBeChecked(),
      );
      expect(
        within(screen.getByTestId('ceo-class-agent.retire')).getByTestId('ceo-governed'),
      ).toBeInTheDocument();
    });

    it('saves without the involvement block', async () => {
      const calls = stubApi('owner', [statusRoute, ['GET /api/ceo/policy', () => atLevel('check_ins')]]);
      renderCeoPage('?tab=authority');
      const row = await screen.findByTestId('ceo-class-card.reprioritise');
      await userEvent.click(within(row).getByRole('radio', { name: /Never/ }));
      await userEvent.click(screen.getByTestId('ceo-policy-save'));
      await waitFor(() => expect(putBody(calls)).toBeDefined());
      expect(putBody(calls)?.policy).not.toHaveProperty('involvement');
    });

    it('says in the reset dialog that governed rows keep the level value', async () => {
      stubApi('owner', [statusRoute, ['GET /api/ceo/policy', () => atLevel('check_ins')]]);
      renderCeoPage('?tab=authority');
      await userEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }));
      expect(await screen.findByRole('dialog')).toHaveTextContent("keep the level's value");
    });
  });
});
