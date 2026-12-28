import '@testing-library/jest-dom/vitest';
import { QueryClient } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Every QueryClient a QueryClientProvider mounts during a test, so the React Query work a test leaves running can finish
// (or be dropped) while jsdom is still there. A late setState after the environment is torn down reads `window.event`
// in React DOM and fails the run as an unhandled "window is not defined". Registered once per worker (Symbol.for key).
const OPEN_CLIENTS = Symbol.for('aom.test.openQueryClients');
const registry = globalThis as typeof globalThis & { [OPEN_CLIENTS]?: Set<QueryClient> };
if (!registry[OPEN_CLIENTS]) {
  const open = new Set<QueryClient>();
  registry[OPEN_CLIENTS] = open;
  const mount = QueryClient.prototype.mount;
  QueryClient.prototype.mount = function (this: QueryClient) {
    open.add(this);
    return mount.call(this);
  };
}

// jsdom has no matchMedia: default to a desktop, fine-pointer, light-scheme device (hooks fall back the same way).
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: /min-width:\s*(1024|768|640)px/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
// Radix primitives need these in jsdom.
if (typeof window !== 'undefined') {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => undefined;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
}

afterEach(async () => {
  // Order matters: unmount first (observers stop, so nothing new starts), real timers back (a fake timer never fires after
  // this), then let the work still running finish, and only then clear the caches (clear() would hide a pending mutation).
  cleanup();
  vi.useRealTimers();
  const open = registry[OPEN_CLIENTS];
  const clients = open ? [...open] : [];
  open?.clear();
  if (clients.length === 0) return;
  // Bounded: a request a test never answers cannot call back later either, so the wait gives up instead of hanging.
  await vi
    .waitFor(
      () => {
        if (clients.some((c) => c.isFetching() + c.isMutating() > 0))
          throw new Error('react-query work running');
      },
      { timeout: 2_000, interval: 10 },
    )
    .catch(() => undefined);
  // One macrotask, not a sleep: React Query delivers its batched notifications on a setTimeout(0) of its own.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (const client of clients) client.clear();
});
