import { aiPlanTableOf } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountCapacity,
  ChoosePlanLink,
  ComputerPlans,
  RunOutCard,
} from '../components/ai-capacity/AccountCapacity.tsx';
import { CHECK_ANSWER_TIMEOUT_MS } from '../lib/useAnswerWait.ts';
import { AiPlans } from '../pages/AiPlans.tsx';
import { keysForEvent } from '../ws/invalidate.ts';

const WS = '00000000-0000-4000-8000-000000000001';
const OTHER_WS = '00000000-0000-4000-8000-000000000002';
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const CLAUDE_ROWS = ['claude_pro', 'claude_max_5x', 'claude_max_20x', 'claude_team', 'claude_enterprise'];
const acct = (over: Record<string, unknown> = {}) => ({
  workstationId: WS,
  workstationName: 'Laptop',
  scope: 'claude-code',
  key: 'main',
  email: 'a@x.io',
  planId: 'claude_max_20x',
  planLabel: 'Ultra (Max 20x)',
  planSource: 'detected',
  agentsAtOnce: 10,
  candidates: [],
  options: CLAUDE_ROWS,
  usage: 'ok',
  ...over,
});
let capacity: unknown;
let capacityStatus = 200;
const fetchMock = vi.fn();

const wrap = (ui: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

beforeEach(() => {
  capacity = { org: { state: 'known', seats: 10, label: 'Claude' }, accounts: [acct()] };
  capacityStatus = 200;
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0];
    if (path === '/api/ai-capacity')
      return capacityStatus === 200 ? json(capacity) : json({ error: { code: 'x', message: 'no' } }, 500);
    if (path === '/api/ai-plans') return json(aiPlanTableOf({}).map(({ overridden: _o, ...r }) => r));
    if (path === `/api/workstations/${WS}/ai-plan` && init?.method === 'PUT')
      return new Response(null, { status: 204 });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('AccountCapacity', () => {
  it('shows the number of a known plan with the fr-14 words', async () => {
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByText('Room for about 10 agents at once')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Based on your plan’s limits. When the plan runs out for the day, agents wait and you get a note; nothing is charged.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the API key row', async () => {
    capacity = {
      org: { state: 'known', seats: 4, label: 'An API key' },
      accounts: [acct({ planId: 'api_key', planLabel: 'An API key', agentsAtOnce: 4, options: [] })],
    };
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByText('An API key · 4 agents at once')).toBeInTheDocument();
  });

  it('asks for the plan when it cannot be read, and saves the choice', async () => {
    capacity = {
      org: { state: 'unknown' },
      accounts: [
        acct({
          planId: null,
          planLabel: undefined,
          planSource: null,
          agentsAtOnce: null,
          candidates: ['claude_pro', 'claude_max_5x'],
          options: ['claude_pro', 'claude_max_5x'],
        }),
      ],
    };
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByText('Which Claude plan is this?')).toBeInTheDocument();
    expect(
      screen.getByText('Guildwise could not read the plan of a@x.io. Choose it so the number is right.'),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByLabelText('Claude Pro · 3 agents at once'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const put = fetchMock.mock.calls.find(([, i]) => (i as RequestInit)?.method === 'PUT');
    expect(JSON.parse(String((put?.[1] as RequestInit | undefined)?.body))).toEqual({
      scope: 'claude-code',
      account: 'main',
      planId: 'claude_pro',
    });
  });

  it('leaves the waiting state by itself once the computer reports the account', async () => {
    capacity = { org: { state: 'unknown' }, accounts: [] };
    const view = wrap(<AccountCapacity scope="claude-code" workstationId={WS} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/ai-capacity', expect.anything()));
    expect(view.container.querySelector('[data-testid="account-capacity"]')).toBeNull();
    capacity = { org: { state: 'known', seats: 10, label: 'Claude' }, accounts: [acct()] };
    expect(
      await screen.findByText('Room for about 10 agents at once', undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it('waits with the Checking indicator; after the time-out says so, Try again asks again, a late report still shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      capacity = { org: { state: 'unknown' }, accounts: [] };
      wrap(<AccountCapacity scope="claude-code" workstationId={WS} />);
      const wait = await screen.findByTestId('account-capacity-status');
      expect(wait).toHaveAttribute('role', 'status');
      expect(wait).toHaveTextContent('Checking…');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS);
      });
      expect(wait).toHaveTextContent('The computer has not answered yet.');
      const before = fetchMock.mock.calls.filter(([u]) => String(u) === '/api/ai-capacity').length;
      await userEvent
        .setup({ advanceTimers: vi.advanceTimersByTime })
        .click(screen.getByRole('button', { name: 'Try again' }));
      expect(wait).toHaveTextContent('Checking…');
      await waitFor(() =>
        expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/ai-capacity').length).toBeGreaterThan(
          before,
        ),
      );
      capacity = { org: { state: 'known', seats: 10, label: 'Claude' }, accounts: [acct()] };
      expect(
        await screen.findByText('Room for about 10 agents at once', undefined, { timeout: 4000 }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches the account on the computer it was signed in on', async () => {
    capacity = {
      org: { state: 'known', seats: 3, label: 'Claude' },
      accounts: [acct({ workstationId: OTHER_WS })],
    };
    const view = wrap(<AccountCapacity scope="claude-code" workstationId={WS} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(view.container.querySelector('[data-testid="account-capacity"]')).toBeNull();
  });

  it('shows the failed state with Try again', async () => {
    capacityStatus = 500;
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByText('The AI plan could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('RunOutCard and ChoosePlanLink', () => {
  it('explains what happens when the plan runs out', () => {
    wrap(<RunOutCard />);
    expect(screen.getByText('When the plan runs out')).toBeInTheDocument();
    expect(screen.getByText('Wait until it resets')).toBeInTheDocument();
    expect(screen.getByText('Agents pause, you get one note. Nothing is charged.')).toBeInTheDocument();
    expect(screen.queryByText(/API key/)).toBeNull();
  });

  it('links to the plan choice only when the viewer has a plan to choose', async () => {
    wrap(<ChoosePlanLink />);
    await screen.findByText((_t, el) => el?.tagName === 'BODY');
    expect(screen.queryByTestId('choose-plan')).toBeNull();
    capacity = {
      org: { state: 'unknown' },
      accounts: [acct({ candidates: ['claude_pro'], agentsAtOnce: null })],
    };
    wrap(<ChoosePlanLink />);
    expect(await screen.findByRole('link', { name: 'Choose your plan' })).toHaveAttribute(
      'href',
      '/integrations',
    );
  });
});

describe('AiPlans', () => {
  it('lists each provider with its plans, numbers and the rules line, and nothing about unattended use', async () => {
    wrap(<AiPlans />);
    expect(await screen.findByText('Ultra (Max 20x)')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What each plan allows' })).toBeInTheDocument();
    for (const name of ['Claude', 'ChatGPT', 'Gemini'])
      expect(
        screen.getByText(
          `Read the terms of ${name} before agents use a personal plan. They decide what is allowed, and they can change.`,
        ),
      ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Not written yet/);
    expect(document.body.textContent).not.toMatch(/unattended/i);
  });
});

describe('ai-capacity refresh', () => {
  it('refetches on workstation events (sign-ins and plan choices)', () => {
    expect(
      keysForEvent({ type: 'WorkstationRuntimesChanged', streamId: `workstation-${WS}`, projectId: null }),
    ).toContainEqual(['ai-capacity']);
  });
});

describe('ai-capacity refresh after a plan choice', () => {
  it('refetches when a plan is chosen with Change or cleared by a new sign-in', () => {
    expect(
      keysForEvent({ type: 'WorkstationAiPlanChosen', streamId: `workstation-${WS}`, projectId: null }),
    ).toContainEqual(['ai-capacity']);
  });
});

describe('Change the plan', () => {
  const puts = () => fetchMock.mock.calls.filter(([, i]) => (i as RequestInit | undefined)?.method === 'PUT');
  // The server answers with the new plan once the choice is stored.
  const answerWith = (next: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0];
      if (path === `/api/workstations/${WS}/ai-plan` && init?.method === 'PUT') {
        capacity = {
          org: { state: 'known', seats: next.agentsAtOnce, label: 'Claude' },
          accounts: [acct(next)],
        };
        return new Response(null, { status: 204 });
      }
      if (path === '/api/ai-capacity') return json(capacity);
      if (path === '/api/ai-plans') return json(aiPlanTableOf({}).map(({ overridden: _o, ...r }) => r));
      return json({});
    });

  it('a detected plan: Change opens the picker at the plan, Save stores the choice and shows it', async () => {
    answerWith({ planId: 'claude_pro', planLabel: 'Claude Pro', planSource: 'chosen', agentsAtOnce: 3 });
    wrap(<ComputerPlans workstationId={WS} scope="claude-code" />);
    expect(await screen.findByTestId('account-plan-line')).toHaveTextContent(
      'Ultra (Max 20x) · 10 agents at once',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Change the plan of a@x.io' }));
    expect(screen.getByTestId('plan-picker')).toBeInTheDocument();
    expect(
      screen.getByText('Choose the plan of a@x.io. The number follows the plan you choose.'),
    ).toBeInTheDocument();
    expect(await screen.findByLabelText('Ultra (Max 20x) · 10 agents at once')).toBeChecked();
    expect(screen.getAllByRole('radio')).toHaveLength(5);
    await userEvent.click(screen.getByLabelText('Claude Pro · 3 agents at once'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByTestId('account-plan-line')).toHaveTextContent('Claude Pro · 3 agents at once');
    expect(JSON.parse(String((puts()[0]?.[1] as RequestInit | undefined)?.body))).toEqual({
      scope: 'claude-code',
      account: 'main',
      planId: 'claude_pro',
    });
    expect(screen.queryByTestId('plan-picker')).toBeNull();
  });

  it('a chosen plan: Change replaces it, and the sign-in done step shows the new number', async () => {
    capacity = {
      org: { state: 'known', seats: 3, label: 'Claude' },
      accounts: [
        acct({ planId: 'claude_pro', planLabel: 'Claude Pro', planSource: 'chosen', agentsAtOnce: 3 }),
      ],
    };
    answerWith({
      planId: 'claude_max_20x',
      planLabel: 'Ultra (Max 20x)',
      planSource: 'chosen',
      agentsAtOnce: 10,
    });
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByText('Room for about 3 agents at once')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('change-plan'));
    expect(await screen.findByLabelText('Claude Pro · 3 agents at once')).toBeChecked();
    await userEvent.click(screen.getByLabelText('Ultra (Max 20x) · 10 agents at once'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Room for about 10 agents at once')).toBeInTheDocument();
    expect(screen.getByTestId('account-plan-line')).toHaveTextContent('Ultra (Max 20x) · 10 agents at once');
    expect(puts()).toHaveLength(1);
  });

  it('Cancel closes the picker and stores nothing', async () => {
    wrap(<ComputerPlans workstationId={WS} scope="claude-code" />);
    await userEvent.click(await screen.findByTestId('change-plan'));
    await userEvent.click(await screen.findByLabelText('Claude Pro · 3 agents at once'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('plan-picker')).toBeNull();
    expect(screen.getByTestId('account-plan-line')).toHaveTextContent('Ultra (Max 20x) · 10 agents at once');
    expect(puts()).toHaveLength(0);
  });

  it('offers no Change when there is nothing to pick (an API key)', async () => {
    capacity = {
      org: { state: 'known', seats: 4, label: 'An API key' },
      accounts: [acct({ planId: 'api_key', planLabel: 'An API key', agentsAtOnce: 4, options: [] })],
    };
    wrap(<ComputerPlans workstationId={WS} scope="claude-code" />);
    expect(await screen.findByTestId('account-plan-line')).toBeInTheDocument();
    expect(screen.queryByTestId('change-plan')).toBeNull();
  });
});

describe('the estimate note', () => {
  it('says the number is an estimate and links to the computer’s shift limit', async () => {
    wrap(<AccountCapacity scope="claude-code" />);
    expect(await screen.findByTestId('estimate-note')).toHaveTextContent(
      'This number is an estimate from your plan, not a limit.',
    );
    expect(
      screen.getByRole('link', { name: 'Set how many agents this computer runs at once' }),
    ).toHaveAttribute('href', `/settings/computers?open=${WS}#computer-${WS}`);
  });

  it('shows once under a computer’s accounts', async () => {
    wrap(<ComputerPlans workstationId={WS} scope="claude-code" />);
    expect(await screen.findAllByTestId('shift-limit-link')).toHaveLength(1);
  });
});
