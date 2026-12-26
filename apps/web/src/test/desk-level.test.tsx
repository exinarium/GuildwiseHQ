import { DEPENDENCY_CANCELLED_SUBKIND, DESK_LEVEL_TEXT, type DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeskLevelLine, deskLevelView } from '../components/DeskLevel.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem, DeskListRow } from '../pages/Desk.tsx';

afterEach(() => vi.unstubAllGlobals());

const ROUTINE = 'Easy to undo and stays inside the private space.';
const PASSKEY = 'Changes your main code, your live site or what the team can reach.';

const item = (over: Partial<DeskItemDto> & Record<string, unknown> = {}): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000091',
    kind: 'question',
    subkind: null,
    status: 'open',
    routedTo: 'manager',
    title: 'Which database should the tests use?',
    body: 'The builder asks.',
    doing: '',
    options: [],
    recommendation: null,
    blocking: false,
    pinned: false,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'agent' },
    card: null,
    projectId: null,
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: 'owner_only',
    canAnswer: true,
    createdAt: '2026-12-16T10:00:00.000Z',
    level: 'routine',
    levelReason: 'question',
    levelText: ROUTINE,
    ...over,
  }) as unknown as DeskItemDto;

const merge = () =>
  item({
    id: '0192f3a0-0000-7000-8000-000000000092',
    kind: 'approval',
    subkind: 'large_merge',
    title: 'Merge GWP-1 into main',
    level: 'passkey',
    levelReason: 'merge',
    levelText: PASSKEY,
  });

function wrap(node: ReactNode) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
  );
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>{node}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Desk level on an item', () => {
  it('shows Routine and its sentence on a question', () => {
    wrap(<DeskItem item={item()} />);
    const chip = screen.getByTestId('desk-level');
    expect(chip).toHaveAttribute('data-level', 'routine');
    expect(chip).toHaveTextContent('Routine');
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(ROUTINE);
  });

  it('shows Needs your passkey and its sentence on a merge', () => {
    wrap(<DeskItem item={merge()} />);
    const chip = screen.getByTestId('desk-level');
    expect(chip).toHaveAttribute('data-level', 'passkey');
    expect(chip).toHaveTextContent('Needs your passkey');
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(PASSKEY);
  });

  it('shows Routine on a cancelled dependency waiting for a decision, next to its summary', () => {
    wrap(
      <DeskItem
        item={item({
          subkind: DEPENDENCY_CANCELLED_SUBKIND,
          title: 'P5-14 was cancelled: what happens to P5-15?',
          // the server sends the row's data as it is; the DTO type does not list these keys
          data: {
            cancelledRef: 'P5-14',
            cancelledTitle: 'Base work',
            kind: 'order',
            builtOnSha: null,
          } as unknown as DeskItemDto['data'],
          level: 'routine',
          levelReason: 'question',
          levelText: ROUTINE,
        })}
      />,
    );
    const chip = screen.getByTestId('desk-level');
    expect(chip).toHaveAttribute('data-level', 'routine');
    expect(chip).toHaveTextContent('Routine');
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(ROUTINE);
    expect(screen.getByTestId('dependency-cancelled-summary')).toHaveTextContent('P5-14');
  });

  it('shows the level under an approval step (ApprovalDeskItem)', () => {
    wrap(
      <DeskItem
        bare
        item={item({
          subkind: 'approval_step',
          title: 'Approve GWP-2',
          level: 'passkey',
          levelReason: 'merge',
          levelText: PASSKEY,
        })}
      />,
    );
    expect(screen.getByTestId('desk-level')).toHaveAttribute('data-level', 'passkey');
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(PASSKEY);
  });

  it('shows passkey with the could-not-tell sentence when the level is missing (failed state)', () => {
    wrap(<DeskItem item={item({ level: undefined, levelReason: undefined, levelText: undefined })} />);
    expect(screen.getByTestId('desk-level')).toHaveAttribute('data-level', 'passkey');
    expect(screen.getByTestId('desk-level')).toHaveTextContent('Needs your passkey');
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(DESK_LEVEL_TEXT.unreadable);
  });

  it('treats a level it cannot read as passkey', () => {
    expect(deskLevelView({ level: 'whatever' as never, levelText: ROUTINE }).level).toBe('passkey');
    expect(deskLevelView({ level: 'routine', levelText: '' })).toEqual({
      level: 'passkey',
      label: 'Needs your passkey',
      text: DESK_LEVEL_TEXT.unreadable,
    });
  });

  it('renders the sentence the server sent, not its own', () => {
    render(
      <DeskLevelLine
        item={{ level: 'routine', levelText: 'For your information: marking it read changes nothing.' }}
      />,
    );
    expect(screen.getByTestId('desk-level-text')).toHaveTextContent(
      'For your information: marking it read changes nothing.',
    );
  });
});

describe('Desk level on the phone list row', () => {
  it('shows the level icon and label on each row', () => {
    wrap(
      <>
        <DeskListRow item={item()} onOpen={() => {}} />
        <DeskListRow item={merge()} onOpen={() => {}} />
      </>,
    );
    const routine = screen.getByTestId(`desk-card-${item().id}`);
    expect(within(routine).getByTestId('desk-level-icon')).toHaveAttribute('data-level', 'routine');
    expect(routine).toHaveAccessibleDescription('Routine');
    expect(screen.getAllByTestId('desk-level-icon')[1]).toHaveAttribute('data-level', 'passkey');
    expect(screen.getByTestId(`desk-card-${merge().id}`)).toHaveAccessibleDescription('Needs your passkey');
  });

  it('shows passkey on a row with no level', () => {
    wrap(<DeskListRow item={item({ level: undefined, levelText: undefined })} onOpen={() => {}} />);
    expect(screen.getByTestId('desk-level-icon')).toHaveAttribute('data-level', 'passkey');
  });
});
