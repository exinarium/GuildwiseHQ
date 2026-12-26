// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('../../public/sw.js', import.meta.url)), 'utf8');
const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../public/manifest.webmanifest', import.meta.url)), 'utf8'),
);

type Handler = (e: Record<string, unknown>) => void;
function load(
  opts: {
    windows?: Array<Record<string, unknown>>;
    badge?: boolean;
    caches?: unknown;
    fetch?: (req: unknown) => Promise<unknown>;
  } = {},
) {
  const handlers: Record<string, Handler> = {};
  const shown: Array<{ title: string; options: Record<string, any> }> = [];
  const setAppBadge = vi.fn(async () => undefined);
  const clearAppBadge = vi.fn(async () => undefined);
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
    },
    navigator: opts.badge === false ? {} : { setAppBadge, clearAppBadge },
    clients: { matchAll: async () => opts.windows ?? [], openWindow, claim: async () => undefined },
    skipWaiting: vi.fn(),
  };
  vm.runInNewContext(
    source,
    {
      self,
      caches: opts.caches ?? {},
      URL,
      Response,
      fetch: opts.fetch ?? vi.fn(async () => new Response('ok')),
      Promise,
    },
    { filename: 'sw.js' },
  );
  const waits: Promise<unknown>[] = [];
  const fire = async (type: string, e: Record<string, unknown>) => {
    handlers[type]?.({ ...e, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return { fire, shown, setAppBadge, clearAppBadge, openWindow, self, handlers };
}

describe('manifest', () => {
  it('is an installable standalone app with maskable icons', () => {
    expect(manifest).toMatchObject({ name: 'Guildwise', start_url: '/', scope: '/', display: 'standalone' });
    expect(manifest.icons.map((i: any) => `${i.sizes}/${i.purpose}`)).toEqual([
      '192x192/any',
      '512x512/any',
      '512x512/maskable',
    ]);
  });
});

describe('push', () => {
  it('shows the notification with tag and url and sets the app badge', async () => {
    const sw = load();
    await sw.fire('push', {
      data: {
        json: () => ({
          title: 'Approve TOY-3',
          body: 'Add login',
          tag: 'owner_approvals:c1',
          url: '/cards/TOY-3',
          badge: 4,
        }),
      },
    });
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0]?.title).toBe('Approve TOY-3');
    expect(sw.shown[0]?.options).toMatchObject({
      body: 'Add login',
      tag: 'owner_approvals:c1',
      renotify: true,
      data: { url: '/cards/TOY-3' },
    });
    expect(sw.setAppBadge).toHaveBeenCalledWith(4);
  });

  it('shows a watch-readable decision (40-character title, two sentences of 160) in full, and a tap opens the item', async () => {
    const id = '7f0c2a52-3d7e-4a39-9a65-0b1f3c6f1e11';
    const title = 'Approve GWP-123 · the design gate waits!';
    const body =
      'GWP-123 design waits for your approval: Watch-readable notifications. Ada advises approve: it meets all criteria and every unit test passed on it.';
    expect(title.length).toBe(40);
    expect(body.length).toBeLessThanOrEqual(160);
    expect(body.length).toBeGreaterThan(140);
    const sw = load();
    await sw.fire('push', {
      data: {
        json: () => ({
          title,
          body,
          url: `/desk#desk-item-${id}`,
          tag: `desk_blocking:${id}`,
          badge: 1,
          deskItemId: id,
        }),
      },
    });
    expect(sw.shown[0]?.title).toBe(title);
    expect(sw.shown[0]?.options.body).toBe(body);
    const data = sw.shown[0]?.options.data;
    const tap = load();
    await tap.fire('notificationclick', { action: '', notification: { close: vi.fn(), data } });
    expect(tap.openWindow).toHaveBeenCalledWith(`/desk#desk-item-${id}`);
  });

  it('clears the badge at zero and works where the badge API is missing', async () => {
    const sw = load();
    await sw.fire('push', {
      data: { json: () => ({ title: 'T', body: 'b', url: '/', tag: 't', badge: 0 }) },
    });
    expect(sw.clearAppBadge).toHaveBeenCalled();
    const bare = load({ badge: false });
    await bare.fire('push', {
      data: { json: () => ({ title: 'T', body: 'b', url: '/', tag: 't', badge: 2 }) },
    });
    expect(bare.shown).toHaveLength(1);
  });

  it('survives a payload that is not JSON', async () => {
    const sw = load();
    await sw.fire('push', {
      data: {
        json: () => {
          throw new Error('bad');
        },
        text: () => 'plain words',
      },
    });
    expect(sw.shown[0]?.options.body).toBe('plain words');
  });

  it('shows at most two buttons and keeps only same-origin confirm pages for them', async () => {
    const sw = load();
    await sw.fire('push', {
      data: {
        json: () => ({
          title: 'Ship it?',
          body: 'b',
          url: '/desk#desk-item-1',
          tag: 't',
          badge: 1,
          actions: [
            { action: 'approve', title: 'Approve', url: '/m/desk/tok1' },
            { action: 'reject', title: 'Reject', url: '/m/desk/tok2' },
            { action: 'third', title: 'Third', url: '/m/desk/tok3' },
          ],
        }),
      },
    });
    const o = sw.shown[0]?.options;
    expect(o?.actions).toEqual([
      { action: 'approve', title: 'Approve' },
      { action: 'reject', title: 'Reject' },
    ]);
    expect(o?.data.actions).toEqual({ approve: '/m/desk/tok1', reject: '/m/desk/tok2' });
    const evil = load();
    await evil.fire('push', {
      data: {
        json: () => ({
          title: 'T',
          body: '',
          url: '/',
          tag: 't',
          badge: 1,
          actions: [
            { action: 'approve', title: 'Approve', url: 'https://evil.example.org/m/desk/x' },
            { action: 'reject', title: 'Reject', url: '/api/desk/1/resolve' },
          ],
        }),
      },
    });
    expect(evil.shown[0]?.options.data.actions).toEqual({});
  });

  it('shows no buttons for a notification without actions', async () => {
    const sw = load();
    await sw.fire('push', { data: { json: () => ({ title: 'T', body: '', url: '/', tag: 't', badge: 1 }) } });
    expect(sw.shown[0]?.options.actions).toBeUndefined();
  });

  it('never opens another origin from a notification', async () => {
    const sw = load();
    await sw.fire('push', {
      data: { json: () => ({ title: 'T', body: '', url: 'https://evil.example.org/x', tag: 't', badge: 1 }) },
    });
    expect(sw.shown[0]?.options.data.url).toBe('/');
  });
});

