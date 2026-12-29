import type { ThreadMessageDto } from '@aom/shared';
import { fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { MessageList, notAnsweredReason } from '../components/chat/MessageList.tsx';
import { withMe } from './ceo-fixtures.tsx';

/** A message bubble shows the CEO's name, read from the signed-in person (nobody here: Ada). */
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: withMe() });

const THREAD = '0192f3a0-0000-7000-8000-0000000000c2';
let n = 0;
const msg = (
  authorKind: 'user' | 'system',
  body: string,
  data: Record<string, unknown> = {},
): ThreadMessageDto => ({
  id: `0192f3a0-0000-7000-8000-${String(++n).padStart(12, '0')}`,
  threadId: THREAD,
  authorKind,
  authorUserId: null,
  authorAgentId: null,
  authorName: null,
  kind: 'chat',
  body,
  data,
  createdAt: new Date().toISOString(),
});

const list = (messages: ThreadMessageDto[], onResend?: (m: ThreadMessageDto) => void, busy = false) =>
  render(
    <MessageList
      messages={messages}
      agentName="Ada"
      showModel={false}
      onResend={onResend}
      busy={busy}
      pending={null}
      stream={null}
      empty={null}
      hasOlder={false}
      loadingOlder={false}
      onLoadOlder={() => undefined}
    />,
  );

describe('a message that was not answered', () => {
  it('shows the notice and "Send again" under the message; the click sends the same message again', () => {
    const owner = msg('user', 'What is on the board?');
    const marker = msg('system', 'This message was not answered.', {
      notAnswered: { messageId: owner.id, reason: 'claude exited with code 1' },
    });
    const onResend = vi.fn();
    list([owner, marker], onResend);
    // the owner's message stays, the marker is drawn under it (not as its own line)
    expect(screen.getByText('What is on the board?')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-message')).toHaveLength(1);
    expect(screen.getByTestId('chat-not-answered')).toHaveTextContent('This message was not answered');
    // the reason of the failure is shown with the notice (from the marker, so it survives a reload)
    expect(screen.getByTestId('chat-not-answered-reason')).toHaveTextContent('claude exited with code 1');
    fireEvent.click(screen.getByTestId('chat-send-again'));
    expect(onResend).toHaveBeenCalledTimes(1);
    expect(onResend.mock.calls[0]?.[0]).toMatchObject({ id: owner.id, body: 'What is on the board?' });
  });

  it('marks the old message "Sent again" once the new one is in the thread, and keeps the notice', () => {
    const owner = msg('user', 'Summarize the week');
    const marker = msg('system', 'This message was not answered.', { notAnswered: { messageId: owner.id } });
    const again = msg('user', 'Summarize the week', { resendOf: owner.id });
    list([owner, marker, again], vi.fn());
    expect(screen.getByTestId('chat-not-answered')).toBeInTheDocument();
    expect(screen.getByTestId('chat-sent-again')).toHaveTextContent('Sent again');
    expect(screen.queryByTestId('chat-send-again')).toBeNull();
    expect(screen.getAllByText('Summarize the week')).toHaveLength(2);
  });

  it('shows the reason in words the owner can act on, and nothing when the marker has no reason', () => {
    const owner = msg('user', 'Plan the release');
    const marker = msg('system', 'This message was not answered.', {
      notAnswered: { messageId: owner.id, reason: 'account_unavailable' },
    });
    const { unmount } = list([owner, marker], vi.fn());
    expect(screen.getByTestId('chat-not-answered-reason')).toHaveTextContent(
      /AI account this project chose is not available/,
    );
    unmount();
    const bare = msg('system', 'This message was not answered.', { notAnswered: { messageId: owner.id } });
    list([owner, bare], vi.fn());
    expect(screen.getByTestId('chat-not-answered')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-not-answered-reason')).toBeNull();
  });

  it('notAnsweredReason drops an empty or "cancelled" reason and keeps the text of any other', () => {
    expect(notAnsweredReason(undefined)).toBeUndefined();
    expect(notAnsweredReason('cancelled')).toBeUndefined();
    expect(notAnsweredReason('busy')).toContain('still answering');
    expect(notAnsweredReason('The Claude login on this workstation has expired')).toBe(
      'The Claude login on this workstation has expired',
    );
  });

  it('waits while a reply is written, and shows a marker whose message is not loaded as a plain line', () => {
    const owner = msg('user', 'Busy now');
    const marker = msg('system', 'This message was not answered.', { notAnswered: { messageId: owner.id } });
    const { unmount } = list([owner, marker], vi.fn(), true);
    expect(screen.getByTestId('chat-send-again')).toBeDisabled();
    unmount();
    list([marker], vi.fn());
    expect(screen.getByText('This message was not answered.')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-send-again')).toBeNull();
  });
});
