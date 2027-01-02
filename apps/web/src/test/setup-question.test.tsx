import {
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  type BootstrapStepDto,
  type DeskItemDto,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapStepList } from '../components/bootstrap/BootstrapStepList.tsx';
import {
  approveAllTargets,
  needsListItemIds,
  SetupNeedsList,
} from '../components/bootstrap/SetupNeedsList.tsx';
import { setupAnswerKind } from '../components/desk/SetupAnswerControls.tsx';

const ID = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const ITEM = '0b6f7a52-3d7e-4f0f-9a57-6b1f3e2a9c11';
const step = (key: BootstrapStepDto['key'], over: Partial<BootstrapStepDto> = {}): BootstrapStepDto => ({
  key,
  position: BOOTSTRAP_STEPS.indexOf(key) + 1,
  state: 'waiting',
  attempt: 1,
  title: `title ${key}`,
  subtitle: `sub ${key}`,
  mono: false,
  notApplicable: false,
  canRetry: false,
  canSkip: false,
  updatedAt: new Date(0).toISOString(),
  ...over,
});
const toolItem = (over: Partial<DeskItemDto> = {}, data: Record<string, unknown> = {}): DeskItemDto =>
  ({
    id: ITEM,
    kind: 'tool',
    subkind: 'on_list',
    status: 'open',
    title: 'Install Node.js',
    body: '',
    canAnswer: true,
    levelText: 'Routine',
    data: {
      workstationId: ID,
      workstationName: "Pieter's Mac",
      toolId: 'node',
      toolLabel: 'Node.js',
      toolVersion: '22.23.5',
      ...data,
    },
    ...over,
  }) as unknown as DeskItemDto;
const job = (item: DeskItemDto, over: Partial<BootstrapJobDto> = {}): BootstrapJobDto => ({
  id: ID,
  orgId: ID,
  projectId: ID,
  projectKey: 'SALON',
  projectName: 'Salon',
  state: 'running',
  startedAt: new Date(0).toISOString(),
  doneCount: 2,
  computer: "Pieter's Mac",
  steps: BOOTSTRAP_STEPS.map((k) =>
    step(
      k,
      k === 'tools' ? { state: 'running', questionIds: [item.id], needsYou: { kind: 'desk', count: 1 } } : {},
    ),
  ),
  questions: [item],
  ...over,
});

