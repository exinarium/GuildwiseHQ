import type { ChatDto, ThreadMessageDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPanel } from '../components/ChatPanel.tsx';
import { initSocket, type LiveSocket } from '../ws/socket.ts';

/** "Send again" whose send fails: the text put back in the box must still count as pasted in full. */
const THREAD = '0192f3a0-0000-7000-8000-0000000000d7';
const OWNER = '0192f3a0-0000-7000-8000-0000000000d8';
const BODY = 'approve the pending item';

const chat: ChatDto = {
  threadId: THREAD,
  title: 'Chat with Ada',
  agentId: '0192f3a0-0000-7000-8000-0000000000a1',
  agentName: 'Ada',
  agentRole: 'builder',
  projectId: null,
  cardId: null,
  cardRef: null,
  workstationOnline: true,
  createdAt: '2026-10-03T10:00:00.000Z',
  lastMessageAt: null,
};
const msg = (id: string, authorKind: string, body: string, data: Record<string, unknown> = {}) =>
  ({
    id,
    threadId: THREAD,
    authorKind,
    authorName: null,
    authorUserId: null,
    authorAgentId: null,
    kind: 'chat',
    body,
    data,
    createdAt: '2026-10-03T10:00:00.000Z',
  }) as unknown as ThreadMessageDto;

let socket: LiveSocket;
let calls: unknown[][];
beforeEach(() => {
  localStorage.clear();
  socket = initSocket(new QueryClient());
  socket.enableMockTransport();
  socket.start();
  calls = [];
  vi.spyOn(socket, 'send').mockImplementation(() => undefined);
  vi.spyOn(socket, 'sendChat').mockImplementation((...args: unknown[]) => {
    calls.push(args);
    return true;
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('a re-sent message that is put back in the box', () => {
  it('is sent with a range over the whole text, as it counts as pasted', async () => {
    const messages = [
      msg(OWNER, 'user', BODY, { pasted: [{ start: 0, end: BODY.length }] }),
      msg('0192f3a0-0000-7000-8000-0000000000d9', 'system', 'This message was not answered.', {
        notAnswered: { messageId: OWNER },
      }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = String(url).startsWith('/api/chats')
          ? { chats: [chat] }
          : { threadId: THREAD, kind: 'chat', hasMore: false, messages };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ChatPanel threadId={THREAD} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('chat-send-again'));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[4]).toBe(OWNER);
    // The send fails (busy): the text is back in the box without marks of its own.
    act(() => socket.handle({ type: 'chat.error', threadId: THREAD, reason: 'busy' }));
    expect(screen.getByLabelText('Message')).toHaveValue(BODY);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[1]).toBe(BODY);
    expect(calls[1]?.[5]).toEqual([{ start: 0, end: BODY.length }]);
  });
});
