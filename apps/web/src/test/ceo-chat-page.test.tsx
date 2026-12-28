import type { ChatDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCeoChat } from '../lib/openCeoChat.ts';
import { CeoChat } from '../pages/CeoChat.tsx';
import { initSocket } from '../ws/socket.ts';
import { ceoStatus, Fail, stubApi, U } from './ceo-fixtures.tsx';

// Let the query cache deliver what it has queued (it flushes in a timer) before the test environment is torn down:
// a late flush used to reach react-dom after `window` was gone ("window is not defined", an unhandled error).
afterEach(async () => {
  for (const c of clients.splice(0)) await c.cancelQueries();
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.unstubAllGlobals();
});
const clients: QueryClient[] = [];

const ceoChat = (n: number): ChatDto => ({
  threadId: U(n),
  title: 'Chat with Cora',
  agentId: U(70),
  agentName: 'Cora',
  agentRole: 'ceo',
  projectId: null,
  cardId: null,
  cardRef: null,
  workstationOnline: true,
  createdAt: '2026-10-03T10:00:00.000Z',
  lastMessageAt: null,
  archived: false,
  mine: true,
});

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}
const mount = (path: string) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/ceo-chat" element={<CeoChat />} />
          <Route path="/ceo-chat/:threadId" element={<CeoChat />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

/** Opens the chat with router state, plus a button that opens the same chat again with a new prefill. */
function PrefillAgain() {
  const nav = useNavigate();
  return (
    <button type="button" onClick={() => openCeoChat(nav, U(1), { prefill: 'second question' })}>
      prefill again
    </button>
  );
}
const mountWith = (entry: { pathname: string; state: unknown }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/ceo-chat/:threadId" element={<CeoChat />} />
        </Routes>
        <PrefillAgain />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const routes = (extra: Array<[string, () => unknown]> = []): Array<[string, () => unknown]> => [
  ...extra,
  ['GET /api/ceo/status', () => ceoStatus()],
  ['POST /api/ceo/chat/new', () => ({ threadId: U(2) })],
  ['POST /api/ceo/chat', () => ({ threadId: U(1) })],
  ['GET /api/chats', () => ({ chats: [ceoChat(1), ceoChat(2)] })],
  ['GET /api/ceo/chat/state', () => new Fail(404, 'none', 'not_found')],
  ['GET /api/threads', () => ({ threadId: U(1), kind: 'chat', hasMore: false, messages: [] })],
];

describe('CEO chat page', () => {
  it('opens the standing chat at /ceo-chat', async () => {
    stubApi('owner', routes() as never);
    mount('/ceo-chat');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/ceo-chat/${U(1)}`));
    expect(await screen.findByRole('heading', { name: /Chat with Cora/ })).toBeInTheDocument();
  });

  const withMessages = (n: number): ChatDto => ({ ...ceoChat(n), lastMessageAt: '2026-10-03T11:00:00.000Z' });

  it('New chat stays on the current chat when the server returns it (still empty)', async () => {
    const calls = stubApi('owner', routes([['POST /api/ceo/chat/new', () => ({ threadId: U(1) })]]) as never);
    const user = userEvent.setup();
    mount(`/ceo-chat/${U(1)}`);
    await user.click(await screen.findByTestId('ceo-chat-new'));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/ceo/chat/new')).toBe(true));
    expect(screen.getByTestId('where')).toHaveTextContent(`/ceo-chat/${U(1)}`);
  });

  it('New chat starts a fresh thread when the current one has messages', async () => {
    const calls = stubApi(
      'owner',
      routes([['GET /api/chats', () => ({ chats: [withMessages(1), ceoChat(2)] })]]) as never,
    );
    const user = userEvent.setup();
    mount(`/ceo-chat/${U(1)}`);
    await user.click(await screen.findByTestId('ceo-chat-new'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/ceo-chat/${U(2)}`));
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/ceo/chat/new')).toBe(true);
  });

  it('has no separate Clear chat action', async () => {
    stubApi('owner', routes() as never);
    mount(`/ceo-chat/${U(1)}`);
    await screen.findByTestId('ceo-chat-new');
    expect(screen.queryByRole('button', { name: 'More chat actions' })).toBeNull();
  });

  it('tells the user to wait when the CEO is mid-turn (409 turn_in_flight)', async () => {
    stubApi(
      'owner',
      routes([
        ['GET /api/chats', () => ({ chats: [withMessages(1)] })],
        ['POST /api/ceo/chat/new', () => new Fail(409, 'turn in flight', 'turn_in_flight')],
      ]) as never,
    );
    const user = userEvent.setup();
    mount(`/ceo-chat/${U(1)}`);
    await user.click(await screen.findByTestId('ceo-chat-new'));
    expect(await screen.findByTestId('ceo-chat-busy')).toHaveTextContent(/still answering/);
  });

  it('does not call another 409 "still answering"', async () => {
    stubApi(
      'owner',
      routes([
        ['GET /api/chats', () => ({ chats: [withMessages(1)] })],
        ['POST /api/ceo/chat/new', () => new Fail(409, 'something else', 'no_ceo')],
      ]) as never,
    );
    const user = userEvent.setup();
    mount(`/ceo-chat/${U(1)}`);
    await user.click(await screen.findByTestId('ceo-chat-new'));
    await waitFor(() => expect(screen.getByText(/something else/)).toBeInTheDocument());
    expect(screen.queryByTestId('ceo-chat-busy')).toBeNull();
  });

  it('shows nothing to chat with for a non-owner', async () => {
    stubApi('admin', routes() as never);
    mount(`/ceo-chat/${U(1)}`);
    expect(await screen.findByText('No CEO to chat with')).toBeInTheDocument();
    expect(screen.getByText('Only the organization Owner chats with the CEO.')).toBeInTheDocument();
  });

  it('tells the Owner the CEO is not set up yet when there is no CEO row', async () => {
    stubApi(
      'owner',
      routes([['GET /api/ceo/status', () => ceoStatus({ hired: false, agent: null })]]) as never,
    );
    mount(`/ceo-chat/${U(1)}`);
    expect(await screen.findByText('Your CEO is not set up yet. Try again in a moment.')).toBeInTheDocument();
  });

  it('a failed status refresh keeps the chat and the typed message with the error above; after a good refresh it is sent', async () => {
    const socket = initSocket(new QueryClient());
    socket.enableMockTransport();
    socket.start();
    const sent: Array<{ threadId: string; body: string }> = [];
    vi.spyOn(socket, 'sendChat').mockImplementation((threadId, body) => {
      sent.push({ threadId, body });
      return true;
    });
    const state: { status: unknown } = { status: ceoStatus() };
    stubApi('owner', routes([['GET /api/ceo/status', () => state.status]]) as never);
    const user = userEvent.setup();
    mount(`/ceo-chat/${U(1)}`);
    const box = await screen.findByLabelText('Message');
    await user.type(box, 'Hello Cora');
    const client = clients[clients.length - 1] as QueryClient;
    const refresh = () => act(() => client.refetchQueries({ queryKey: ['ceo', 'status'] }));

    state.status = new Fail(500, 'boom', 'internal');
    await refresh();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('boom');
    expect(screen.getByRole('heading', { name: /Chat with Cora/ })).toBeInTheDocument();
    // the same element: the chat is not remounted and the typed text is kept
    expect(screen.getByLabelText('Message')).toBe(box);
    expect(box).toHaveValue('Hello Cora');
    expect(alert.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    state.status = ceoStatus();
    await refresh();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByLabelText('Message')).toBe(box);
    expect(box).toHaveValue('Hello Cora');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent).toEqual([{ threadId: U(1), body: 'Hello Cora' }]));
  });

  it('a prefill from the router state is in the message box, not sent', async () => {
    const socket = initSocket(new QueryClient());
    socket.enableMockTransport();
    socket.start();
    const send = vi.spyOn(socket, 'sendChat').mockImplementation(() => true);
    send.mockClear();
    stubApi('owner', routes() as never);
    mountWith({ pathname: `/ceo-chat/${U(1)}`, state: { ceoPrefill: 'Größe — 東京, why?' } });
    const box = await screen.findByLabelText('Message');
    await waitFor(() => expect(box).toHaveValue('Größe — 東京, why?'));
    await new Promise((r) => setTimeout(r, 50));
    expect(send).not.toHaveBeenCalled();
  });

  it('a second prefill for the chat that is already open replaces the box text, without remounting the chat', async () => {
    stubApi('owner', routes() as never);
    const user = userEvent.setup();
    mountWith({ pathname: `/ceo-chat/${U(1)}`, state: { ceoPrefill: 'first question' } });
    const box = await screen.findByLabelText('Message');
    await waitFor(() => expect(box).toHaveValue('first question'));
    await user.click(screen.getByRole('button', { name: 'prefill again' }));
    await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('second question'));
    expect(screen.getByLabelText('Message')).toBe(box);
  });

  it('a status that never loaded still shows only the error', async () => {
    stubApi('owner', routes([['GET /api/ceo/status', () => new Fail(500, 'boom', 'internal')]]) as never);
    mount(`/ceo-chat/${U(1)}`);
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.queryByLabelText('Message')).toBeNull();
  });

  it('a 401 status refresh replaces the chat with the error, as before', async () => {
    const state: { status: unknown } = { status: ceoStatus() };
    stubApi('owner', routes([['GET /api/ceo/status', () => state.status]]) as never);
    mount(`/ceo-chat/${U(1)}`);
    await screen.findByLabelText('Message');
    const client = clients[clients.length - 1] as QueryClient;
    state.status = new Fail(401, 'Not signed in', 'unauthenticated');
    await act(() => client.refetchQueries({ queryKey: ['ceo', 'status'] }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not signed in');
    expect(screen.queryByLabelText('Message')).toBeNull();
  });
});
