import { act, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from '../components/ui/Toast.tsx';

function Pusher() {
  const toast = useToast();
  useEffect(() => toast.success('saved'), [toast]);
  return null;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ToastProvider timers', () => {
  it('dismisses a toast after five seconds', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Pusher />
      </ToastProvider>,
    );
    expect(screen.getByText('saved')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByText('saved')).toBeNull();
  });

  it('clears the pending timers when the provider unmounts', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <ToastProvider>
        <Pusher />
      </ToastProvider>,
    );
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
