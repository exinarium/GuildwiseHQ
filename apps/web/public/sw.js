/* Guildwise service worker: installable shell, offline page, Web Push. Served from the web root (scope /).
 * It never caches /api, /ws, /videos or HTML: pages always come from the network; only the hashed build assets are kept.
 * The help videos come from the media container through the app server: they are big, requested with Range and may be
 * missing (media service down), so a failed, partial or opaque response is never stored. */
const VERSION = 'v2';
const SHELL = `guildwise-shell-${VERSION}`;
const ASSETS = `guildwise-assets-${VERSION}`;
const OFFLINE_URL = '/offline.html';
const PRECACHE = [OFFLINE_URL, '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  // No automatic skipWaiting: the page shows "Update available" and asks for it (message below).
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL, ASSETS]);
      for (const key of await caches.keys())
        if (key.startsWith('guildwise-') && !keep.has(key)) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Live data and sockets are never cached.
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith('/ws')) return;
  // Videos, captions and their manifest: straight to the network (the browser's HTTP cache handles the immutable URLs).
  if (url.pathname.startsWith('/videos/') || (req.headers && req.headers.get('range'))) return;

  if (req.mode === 'navigate') {
    // Network first; a failed navigation shows the offline page.
    event.respondWith(fetch(req).catch(async () => (await caches.match(OFFLINE_URL)) || Response.error()));
    return;
  }
  // Hashed build assets never change under their name: cache first.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(ASSETS).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        // Only a complete, same-origin 200: never a failure, a partial (206) or an opaque response.
        if (res.status === 200 && res.type !== 'opaque') cache.put(req, res.clone());
        return res;
      }),
    );
  }
});

function safeUrl(raw) {
  try {
    const u = new URL(raw || '/', self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search + u.hash : '/';
  } catch (e) {
    return '/';
  }
}

/**
 * Where each kind of button may point: answers only to a confirm link, Review / Not now only to the Desk, and the
 * buttons of a test notification only to the devices page.
 */
const MODES = ['confirm', 'direct', 'review', 'not_now', 'test', 'undo'];
function allowed(url, mode) {
  if (mode === 'test') return url === '/settings/devices';
  if (mode === 'review' || mode === 'not_now' || mode === 'undo') return url.indexOf('/desk') === 0;
  return url.indexOf('/m/desk/') === 0;
}

/** The buttons a payload may have: same-origin only, at most three (answers, then Not now). */
function cleanActions(actions) {
  const out = [];
  const list = Array.isArray(actions) ? actions : [];
  // An older payload (no modes) keeps its two confirm links, exactly as before.
  const max = list.some((a) => a && a.mode) ? 3 : 2;
  for (const a of list.slice(0, max)) {
    if (!a || typeof a.action !== 'string' || typeof a.title !== 'string') continue;
    const mode = MODES.indexOf(a.mode) >= 0 ? a.mode : 'confirm';
    const url = safeUrl(a.url);
    if (allowed(url, mode)) out.push({ action: a.action, title: a.title, url, mode });
  }
  return out;
}

/** Action id -> confirm page. Only same-origin /m/desk/<token> links are kept: a payload cannot send a button anywhere else. */
function confirmLinks(actions) {
  const out = {};
  for (const a of actions) out[a.action] = a.url;
  return out;
}

function modesOf(actions) {
  const out = {};
  for (const a of actions) out[a.action] = a.mode;
  return out;
}

/** What the browser shows: with a Not now, the first answers that fit and then Not now; otherwise the first ones. */
function shownButtons(actions) {
  const max = Math.min(3, (self.Notification && self.Notification.maxActions) || 2);
  const notNow = actions.filter((a) => a.mode === 'not_now');
  const rest = actions.filter((a) => a.mode !== 'not_now');
  const pick = notNow.length
    ? rest.slice(0, Math.max(0, max - 1)).concat(notNow.slice(0, 1))
    : rest.slice(0, max);
  return pick.map((a) => ({ action: a.action, title: a.title }));
}

function notificationOf(data) {
  const actions = cleanActions(data.actions);
  const url = safeUrl(data.url);
  const options = {
    body: data.body || '',
    tag: data.tag || undefined,
    // A newer notice with the same tag replaces the old one on the lock screen and still alerts.
    renotify: !!data.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: {
      url,
      actions: confirmLinks(actions),
      modes: modesOf(actions),
      deskItemId: typeof data.deskItemId === 'string' ? data.deskItemId : undefined,
      original: { title: data.title || 'Guildwise', body: data.body || '', tag: data.tag || undefined, url },
    },
  };
  // An answer given from the watch: its Undo button undoes the held answer (absent on every other push).
  if (typeof data.undoToken === 'string') {
    options.data.undoToken = data.undoToken;
    if (typeof data.undoUntil === 'string') options.data.undoUntil = data.undoUntil;
    if (typeof data.who === 'string') options.data.who = data.who;
  }
  const buttons = shownButtons(actions);
  if (buttons.length) options.actions = buttons;
  return options;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Guildwise';
  const tasks = [self.registration.showNotification(title, notificationOf(data))];
  if (typeof data.badge === 'number' && self.navigator && 'setAppBadge' in self.navigator) {
    tasks.push(
      (data.badge > 0 ? self.navigator.setAppBadge(data.badge) : self.navigator.clearAppBadge()).catch(
        () => undefined,
      ),
    );
  }
  event.waitUntil(Promise.all(tasks));
});

