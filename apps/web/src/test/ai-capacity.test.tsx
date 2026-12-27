import { aiPlanTableOf } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountCapacity, ChoosePlanLink, RunOutCard } from '../components/ai-capacity/AccountCapacity.tsx';
import { AiPlans } from '../pages/AiPlans.tsx';
import { keysForEvent } from '../ws/invalidate.ts';

const WS = '00000000-0000-4000-8000-000000000001';
const OTHER_WS = '00000000-0000-4000-8000-000000000002';
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const acct = (over: Record<string, unknown> = {}) => ({
  workstationId: WS,
  workstationName: 'Laptop',
  scope: 'claude-code',
  key: 'main',
  email: 'a@x.io',
  planId: 'claude_max_20x',
  planLabel: 'Claude Max 20x',
  planSource: 'detected',
  agentsAtOnce: 3,
  candidates: [],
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
  capacity = { org: { state: 'known', seats: 3, label: 'Claude' }, accounts: [acct()] };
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
    expect(await screen.findByText('Room for about 3 agents at once')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Based on your plan’s limits. When the plan runs out for the day, agents wait and you get a note; nothing is charged.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the API key row', async () => {
    capacity = {
      org: { state: 'known', seats: 4, label: 'An API key' },
      accounts: [acct({ planId: 'api_key', planLabel: 'An API key', agentsAtOnce: 4 })],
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
    capacity = { org: { state: 'known', seats: 3, label: 'Claude' }, accounts: [acct()] };
    expect(
      await screen.findByText('Room for about 3 agents at once', undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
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
    expect(await screen.findByText('Claude Max 20x')).toBeInTheDocument();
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
