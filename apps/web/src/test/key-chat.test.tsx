import type { ChatDto, ThreadMessageDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPanel } from '../components/ChatPanel.tsx';
import { initSocket, type LiveSocket } from '../ws/socket.ts';

/** An API key's chat with Ada in the web: named by a banner, read only, failed messages marked. */
const THREAD = '0192f3a0-0000-7000-8000-0000000000e1';
const KEY_ID = '0192f3a0-0000-7000-8000-0000000000e2';
const M1 = '0192f3a0-0000-7000-8000-0000000000e3';
const M2 = '0192f3a0-0000-7000-8000-0000000000e4';

const chat = (over: Partial<ChatDto> = {}): ChatDto => ({
  threadId: THREAD,
  title: 'Chat with Ada (API key "ops-bot")',
  agentId: '0192f3a0-0000-7000-8000-0000000000a1',
  agentName: 'Ada',
  agentRole: 'ceo',
  projectId: null,
  cardId: null,
  cardRef: null,
  workstationOnline: true,
  createdAt: '2026-10-03T10:00:00.000Z',
  lastMessageAt: null,
  ...over,
});
const msg = (id: string, authorKind: string, body: string, data: Record<string, unknown> = {}) =>
  ({
    id,
    threadId: THREAD,
    authorKind,
    authorUserId: null,
    authorAgentId: null,
    kind: 'chat',
    body,
    data,
    createdAt: '2026-10-03T10:00:00.000Z',
  }) as unknown as ThreadMessageDto;

let socket: LiveSocket;
let sent: unknown[];
beforeEach(() => {
  localStorage.clear();
  const qc = new QueryClient();
  socket = initSocket(qc);
  socket.enableMockTransport();
  socket.start();
  sent = [];
  vi.spyOn(socket, 'send').mockImplementation((m) => void sent.push(m));
  vi.spyOn(socket, 'sendChat').mockImplementation((threadId, body, clientMsgId) => {
    sent.push({ type: 'chat.send', threadId, body, clientMsgId });
    return true;
  });
});
afterEach(() => vi.unstubAllGlobals());

function renderPanel(c: ChatDto, messages: ThreadMessageDto[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      const body = u.startsWith('/api/chats')
        ? { chats: [c] }
        : u.startsWith('/api/threads')
          ? { threadId: THREAD, kind: 'chat', hasMore: false, messages }
          : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ChatPanel threadId={THREAD} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('an API key chat with Ada', () => {
  it('names the key in a banner and shows no message box, no send and no suggestions', async () => {
    renderPanel(chat({ apiKey: { id: KEY_ID, name: 'ops-bot', status: 'active' } }));
    const banner = await screen.findByTestId('key-chat-banner');
    expect(banner).toHaveTextContent('ops-bot');
    expect(banner).toHaveTextContent('replies are sent only through the API');
    expect(banner).not.toHaveTextContent('revoked');
    expect(screen.getByTestId('key-chat-read-only')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /send/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-suggestions')).not.toBeInTheDocument();
    expect(sent).toEqual([]);
    expect(localStorage.getItem(`aom.chatDraft.${THREAD}`)).toBeNull();
  });

  it('still names a revoked key and says it is revoked', async () => {
    renderPanel(chat({ apiKey: { id: KEY_ID, name: 'ops-bot', status: 'revoked' } }));
    const banner = await screen.findByTestId('key-chat-banner');
    expect(banner).toHaveTextContent('ops-bot');
    expect(banner).toHaveTextContent('revoked');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('says when the key has expired', async () => {
    renderPanel(chat({ apiKey: { id: KEY_ID, name: 'ops-bot', status: 'expired' } }));
    expect(await screen.findByTestId('key-chat-banner')).toHaveTextContent('expired');
  });

  it('marks the messages Ada gave up on as failed, and only those', async () => {
    renderPanel(chat({ apiKey: { id: KEY_ID, name: 'ops-bot', status: 'active' } }), [
      msg(M1, 'user', 'this one failed'),
      msg(M2, 'user', 'this one waits'),
      msg('0192f3a0-0000-7000-8000-0000000000e5', 'system', 'Ada could not answer a message', {
        keyMessagesFailed: { keyId: KEY_ID, messageIds: [M1], attempts: 4 },
      }),
    ]);
    const failed = await screen.findAllByTestId('chat-message-failed');
    expect(failed).toHaveLength(1);
    const bubbles = screen.getAllByTestId('chat-message').filter((li) => li.dataset.authorKind === 'user');
    const first = bubbles.find((li) => li.textContent?.includes('this one failed'));
    const second = bubbles.find((li) => li.textContent?.includes('this one waits'));
    expect(first).toHaveAttribute('data-failed', 'true');
    expect(second).not.toHaveAttribute('data-failed');
  });
});

describe('chats that do not belong to a key', () => {
  it('a normal Ada chat keeps its message box and has no banner', async () => {
    renderPanel(chat({ title: 'Chat with Ada' }));
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(screen.queryByTestId('key-chat-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('key-chat-read-only')).not.toBeInTheDocument();
  });

  it('an agent chat keeps its message box and has no banner', async () => {
    renderPanel(chat({ title: 'Chat with Bo', agentName: 'Bo', agentRole: 'builder' }));
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(screen.queryByTestId('key-chat-banner')).not.toBeInTheDocument();
  });

  it('a failed marker outside a key chat marks nothing', async () => {
    renderPanel(chat({ title: 'Chat with Ada' }), [
      msg(M1, 'user', 'hello'),
      msg('0192f3a0-0000-7000-8000-0000000000e5', 'system', 'x', {
        keyMessagesFailed: { messageIds: [M1] },
      }),
    ]);
    await screen.findByRole('textbox');
    expect(screen.queryByTestId('chat-message-failed')).not.toBeInTheDocument();
  });
});
