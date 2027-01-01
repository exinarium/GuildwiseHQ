import type { ThreadMessageDto } from '@aom/shared';
import { render as rtlRender, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../components/chat/MessageList.tsx';
import { withMe } from './ceo-fixtures.tsx';

/** A message the person sent from the Guildwise app on their phone carries a visible marker in the web chat. */
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: withMe() });

const THREAD = '0192f3a0-0000-7000-8000-0000000000d2';
let n = 0;
const msg = (body: string, data: Record<string, unknown> = {}): ThreadMessageDto => ({
  id: `0192f3a0-0000-7000-8000-${String(++n).padStart(12, '0')}`,
  threadId: THREAD,
  authorKind: 'user',
  authorUserId: null,
  authorAgentId: null,
  authorName: null,
  kind: 'chat',
  body,
  data,
  createdAt: new Date().toISOString(),
});

const list = (messages: ThreadMessageDto[]) =>
  render(
    <MessageList
      messages={messages}
      agentName="Ada"
      showModel={false}
      busy={false}
      pending={null}
      stream={null}
      empty={null}
      hasOlder={false}
      loadingOlder={false}
      onLoadOlder={() => undefined}
    />,
  );

describe('a message sent from the phone', () => {
  it('shows "From your phone" under that message only', () => {
    list([msg('Sent from the browser'), msg('Sent from my phone', { via: 'phone', phoneKeyId: 'k' })]);
    const [browser, phone] = screen.getAllByTestId('chat-message');
    expect(within(phone as HTMLElement).getByTestId('chat-from-phone')).toHaveTextContent('From your phone');
    expect(within(browser as HTMLElement).queryByTestId('chat-from-phone')).toBeNull();
  });

  it('ignores any other source', () => {
    list([msg('From somewhere', { via: 'watch' })]);
    expect(screen.queryByTestId('chat-from-phone')).toBeNull();
  });
});
