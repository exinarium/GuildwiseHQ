// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('../../public/sw.js', import.meta.url)), 'utf8');

type Handler = (e: Record<string, unknown>) => void;
const json = (status: number, body: unknown) =>
  ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

function load(reply: (url: string) => Promise<unknown>) {
  const handlers: Record<string, Handler> = {};
  const shown: Array<{ title: string; options: Record<string, any> }> = [];
  const calls: string[] = [];
  const openWindow = vi.fn(async () => null);
  const self: Record<string, unknown> = {
    location: { origin: 'https://app.example.com' },
    addEventListener: (type: string, h: Handler) => {
      handlers[type] = h;
    },
    registration: {
      showNotification: async (title: string, options: Record<string, any>) => {
        shown.push({ title, options });
      },
      pushManager: { getSubscription: async () => ({ endpoint: 'https://push/e1' }) },
    },
    navigator: {},
    clients: { matchAll: async () => [], openWindow, claim: async () => undefined },
    skipWaiting: vi.fn(),
  };
  vm.runInNewContext(
    source,
    {
      self,
      caches: {},
      URL,
      Response,
      fetch: async (url: unknown) => {
        calls.push(String(url));
        return reply(String(url));
      },
      Promise,
    },
    { filename: 'sw.js' },
  );
  const waits: Promise<unknown>[] = [];
  const fire = async (type: string, e: Record<string, unknown>) => {
    handlers[type]?.({ ...e, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return { fire, shown, calls, openWindow };
}

describe('a push about an answer given from the watch', () => {
  const fromWatch = {
    title: 'Answered from your watch',
    body: 'Approved TOY-3. Undo for 30 s.',
    tag: 'watch_answer:p1',
    url: '/desk#desk-item-i1',
    deskItemId: 'i1',
    undoToken: 'undo-w1',
    undoUntil: '2026-01-01T00:00:30Z',
    actions: [{ action: 'undo', title: 'Undo · 30 s', url: '/desk#desk-item-i1', mode: 'undo' }],
  };

  it('shows Undo, and a tap undoes the held answer with the token from the payload', async () => {
    const sw = load(async () =>
      json(200, {
        deskItemId: 'i1',
        title: 'TOY-3: Keep the rule?',
        body: 'Details',
        url: '/desk#desk-item-i1',
      }),
    );
    await sw.fire('push', { data: { json: () => fromWatch } });
    expect(sw.shown[0]?.options.actions).toEqual([{ action: 'undo', title: 'Undo · 30 s' }]);
    expect(sw.shown[0]?.options.data.undoToken).toBe('undo-w1');
    await sw.fire('notificationclick', {
      action: 'undo',
      notification: { close: () => undefined, data: sw.shown[0]?.options.data },
    });
    expect(sw.calls).toEqual(['/api/m/desk/undo/undo-w1']);
    expect(sw.openWindow).not.toHaveBeenCalled();
    expect(sw.shown.at(-1)?.title).toBe('TOY-3: Keep the rule?');
  });

  it('an Undo button may not point outside the Desk', async () => {
    const sw = load(async () => json(200, {}));
    await sw.fire('push', {
      data: {
        json: () => ({
          ...fromWatch,
          actions: [{ action: 'undo', title: 'Undo', url: '/m/desk/tok1', mode: 'undo' }],
        }),
      },
    });
    expect(sw.shown[0]?.options.actions).toBeUndefined();
  });

  it('a push without an undo token carries none (every other notification is unchanged)', async () => {
    const sw = load(async () => json(200, {}));
    const { undoToken: _t, undoUntil: _u, ...plain } = fromWatch;
    await sw.fire('push', { data: { json: () => ({ ...plain, actions: [] }) } });
    expect(sw.shown[0]?.options.data).not.toHaveProperty('undoToken');
    expect(sw.shown[0]?.options.data).not.toHaveProperty('undoUntil');
  });
});
