import type { DeployTargetDto, DeskItemDto, PhaseDeskBlock } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { type Call, deskItem, Fail, stubApi, U } from './ceo-fixtures.tsx';

// A failed refresh of the Desk keeps the last good list, the open item, what the owner typed and an open dialog on
// screen, with the error above them; a 401 (session ended) and a failed first load show the error as before.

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
const clients: QueryClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.cancelQueries();
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
});

const question = (n: number, over: Partial<DeskItemDto> = {}) =>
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
  counts: { open: items.length, waiting: items.length, fyi: 0, blocking: 0, urgent: 0, snoozed: 1 },
});

type Server = { open: DeskItemDto[] | Fail; snoozed?: DeskItemDto[] | Fail };

const targets: DeployTargetDto[] = [
  {
    id: U(1),
    projectId: U(9),
    name: 'local',
    kind: 'local_docker',
    workstationId: null,
    workstationName: null,
    host: null,
    appUrl: 'http://localhost:4601',
    notes: '',
    createdAt: '2026-10-01T10:00:00.000Z',
  },
];

/** `state` is read on every request, so a test can change what the server answers before the next refresh. */
function show(path: string, state: Server) {
  const answer = (v: DeskItemDto[] | Fail | undefined) => (v instanceof Fail ? v : list(v ?? []));
  const calls = stubApi('owner', [
    [
      'GET /api/desk?',
      (c) =>
        c.url.includes('status=closed')
          ? list([])
          : c.url.includes('snoozed=true')
            ? answer(state.snoozed)
            : answer(state.open),
    ],
    ['GET /api/projects/', (c) => (c.url.includes('/deploy-targets') ? { targets } : [])],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/desk" element={<Desk />} />
            <Route path="/desk/:id" element={<Desk />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  /** One background refresh of the Desk, as the socket or the focus would start it. */
  const refresh = () => act(() => qc.refetchQueries({ queryKey: ['desk'] }));
  return { calls, refresh };
}

const posted = (calls: Call[], url: string) => calls.find((c) => c.method !== 'GET' && c.url === url);

describe('Desk: a failed refresh keeps the open item and what the owner typed', () => {
  it.each([
    [500, new Fail(500, 'boom', 'internal')],
    [403, new Fail(403, 'no access', 'forbidden')],
  ])(
    'a %i refresh leaves the list, the item and the typed answer, with the error above; the next good refresh clears it and the answer is sent',
    async (_status, fail) => {
      const user = userEvent.setup();
      const state: Server = { open: [question(1), question(2)] };
      const { calls, refresh } = show(`/desk/${U(2)}`, state);
      const item = await screen.findByTestId(`desk-item-${U(2)}`);
      await user.type(within(item).getByLabelText(/^Note/), 'Use the blue one');

      state.open = fail;
      await refresh();
      expect(await screen.findByRole('alert')).toHaveTextContent(fail.message);
      expect(screen.getByTestId('desk-list')).toBeInTheDocument();
      expect(screen.getByTestId(`desk-card-${U(1)}`)).toBeInTheDocument();
      // the same element: not remounted
      expect(screen.getByTestId(`desk-item-${U(2)}`)).toBe(item);
      expect(within(item).getByLabelText(/^Note/)).toHaveValue('Use the blue one');
      // the error is above the list
      expect(
        screen.getByRole('alert').compareDocumentPosition(screen.getByTestId('desk-list')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      state.open = [question(1), question(2)];
      await refresh();
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByTestId(`desk-item-${U(2)}`)).toBe(item);
      expect(within(item).getByLabelText(/^Note/)).toHaveValue('Use the blue one');

      await user.click(within(item).getByRole('button', { name: 'Answer' }));
      await waitFor(() => expect(posted(calls, `/api/desk/${U(2)}/answer`)).toBeDefined());
      expect(posted(calls, `/api/desk/${U(2)}/answer`)?.body).toMatchObject({ answer: 'Use the blue one' });
    },
  );

  it('on a phone the open item and its typed answer stay, with the error above them', async () => {
    setMobile(true);
    const user = userEvent.setup();
    const state: Server = { open: [question(1), question(2)] };
    const { refresh } = show('/desk', state);
    await user.click(await screen.findByTestId(`desk-card-${U(2)}`));
    const item = await screen.findByTestId(`desk-item-${U(2)}`);
    await user.type(within(item).getByLabelText(/^Note/), 'From the train');

    state.open = new Fail(500, 'boom', 'internal');
    await refresh();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('boom');
    expect(screen.getByTestId(`desk-item-${U(2)}`)).toBe(item);
    expect(within(item).getByLabelText(/^Note/)).toHaveValue('From the train');
    expect(alert.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    state.open = [question(1), question(2)];
    await refresh();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId(`desk-item-${U(2)}`)).toBe(item);
    expect(within(item).getByLabelText(/^Note/)).toHaveValue('From the train');
  });

  it('a 401 refresh shows the error with no list, as before', async () => {
    const user = userEvent.setup();
    const state: Server = { open: [question(1)] };
    const { refresh } = show(`/desk/${U(1)}`, state);
    const item = await screen.findByTestId(`desk-item-${U(1)}`);
    await user.type(within(item).getByLabelText(/^Note/), 'x');

    state.open = new Fail(401, 'Not signed in', 'unauthenticated');
    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent('Not signed in');
    expect(screen.queryByTestId('desk-list')).toBeNull();
    expect(screen.queryByTestId(`desk-item-${U(1)}`)).toBeNull();
    expect(screen.queryByTestId('desk-empty')).toBeNull();
  });

  it('a failed first load shows the error and no list', async () => {
    show('/desk', { open: new Fail(500, 'boom', 'internal') });
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.queryByTestId('desk-list')).toBeNull();
    expect(screen.queryByTestId('desk-empty')).toBeNull();
  });

  it('the snoozed view keeps its last good list under the error', async () => {
    const snoozed = question(5, { title: 'Snoozed one' });
    const state: Server = { open: [question(1)], snoozed: [snoozed] };
    const { refresh } = show('/desk?filter=snoozed', state);
    expect(await screen.findByTestId(`desk-snoozed-${U(5)}`)).toBeInTheDocument();

    state.snoozed = new Fail(500, 'boom', 'internal');
    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.getByTestId(`desk-snoozed-${U(5)}`)).toBeInTheDocument();

    state.snoozed = [snoozed];
    await refresh();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId(`desk-snoozed-${U(5)}`)).toBeInTheDocument();
  });
});

const followup = (over: Partial<PhaseDeskBlock['followups'][number]>) => ({
  id: U(20),
  position: 1,
  kind: 'deploy' as const,
  label: 'Deploy to local',
  targetId: U(1),
  targetName: 'local',
  platform: null,
  instruction: '',
  note: '',
  status: 'pending' as const,
  delegate: null,
  brief: null,
  devopsRequests: [],
  regressionCards: [],
  resultSummary: null,
  evidence: {},
  startedAt: null,
  finishedAt: null,
  ...over,
});
const block = (): PhaseDeskBlock =>
  ({
    phaseId: U(60),
    ref: 'TOY-P2',
    name: 'Autosave',
    status: 'awaiting_approval',
    projectKey: 'TOY',
    members: [],
    followups: [
      followup({}),
      followup({
        id: U(21),
        position: 2,
        kind: 'regression',
        label: 'Regression run (web)',
        targetId: null,
        targetName: null,
        platform: 'web',
      }),
    ],
    cardOutcomes: [],
    outstanding: [],
    report: 'All good',
    resultsReport: null,
    canEditFollowups: true,
  }) as PhaseDeskBlock;
const phaseItem = () =>
  deskItem({
    id: U(70),
    kind: 'approval',
    subkind: 'phase_done',
    title: 'TOY-P2 Autosave is done: approve 2 follow-ups?',
    attention: 'waiting',
    projectId: U(9),
    phase: block(),
  });

describe("Desk: a failed refresh keeps the open 'Edit follow-ups' dialog", () => {
  it('stays open with the changed values through a 500, a 403 and the next good refresh; saving then works', async () => {
    const user = userEvent.setup();
    const state: Server = { open: [phaseItem()] };
    const { calls, refresh } = show(`/desk/${U(70)}`, state);
    await user.click(await screen.findByTestId('phase-edit-followups'));
    const dialog = await screen.findByTestId('edit-followups-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Remove follow-up 2' }));
    await user.click(within(dialog).getByTestId('add-custom'));
    await user.type(within(dialog).getByLabelText('Instruction'), 'Write the release notes');

    const stillOpen = () => {
      const d = screen.getByTestId('edit-followups-dialog');
      expect(d).toBe(dialog);
      expect(within(d).getByLabelText('Instruction')).toHaveValue('Write the release notes');
      expect(within(d).queryByText('Regression run (web)')).toBeNull();
    };
    // the modal dialog hides the page behind it from the accessibility tree, so the alert is found with hidden
    for (const fail of [new Fail(500, 'boom', 'internal'), new Fail(403, 'no access', 'forbidden')]) {
      state.open = fail;
      await refresh();
      expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(fail.message);
      stillOpen();
    }
    state.open = [phaseItem()];
    await refresh();
    await waitFor(() => expect(screen.queryByRole('alert', { hidden: true })).toBeNull());
    stillOpen();

    await user.click(within(dialog).getByTestId('save-followups'));
    await waitFor(() => expect(posted(calls, `/api/phases/${U(60)}/followups`)).toBeDefined());
    const put = posted(calls, `/api/phases/${U(60)}/followups`)?.body as { followups: unknown[] } | undefined;
    const sent = put?.followups ?? [];
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ id: U(20), kind: 'deploy' });
    expect(sent[1]).toMatchObject({ kind: 'custom', instruction: 'Write the release notes' });
  });
});