const fetchMock = vi.fn();
const mount = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
beforeEach(() => {
  fetchMock
    .mockReset()
    .mockImplementation(
      async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('a setup question in its step row', () => {
  it('shows what is asked, why, the computer and Approve / Not now, instead of the Desk link', () => {
    const item = toolItem();
    mount(<BootstrapStepList job={job(item)} />);
    const row = screen.getByTestId('bootstrap-step-tools');
    const q = within(row).getByTestId('bootstrap-question');
    expect(within(q).getByRole('heading', { name: "Install Node.js 22.23.5 on Pieter's Mac?" })).toBeTruthy();
    expect(q.textContent).toContain('The setup needs Node.js to make and run your app.');
    expect(within(q).getByTestId('bootstrap-question-computer').textContent).toContain("On Pieter's Mac");
    expect(within(q).getByTestId('setup-question-approve')).toBeTruthy();
    expect(within(q).getByTestId('setup-question-not-now')).toBeTruthy();
    expect(within(row).queryByText(BOOTSTRAP_WORDS.openDesk)).toBeNull();
  });

  it('approves through the Desk route of the same item', async () => {
    const item = toolItem();
    mount(<BootstrapStepList job={job(item)} />);
    await userEvent.click(screen.getByTestId('setup-question-approve'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u) === `/api/desk/${ITEM}/resolve`)).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([u]) => String(u) === `/api/desk/${ITEM}/resolve`)!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ resolution: 'approved' });
  });

  it('Not now says what will not work first, and sends the refusal only after the second press', async () => {
    const item = toolItem();
    mount(<BootstrapStepList job={job(item)} />);
    await userEvent.click(screen.getByTestId('setup-question-not-now'));
    expect(screen.getByTestId('setup-question-refuse').textContent).toContain(
      BOOTSTRAP_WORDS.refusedToolOptional('Node.js'),
    );
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/resolve'))).toBe(false);
    await userEvent.click(screen.getByTestId('setup-question-refuse-confirm'));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => String(u) === `/api/desk/${ITEM}/resolve`);
      expect(call).toBeDefined();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({ resolution: 'rejected' });
    });
  });

  it('Not now to a tool the starter needs says the setup stops there, not the optional sentence', async () => {
    const item = toolItem();
    mount(<BootstrapStepList job={job(item, { toolsNeededBy: 'Next.js' })} />);
    await userEvent.click(screen.getByTestId('setup-question-not-now'));
    const confirm = screen.getByTestId('setup-question-refuse').textContent;
    expect(confirm).toContain(BOOTSTRAP_WORDS.refusedToolRequired('Node.js', 'Next.js'));
    expect(confirm).not.toContain(BOOTSTRAP_WORDS.refusedToolOptional('Node.js'));
  });

  it('Not now to a tool the test copy waits on keeps the optional sentence, also when the starter needs the tool', async () => {
    const item = toolItem();
    const j = job(item, { toolsNeededBy: 'Next.js' });
    j.steps = j.steps.map((s) =>
      s.key === 'tools'
        ? { ...s, state: 'done', questionIds: undefined, needsYou: undefined }
        : s.key === 'testcopy'
          ? { ...s, state: 'running', questionIds: [item.id], needsYou: { kind: 'desk', count: 1 } }
          : s,
    );
    mount(<BootstrapStepList job={j} />);
    const row = screen.getByTestId('bootstrap-step-testcopy');
    await userEvent.click(within(row).getByTestId('setup-question-not-now'));
    const confirm = screen.getByTestId('setup-question-refuse').textContent;
    expect(confirm).toContain(BOOTSTRAP_WORDS.refusedToolOptional('Node.js'));
    expect(confirm).not.toContain(BOOTSTRAP_WORDS.refusedToolRequired('Node.js', 'Next.js'));
  });

  it('a failed test copy with its open tool question keeps the optional sentence on a starter project', async () => {
    const item = toolItem();
    const j = job(item, { toolsNeededBy: 'Next.js' });
    j.steps = j.steps.map((s) =>
      s.key === 'tools'
        ? { ...s, state: 'done', questionIds: undefined, needsYou: undefined }
        : s.key === 'testcopy'
          ? {
              ...s,
              state: 'failed',
              canRetry: true,
              error: {
                code: 'start_failed',
                title: 'The test copy did not start.',
                body: '',
                deskItemId: item.id,
              },
            }
          : s,
    );
    mount(<BootstrapStepList job={j} />);
    const row = screen.getByTestId('bootstrap-step-testcopy');
    await userEvent.click(within(row).getByTestId('setup-question-not-now'));
    const confirm = screen.getByTestId('setup-question-refuse').textContent;
    expect(confirm).toContain(BOOTSTRAP_WORDS.refusedToolOptional('Node.js'));
    expect(confirm).not.toContain(BOOTSTRAP_WORDS.refusedToolRequired('Node.js', 'Next.js'));
  });

  it('a refused tool the starter needs shows the stop sentence with Ask again', () => {
    const item = toolItem();
    const body = BOOTSTRAP_WORDS.refusedToolRequired('Node.js', 'Next.js');
    const j = job(item, { questions: [], toolsNeededBy: 'Next.js' });
    j.steps = j.steps.map((s) =>
      s.key === 'tools'
        ? {
            ...s,
            state: 'failed',
            canRetry: true,
            canSkip: true,
            needsYou: undefined,
            questionIds: [],
            error: { code: 'tools_declined', title: 'The Node.js was declined.', body },
          }
        : s,
    );
    mount(<BootstrapStepList job={j} />);
    const row = screen.getByTestId('bootstrap-step-tools');
    expect(row.textContent).toContain(body);
    expect(within(row).getByTestId('bootstrap-retry-tools').textContent).toContain(BOOTSTRAP_WORDS.askAgain);
  });

  it('a question only the computer can answer says what to open there', () => {
    const item = toolItem({}, { needsPasskey: true });
    mount(<BootstrapStepList job={job(item)} />);
    expect(screen.getByTestId('setup-question-on-computer').textContent).toBe(
      BOOTSTRAP_WORDS.onComputerOnly("Pieter's Mac"),
    );
    expect(screen.queryByTestId('setup-question-approve')).toBeNull();
  });

  it('a viewer who may not answer gets the same refusal as on the Desk: no buttons', () => {
    const item = toolItem({ canAnswer: false });
    mount(<BootstrapStepList job={job(item)} />);
    expect(screen.getByTestId('setup-question-read-only')).toBeTruthy();
    expect(screen.queryByTestId('setup-question-approve')).toBeNull();
  });

  it('a new question is announced and gets the focus', async () => {
    const item = toolItem();
    const first = job(item, {
      steps: BOOTSTRAP_STEPS.map((k) => step(k)),
      questions: [],
    });
    const view = mount(<BootstrapStepList job={first} />);
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <BootstrapStepList job={job(item)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-live').textContent).toContain(
        BOOTSTRAP_WORDS.questionAnnounce("Install Node.js 22.23.5 on Pieter's Mac?"),
      ),
    );
    expect(document.activeElement?.id).toBe(`setup-question-${ITEM}`);
  });

  it('keeps the Desk link when the question is not on the job (the viewer cannot see it)', () => {
    const item = toolItem();
    mount(<BootstrapStepList job={job(item, { questions: [] })} />);
    expect(screen.queryByTestId('bootstrap-question')).toBeNull();
    expect(screen.getByText(BOOTSTRAP_WORDS.openDesk)).toBeTruthy();
  });

  it('shows the progress line after a yes', () => {
    const item = toolItem();
    const j = job(item, { questions: [] });
    j.steps = j.steps.map((s) =>
      s.key === 'tools'
        ? { ...s, questionIds: [], needsYou: undefined, progress: "Installing Node.js on Pieter's Mac..." }
        : s,
    );
    mount(<BootstrapStepList job={j} />);
    expect(screen.getByTestId('bootstrap-progress-tools').textContent).toBe(
      "Installing Node.js on Pieter's Mac...",
    );
  });
});

