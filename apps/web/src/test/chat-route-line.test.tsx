import type { ThreadMessageDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../components/chat/MessageList.tsx';
import { delegationOf } from '../components/chat/RouteLine.tsx';

const THREAD = '0192f3a0-0000-7000-8000-0000000000c1';
const ADA = '0192f3a0-0000-7000-8000-0000000000a1';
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
    />,
  );

describe('route lines in the chat', () => {
  it('shows who does the request and its state as one compact line', () => {
    list([
      msg('→ DevOps on devbox: the test site is an environment matter.', {
        delegation: {
          id: 'd1',
          taskId: 't1',
          attempt: 1,
          route: 'devops',
          who: 'DevOps on devbox',
          status: 'active',
        },
      }),
    ]);
    const line = screen.getByTestId('chat-route-line');
    expect(line).toHaveAttribute('data-route', 'devops');
    expect(line).toHaveTextContent('→ DevOps on devbox: the test site is an environment matter.');
    expect(within(line).getByTestId('chat-route-status')).toHaveTextContent('working');
  });

  it('keeps an outside result apart, folded and marked as not checked', () => {
    list([
      msg('✓ DevOps on devbox: done.', {
        delegation: { id: 'd1', route: 'devops', who: 'DevOps on devbox', status: 'done' },
        result: 'restarted the db container',
        untrusted: true,
      }),
      msg('✗ architect Mary (advice): no answer (time limit).', {
        delegation: { id: 'd2', route: 'consult', who: 'architect Mary', status: 'no_answer' },
        result: 'ran out of time',
        untrusted: true,
      }),
    ]);
    const [done, noAnswer] = screen.getAllByTestId('chat-route-line');
    expect(within(done!).getByTestId('chat-route-status')).toHaveTextContent('done');
    expect(done).toHaveTextContent('Reported by DevOps (not checked)');
    expect(within(done!).getByTestId('chat-route-result')).toHaveTextContent('restarted the db container');
    expect(done).not.toHaveTextContent(/^restarted/);
    expect(within(noAnswer!).getByTestId('chat-route-status')).toHaveTextContent('no answer');
    expect(noAnswer).toHaveTextContent('Advice from architect Mary (not checked)');
  });

  it('the report at the re-route limit asks the owner', () => {
    list([
      msg('? I tried DevOps, architect Mary; none of them solved it.', {
        delegation: { id: 'd3', route: 'card', status: 'failed', exhausted: true },
      }),
    ]);
    expect(screen.getByTestId('chat-route-status')).toHaveTextContent('needs you');
  });

  it('Ada’s closing note and ordinary messages stay normal turns', () => {
    list([
      msg('DevOps restarted the database; the site is fast again.', {
        delegation: { id: 'd1', taskId: 't1', status: 'done', final: true },
      }),
      msg('Hello', {}),
    ]);
    expect(screen.queryByTestId('chat-route-line')).not.toBeInTheDocument();
    expect(screen.getByText('DevOps restarted the database; the site is fast again.')).toBeInTheDocument();
  });

  it('delegationOf reads only an object', () => {
    expect(delegationOf({})).toBeNull();
    expect(delegationOf({ delegation: 'x' })).toBeNull();
    expect(delegationOf({ delegation: { route: 'self' } })).toEqual({ route: 'self' });
  });
});
