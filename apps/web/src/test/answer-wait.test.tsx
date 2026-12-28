import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WaitStatus } from '../components/ui/WaitStatus.tsx';
import { CHECK_ANSWER_TIMEOUT_MS, useAnswerWait, useWaitTimeout } from '../lib/useAnswerWait.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('useAnswerWait', () => {
  it('waits from start() until the stamp changes', () => {
    const { result, rerender } = renderHook((p: { stamp: string | null }) => useAnswerWait(p), {
      initialProps: { stamp: 'a' },
    });
    expect(result.current.phase).toBe('idle');
    act(() => result.current.start());
    expect(result.current.phase).toBe('waiting');
    rerender({ stamp: 'b' });
    expect(result.current.phase).toBe('answered');
  });

  it('says no answer after the time-out, and a late answer still counts', () => {
    const { result, rerender } = renderHook((p: { stamp: string | null }) => useAnswerWait(p), {
      initialProps: { stamp: 'a' },
    });
    act(() => result.current.start());
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS - 1));
    expect(result.current.phase).toBe('waiting');
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.phase).toBe('no_answer');
    rerender({ stamp: 'late' });
    expect(result.current.phase).toBe('answered');
  });

  it('cancel() goes back to idle; a second start() while waiting is ignored', () => {
    const poll = vi.fn();
    const { result } = renderHook(() => useAnswerWait({ stamp: 'a', poll }));
    act(() => result.current.start());
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS / 2));
    act(() => result.current.start());
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS / 2));
    // the time-out still counts from the first start
    expect(result.current.phase).toBe('no_answer');
    expect(poll).toHaveBeenCalled();
    act(() => result.current.cancel());
    expect(result.current.phase).toBe('idle');
  });

  it('a done left over from the previous request does not end a new wait', () => {
    const { result, rerender } = renderHook((p: { done: boolean }) => useAnswerWait(p), {
      initialProps: { done: false },
    });
    act(() => result.current.start());
    rerender({ done: true });
    expect(result.current.phase).toBe('answered');
    // the caller clears its old request id in the same click as start()
    rerender({ done: false });
    act(() => result.current.start());
    expect(result.current.phase).toBe('waiting');
  });

  it('a wait with its own time-out says no answer only after that time', () => {
    const { result } = renderHook(() => useAnswerWait({ done: false, timeoutMs: 10 * 60_000 }));
    act(() => result.current.start());
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS));
    expect(result.current.phase).toBe('waiting');
    act(() => vi.advanceTimersByTime(10 * 60_000 - CHECK_ANSWER_TIMEOUT_MS));
    expect(result.current.phase).toBe('no_answer');
  });
});

describe('useWaitTimeout', () => {
  it('turns true after the time-out for the same key, resets on a new key, false for null', () => {
    const { result, rerender } = renderHook((p: { k: string | null }) => useWaitTimeout(p.k), {
      initialProps: { k: 'one' as string | null },
    });
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS));
    expect(result.current).toBe(true);
    rerender({ k: 'two' });
    expect(result.current).toBe(false);
    rerender({ k: null });
    act(() => vi.advanceTimersByTime(CHECK_ANSWER_TIMEOUT_MS));
    expect(result.current).toBe(false);
  });
});

describe('WaitStatus', () => {
  it('is one polite status region; the label shows once; success only when answered', () => {
    const { rerender } = render(<WaitStatus phase="waiting" label="Syncing…" answered="Checked just now." />);
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(screen.getAllByText('Syncing…')).toHaveLength(1);
    expect(screen.queryByText('Checked just now.')).toBeNull();
    rerender(<WaitStatus phase="answered" label="Syncing…" answered="Checked just now." />);
    expect(screen.getByRole('status')).toHaveTextContent('Checked just now.');
  });

  it('after the time-out names who did not answer and offers Try again', () => {
    const onTryAgain = vi.fn();
    render(<WaitStatus phase="no_answer" label="Checking…" computer="Sam’s PC" onTryAgain={onTryAgain} />);
    expect(screen.getByRole('status')).toHaveTextContent('Sam’s PC has not answered yet.');
    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    expect(onTryAgain).toHaveBeenCalled();
  });

  it('an answer that is a problem shows instead of the success text, with Try again, in the same region', () => {
    const onTryAgain = vi.fn();
    render(
      <WaitStatus
        phase="answered"
        label="Saving…"
        answered="Saved on Sam’s PC."
        problem="Sam’s PC did not take the change."
        onTryAgain={onTryAgain}
      />,
    );
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('Sam’s PC did not take the change.');
    expect(region).not.toHaveTextContent('Saved on');
    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    expect(onTryAgain).toHaveBeenCalled();
  });

  it('stays still under reduced motion, the word still shows', () => {
    const mm = vi.spyOn(window, 'matchMedia').mockImplementation(
      (q: string) =>
        ({
          matches: q.includes('reduce'),
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    const { container } = render(<WaitStatus phase="waiting" label="Checking…" />);
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    mm.mockRestore();
  });
});

describe('no listed screen has its own spinner', () => {
  const files = [
    'components/GitConnections.tsx',
    'components/github/GitHubConnect.tsx',
    'components/github/GitHubAccessCard.tsx',
    'components/github/GitHubAfterSignIn.tsx',
    'components/RepoSync.tsx',
    'components/integrations/IntegrationTile.tsx',
    'pages/ai-signin/AiSignIn.tsx',
    'components/integrations/SignInSession.tsx',
    'components/integrations/ConnectDialog.tsx',
    'components/settings/CodeHosting.tsx',
    'components/AddRepoForm.tsx',
    'components/ai-capacity/AccountCapacity.tsx',
    'components/delivery/connect/ConnectServer.tsx',
    'components/delivery/connect/PrepareServer.tsx',
    'components/delivery/connect/KeysList.tsx',
    'components/delivery/connect/AddDedicatedKey.tsx',
  ];
  it.each(files)('%s', (f) => {
    const src = readFileSync(resolve(__dirname, '..', f), 'utf8');
    expect(src).not.toMatch(/Loader2|animate-spin|<Spinner|\bloading=/);
  });
});