async function openOrFocus(target) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find((c) => c.url.startsWith(self.location.origin)) || null;
  if (existing) {
    try {
      const focused = await existing.focus();
      if (focused && 'navigate' in focused) {
        await focused.navigate(target);
        return;
      }
    } catch (e) {
      /* fall through to a new window */
    }
  }
  await self.clients.openWindow(target);
}

/** POST JSON to our own API with the session cookie; null when offline or after 10 seconds. */
async function post(path, body) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 10000) : null;
  try {
    return await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctl ? ctl.signal : undefined,
    });
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function endpointOf() {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    return sub ? sub.endpoint : undefined;
  } catch (e) {
    return undefined;
  }
}

async function readJson(res) {
  try {
    return await res.json();
  } catch (e) {
    return {};
  }
}

/** The words of a notification that tells the person why nothing was answered. */
const FAILED = {
  expired: ['This button expired', 'Buttons last 15 minutes. Open the Desk to decide.'],
  used: ['Already used', 'This button works once. Open the Desk to see what happened.'],
  link_used: ['Already used', 'This button works once. Open the Desk to see what happened.'],
  already_answered: ['Already decided', 'Somebody decided this already. Open the Desk to see how.'],
  pending: ['Already decided', 'Somebody decided this already. Open the Desk to see how.'],
  passkey_level: ['Needs your passkey', 'Open it on your phone or computer to decide.'],
  offline: ['Not answered', 'You are offline. Nothing was answered.'],
  other: ['Not answered', 'You can no longer answer this. Open the Desk to see it.'],
};

function showInfo(words, d, extra) {
  const o = d.original || {};
  return self.registration.showNotification(words[0], {
    body: words[1],
    tag: o.tag,
    renotify: false,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: Object.assign({ url: d.url || o.url || '/desk', actions: {}, modes: {}, original: o }, extra || {}),
    ...(extra && extra.buttons ? { actions: extra.buttons } : {}),
  });
}

const deskUrlOf = (d) => (d.deskItemId ? `/desk#desk-item-${d.deskItemId}` : d.url || '/desk');

async function answerDirect(d, url) {
  const res = await post(`/api${url}/direct`, { endpoint: await endpointOf() });
  if (!res) return showInfo(FAILED.offline, d);
  // Signed out on this device, or the switch is off: the confirm page as before (it signs in first).
  if (res.status === 401) return openOrFocus(url);
  const body = await readJson(res);
  const code = body && body.error && body.error.code;
  if (res.status === 409 && code === 'setting_off') return openOrFocus(url);
  if (!res.ok) return showInfo(FAILED[code] || FAILED.other, d);
  const title =
    body.outcome === 'approved'
      ? 'Approved'
      : body.outcome === 'rejected'
        ? 'Rejected'
        : `Answered: ${body.actionLabel}`;
  return showInfo([title, `${body.who || 'The team'} carries on`], d, {
    url: deskUrlOf(d),
    deskItemId: body.deskItemId,
    undoToken: body.undoToken,
    undoUntil: body.undoUntil,
    who: body.who || 'The team',
    modes: { undo: 'undo' },
    buttons: [{ action: 'undo', title: 'Undo · 30 s' }],
  });
}

async function undoAnswer(d) {
  const res = await post(`/api/m/desk/undo/${encodeURIComponent(d.undoToken || '')}`, {});
  if (!res) return showInfo(['Could not undo', 'You are offline. Open the Desk to undo it there.'], d);
  if (res.status === 401) return openOrFocus(deskUrlOf(d));
  if (!res.ok)
    return showInfo(
      ['Too late to undo', `${d.who || 'The team'} already has your answer. Open the Desk to see it.`],
      d,
    );
  const body = await readJson(res);
  const o = d.original || {};
  // The original notification again, with fresh buttons (the old ones were spent).
  return self.registration.showNotification(
    body.title || o.title || 'Guildwise',
    notificationOf({
      title: body.title || o.title,
      body: body.body || o.body,
      url: body.url || o.url,
      tag: o.tag,
      actions: body.actions,
      deskItemId: body.deskItemId,
    }),
  );
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const mode = (event.action && d.modes && d.modes[event.action]) || (event.action ? 'confirm' : 'open');
  const link = event.action && d.actions && d.actions[event.action];
  event.waitUntil(
    (async () => {
      if (mode === 'not_now') {
        // Nothing changes on the item and no passkey is ever asked: it is only recorded.
        if (d.deskItemId)
          await post('/api/m/desk/not-now', { deskItemId: d.deskItemId, endpoint: await endpointOf() });
        return;
      }
      if (mode === 'direct' && link) return answerDirect(d, safeUrl(link));
      if (mode === 'undo') return undoAnswer(d);
      if (mode === 'review') return openOrFocus(safeUrl(link || deskUrlOf(d)));
      // a test button changes nothing: it only opens the devices page
      if (mode === 'test') return openOrFocus(safeUrl(link || '/settings/devices'));
      // a button opens its own confirm page; a tap on the notification itself opens the Desk (or the card) as before
      return openOrFocus(safeUrl(link || d.url));
    })(),
  );
});
