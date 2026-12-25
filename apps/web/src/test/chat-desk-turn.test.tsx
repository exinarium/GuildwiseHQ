import type { ThreadMessageDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../components/chat/MessageList.tsx';

/** The owner's Desk in Ada's chat: the read-back lines and the one clarifying question render under her reply. */
const THREAD = '0192f3a0-0000-7000-8000-0000000000c1';
const ADA = '0192f3a0-0000-7000-8000-0000000000a1';
const ITEM = '0192f3a0-0000-7000-8000-0000000000d1';
let n = 0;
const msg = (body: string, data: Record<string, unknown>): ThreadMessageDto => ({
  id: `0192f3a0-0000-7000-8000-${String(++n).padStart(12, '0')}`,
  threadId: THREAD,
  authorKind: 'agent',
  authorUserId: null,
  authorAgentId: ADA,
  authorName: 'Ada',
  kind: 'chat',
  body,
  data,
  createdAt: new Date().toISOString(),
});

const list = (messages: ThreadMessageDto[]) =>
  render(
    <MemoryRouter>
      <MessageList
        messages={messages}
        agentName="Ada"
        agentId={ADA}
        showModel={false}
        pending={null}
        stream={null}
        empty={null}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => undefined}
      />
    </MemoryRouter>,
  );

describe('the Desk in the chat', () => {
  it('shows one read-back line per item with its outcome and a link to the item', () => {
    list([
      msg('Done.', {
        desk: {
          lines: [
            {
              itemId: ITEM,
              ref: 'GWP-123',
              outcome: 'decided',
              line: 'Approved the GWP-123 design.',
              link: `/desk/${ITEM}`,
            },
            {
              itemId: null,
              ref: 'GWP-140',
              outcome: 'needs_passkey',
              line: 'GWP-140 (approve release) needs your passkey: /desk/x.',
              link: null,
            },
          ],
          ask: [],
        },
      }),
    ]);
    const rows = screen.getAllByTestId('desk-readback');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('data-outcome', 'decided');
    expect(rows[0]).toHaveTextContent('Approved the GWP-123 design.');
    expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'Open on the Desk' })).toHaveAttribute(
      'href',
      `/desk/${ITEM}`,
    );
    expect(rows[1]).toHaveAttribute('data-outcome', 'needs_passkey');
    expect(within(rows[1] as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('shows the clarifying question with its concrete options', () => {
    list([
      msg('Which one?', {
        desk: {
          lines: [],
          ask: [{ itemIds: [ITEM], question: 'Which design did you mean?', options: ['GWP-123', 'GWP-124'] }],
        },
      }),
    ]);
    const ask = screen.getByTestId('desk-clarify');
    expect(ask).toHaveTextContent('Which design did you mean?');
    expect(
      within(ask)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['GWP-123', 'GWP-124']);
  });

  it('shows nothing extra for a reply without Desk data', () => {
    list([msg('Hello', {})]);
    expect(screen.queryByTestId('desk-turn')).toBeNull();
  });
});