describe('notificationclick', () => {
  const click = (url: string) => ({ notification: { close: vi.fn(), data: { url } } });

  it('focuses an open window and navigates it to the url', async () => {
    const navigate = vi.fn(async () => undefined);
    const win: Record<string, unknown> = { url: 'https://app.example.com/desk', navigate };
    win.focus = vi.fn(async () => win);
    const sw = load({ windows: [win] });
    await sw.fire('notificationclick', click('/cards/TOY-3'));
    expect(win.focus).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/cards/TOY-3');
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it('a button opens its confirm page, the body of the notification opens the Desk', async () => {
    const data = { url: '/desk#desk-item-1', actions: { approve: '/m/desk/tok1' } };
    const sw = load();
    await sw.fire('notificationclick', { action: 'approve', notification: { close: vi.fn(), data } });
    expect(sw.openWindow).toHaveBeenCalledWith('/m/desk/tok1');
    const body = load();
    await body.fire('notificationclick', { action: '', notification: { close: vi.fn(), data } });
    expect(body.openWindow).toHaveBeenCalledWith('/desk#desk-item-1');
    const unknown = load();
    await unknown.fire('notificationclick', { action: 'zzz', notification: { close: vi.fn(), data } });
    expect(unknown.openWindow).toHaveBeenCalledWith('/desk#desk-item-1');
  });

  it('opens a window when none is open', async () => {
    const sw = load();
    const e = click('/desk#desk-item-1');
    await sw.fire('notificationclick', e);
    expect(e.notification.close).toHaveBeenCalled();
    expect(sw.openWindow).toHaveBeenCalledWith('/desk#desk-item-1');
  });
});

describe('fetch', () => {
  it('leaves api calls and non-GET requests to the network', () => {
    const sw = load();
    const respondWith = vi.fn();
    const ev = (url: string, method = 'GET', mode = 'cors') => ({
      request: { url, method, mode },
      respondWith,
    });
    sw.handlers.fetch?.(ev('https://app.example.com/api/desk'));
    sw.handlers.fetch?.(ev('https://app.example.com/ws'));
    sw.handlers.fetch?.(ev('https://app.example.com/anything', 'POST'));
    sw.handlers.fetch?.(ev('https://cdn.example.org/lib.js'));
    expect(respondWith).not.toHaveBeenCalled();
    sw.handlers.fetch?.(ev('https://app.example.com/desk', 'GET', 'navigate'));
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  it('never intercepts the help videos, their captions or the manifest (including Range requests)', () => {
    const sw = load();
    const respondWith = vi.fn();
    const ev = (url: string, headers: Record<string, string> = {}) => ({
      request: { url, method: 'GET', mode: 'no-cors', headers: new Headers(headers) },
      respondWith,
    });
    sw.handlers.fetch?.(ev('https://app.example.com/videos/desk.mp4?v=abc', { range: 'bytes=0-' }));
    sw.handlers.fetch?.(ev('https://app.example.com/videos/desk.vtt'));
    sw.handlers.fetch?.(ev('https://app.example.com/videos/manifest.json'));
    sw.handlers.fetch?.(ev('https://app.example.com/other.mp4', { range: 'bytes=10-20' }));
    expect(respondWith).not.toHaveBeenCalled();
  });

  it('keeps a hashed asset only when the response is a complete 200 (not a failure, a 206 or an opaque one)', async () => {
    const put = vi.fn();
    const store = { match: async () => undefined, put };
    const responses = [
      { status: 200, type: 'basic', ok: true },
      { status: 404, type: 'basic', ok: false },
      { status: 206, type: 'basic', ok: true },
      { status: 200, type: 'opaque', ok: false },
    ].map((r) => ({ ...r, clone: () => r }));
    let n = 0;
    const sw = load({
      caches: { open: async () => store },
      fetch: async () => responses[n++],
    });
    for (let i = 0; i < responses.length; i++) {
      const respondWith = vi.fn();
      sw.handlers.fetch?.({
        request: { url: `https://app.example.com/assets/a${i}.js`, method: 'GET', mode: 'no-cors' },
        respondWith,
      });
      await respondWith.mock.calls[0]?.[0];
    }
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('only skips waiting when the page asks', async () => {
    const sw = load();
    sw.handlers.message?.({ data: { type: 'noop' } });
    expect(sw.self.skipWaiting).not.toHaveBeenCalled();
    sw.handlers.message?.({ data: { type: 'SKIP_WAITING' } });
    expect(sw.self.skipWaiting).toHaveBeenCalled();
  });
});

describe('answering from a notification', () => {
  const routine = {
    title: 'TOY-3: Keep the rule?',
    body: 'Details',
    tag: 'desk_blocking:i1',
    url: '/desk#desk-item-i1',
    deskItemId: 'i1',
    actions: [
      { action: 'approve', title: 'Approve', url: '/m/desk/tok1', mode: 'direct' },
      { action: 'reject', title: 'Reject', url: '/m/desk/tok2', mode: 'direct' },
      { action: 'not_now', title: 'Not now', url: '/desk#desk-item-i1', mode: 'not_now' },
    ],
  };
  const json = (status: number, body: unknown) =>
    ({ ok: status < 300, status, json: async () => body }) as unknown as Response;
  async function shownFor(payload: unknown, reply?: (url: string) => Promise<unknown>) {
    const calls: Array<{ url: string; body: unknown }> = [];
    const sw = load({
      fetch: async (url: unknown, init?: unknown) => {
        const i = init as { body?: string } | undefined;
        calls.push({ url: String(url), body: i?.body ? JSON.parse(i.body) : undefined });
        return reply ? reply(String(url)) : json(200, {});
      },
    });
    (sw.self.registration as Record<string, unknown>).pushManager = {
      getSubscription: async () => ({ endpoint: 'https://push/e1' }),
    };
    await sw.fire('push', { data: { json: () => payload } });
    return { sw, calls };
  }
  const click = (sw: ReturnType<typeof load>, action: string, n = sw.shown.length - 1) =>
    sw.fire('notificationclick', {
      action,
      notification: { close: () => undefined, data: sw.shown[n]?.options.data },
    });

  it('shows one answer and Not now where the browser allows two buttons', async () => {
    const { sw } = await shownFor(routine);
    expect(sw.shown[0]?.options.actions).toEqual([
      { action: 'approve', title: 'Approve' },
      { action: 'not_now', title: 'Not now' },
    ]);
  });

  it('a tap answers without opening a page and offers Undo with the same tag', async () => {
    const { sw, calls } = await shownFor(routine, async () =>
      json(200, {
        pendingId: 'p1',
        deskItemId: 'i1',
        outcome: 'approved',
        actionLabel: 'Approve',
        who: 'Atlas',
        undoToken: 'undo1',
        undoUntil: '2026-01-01T00:00:30Z',
      }),
    );
    await click(sw, 'approve');
    expect(calls[0]).toEqual({ url: '/api/m/desk/tok1/direct', body: { endpoint: 'https://push/e1' } });
    expect(sw.openWindow).not.toHaveBeenCalled();
    const answered = sw.shown.at(-1);
    expect(answered?.title).toBe('Approved');
    expect(answered?.options.body).toBe('Atlas carries on');
    expect(answered?.options.tag).toBe('desk_blocking:i1');
    expect(answered?.options.actions).toEqual([{ action: 'undo', title: 'Undo · 30 s' }]);
  });

  it('Undo shows the original again with fresh buttons; too late says so', async () => {
    let undoStatus = 200;
    const { sw, calls } = await shownFor(routine, async (url) =>
      url.includes('/undo/')
        ? json(undoStatus, {
            deskItemId: 'i1',
            title: 'TOY-3: Keep the rule?',
            body: 'Details',
            url: '/desk#desk-item-i1',
            actions: [{ action: 'approve', title: 'Approve', url: '/m/desk/tok9', mode: 'direct' }],
          })
        : json(200, { outcome: 'approved', who: 'Atlas', undoToken: 'undo1', deskItemId: 'i1' }),
    );
    await click(sw, 'approve');
    const answeredAt = sw.shown.length - 1;
    await click(sw, 'undo', answeredAt);
    expect(calls.at(-1)?.url).toBe('/api/m/desk/undo/undo1');
    expect(sw.shown.at(-1)?.title).toBe('TOY-3: Keep the rule?');
    expect(sw.shown.at(-1)?.options.data.actions).toEqual({ approve: '/m/desk/tok9' });
    undoStatus = 410;
    await click(sw, 'undo', answeredAt);
    expect(sw.shown.at(-1)?.title).toBe('Too late to undo');
    expect(sw.shown.at(-1)?.options.body).toBe('Atlas already has your answer. Open the Desk to see it.');
  });

  it('Not now only records it: nothing opens', async () => {
    const { sw, calls } = await shownFor(routine);
    await click(sw, 'not_now');
    expect(calls).toEqual([
      { url: '/api/m/desk/not-now', body: { deskItemId: 'i1', endpoint: 'https://push/e1' } },
    ]);
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it('Review opens the item on the Desk', async () => {
    const { sw, calls } = await shownFor({
      ...routine,
      actions: [
        { action: 'review', title: 'Review', url: '/desk#desk-item-i1', mode: 'review' },
        { action: 'not_now', title: 'Not now', url: '/desk#desk-item-i1', mode: 'not_now' },
      ],
    });
    await click(sw, 'review');
    expect(calls).toEqual([]);
    expect(sw.openWindow).toHaveBeenCalledWith('/desk#desk-item-i1');
  });

  it('signed out or switched off: the confirm page opens as before', async () => {
    for (const res of [json(401, {}), json(409, { error: { code: 'setting_off' } })]) {
      const { sw } = await shownFor(routine, async () => res);
      await click(sw, 'approve');
      expect(sw.openWindow).toHaveBeenCalledWith('/m/desk/tok1');
    }
  });

  it('a refused or offline tap says why and answers nothing', async () => {
    const cases: Array<[() => Promise<unknown>, string, string]> = [
      [
        async () => json(410, { error: { code: 'expired' } }),
        'This button expired',
        'Buttons last 15 minutes. Open the Desk to decide.',
      ],
      [
        async () => json(403, { error: { code: 'passkey_level' } }),
        'Needs your passkey',
        'Open it on your phone or computer to decide.',
      ],
      [
        async () => json(409, { error: { code: 'already_answered' } }),
        'Already decided',
        'Somebody decided this already. Open the Desk to see how.',
      ],
      [
        async () => Promise.reject(new Error('offline')),
        'Not answered',
        'You are offline. Nothing was answered.',
      ],
    ];
    for (const [reply, title, body] of cases) {
      const { sw } = await shownFor(routine, reply);
      await click(sw, 'approve');
      expect(sw.shown.at(-1)?.title).toBe(title);
      expect(sw.shown.at(-1)?.options.body).toBe(body);
      expect(sw.openWindow).not.toHaveBeenCalled();
    }
  });

  it('an answer button may not point outside the confirm links, nor Review outside the Desk', async () => {
    const { sw } = await shownFor({
      ...routine,
      actions: [
        { action: 'approve', title: 'Approve', url: '/api/cards/1/delete', mode: 'direct' },
        { action: 'review', title: 'Review', url: 'https://evil.example.com/desk', mode: 'review' },
      ],
    });
    expect(sw.shown[0]?.options.actions).toBeUndefined();
  });

  it('a test notification button only opens the devices page and posts nothing', async () => {
    const { sw, calls } = await shownFor({
      title: 'Test notification',
      body: 'Push notifications work on this device.',
      tag: 'test',
      url: '/settings',
      actions: [
        { action: 'test-approve', title: 'Approve', url: '/settings/devices', mode: 'test' },
        { action: 'test-notnow', title: 'Not now', url: '/settings/devices', mode: 'test' },
      ],
    });
    expect(sw.shown[0]?.options.actions.map((a: { title: string }) => a.title)).toEqual([
      'Approve',
      'Not now',
    ]);
    await click(sw, 'test-approve');
    expect(calls).toEqual([]);
    expect(sw.openWindow).toHaveBeenCalledWith('/settings/devices');
  });

  it('a test button may point nowhere but the devices page', async () => {
    const { sw } = await shownFor({
      ...routine,
      actions: [
        { action: 'test-approve', title: 'Approve', url: '/m/desk/tok1', mode: 'test' },
        { action: 'test-review', title: 'Review', url: '/desk', mode: 'test' },
      ],
    });
    expect(sw.shown[0]?.options.actions).toBeUndefined();
  });
});