describe('Before we start', () => {
  const lines = (item: DeskItemDto) => ({
    lines: [
      {
        key: 'tool:node',
        family: 'tool' as const,
        label: 'Node.js 22.23.5',
        why: 'needed',
        computer: "Pieter's Mac",
        state: 'question' as const,
        deskItemId: item.id,
      },
      {
        key: 'environment',
        family: 'environment' as const,
        label: 'Prepare Salon',
        why: BOOTSTRAP_WORDS.whyEnvironment,
        computer: "Pieter's Mac",
        state: 'later' as const,
        laterText: BOOTSTRAP_WORDS.laterEnvironment,
      },
    ],
  });

  it('lists every need with one Approve all for the routine lines, and the later environment line', async () => {
    const item = toolItem();
    const j = job(item, { upFront: lines(item) });
    mount(<SetupNeedsList job={j} />);
    expect(screen.getByRole('heading', { name: BOOTSTRAP_WORDS.upFrontTitle })).toBeTruthy();
    expect(screen.getByTestId('setup-need-environment').textContent).toContain(
      BOOTSTRAP_WORDS.laterEnvironment,
    );
    const all = screen.getByTestId('setup-needs-approve-all');
    expect(all.textContent).toBe(BOOTSTRAP_WORDS.approveAll(1));
    await userEvent.click(all);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u) === `/api/desk/${ITEM}/resolve`)).toBe(true),
    );
    // the row leaves the item to the list, so it shows once
    expect(needsListItemIds(j)).toEqual(new Set([ITEM]));
  });

  it('after Approve all, the passkey line comes next: it gets the focus and keeps its own answer right there', async () => {
    const routine = toolItem();
    const PASSKEY = '0b6f7a52-3d7e-4f0f-9a57-6b1f3e2a9c22';
    const passkey = toolItem({ id: PASSKEY, title: 'Install Go' }, { needsPasskey: true, toolLabel: 'Go' });
    const base = lines(routine).lines[0]!;
    const j = job(routine, {
      questions: [routine, passkey],
      upFront: {
        lines: [base, { ...base, key: 'tool:go', label: 'Go 1.25', deskItemId: PASSKEY }],
      },
    });
    mount(<SetupNeedsList job={j} />);
    expect(screen.getByTestId('setup-needs-approve-all').textContent).toBe(BOOTSTRAP_WORDS.approveAll(1));
    expect(screen.getByText(BOOTSTRAP_WORDS.passkeyMore(1))).toBeTruthy();
    const goLine = screen.getByTestId('setup-need-tool:go');
    // its own line says where it is answered, with its own Not now
    expect(within(goLine).getByTestId('setup-question-on-computer')).toBeTruthy();
    expect(within(goLine).getByTestId('setup-question-not-now')).toBeTruthy();
    await userEvent.click(screen.getByTestId('setup-needs-approve-all'));
    await waitFor(() => expect(document.activeElement?.id).toBe(`setup-question-${PASSKEY}`));
    const resolved = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.endsWith('/resolve'));
    expect(resolved).toEqual([`/api/desk/${ITEM}/resolve`]);
  });

  it('Not now on a line the starter needs says the setup stops there; without a starter only the test copy is left out', async () => {
    const item = toolItem();
    const view = mount(
      <SetupNeedsList job={job(item, { upFront: lines(item), toolsNeededBy: 'Next.js' })} />,
    );
    await userEvent.click(
      within(screen.getByTestId('setup-need-tool:node')).getByTestId('setup-question-not-now'),
    );
    expect(screen.getByTestId('setup-question-refuse').textContent).toContain(
      BOOTSTRAP_WORDS.refusedToolRequired('Node.js 22.23.5', 'Next.js'),
    );
    view.unmount();
    mount(<SetupNeedsList job={job(item, { upFront: lines(item) })} />);
    await userEvent.click(
      within(screen.getByTestId('setup-need-tool:node')).getByTestId('setup-question-not-now'),
    );
    expect(screen.getByTestId('setup-question-refuse').textContent).toContain(
      BOOTSTRAP_WORDS.refusedToolOptional('Node.js 22.23.5'),
    );
  });

  it('Approve all never answers a passkey or computer-only line by itself', () => {
    const passkey = toolItem({}, { needsPasskey: true });
    expect(setupAnswerKind(passkey)).toBe('computer');
    expect(approveAllTargets(lines(passkey).lines, [passkey])).toEqual([]);
  });
});
