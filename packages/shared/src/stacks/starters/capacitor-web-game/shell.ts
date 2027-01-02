/**
 * The app shell that runs inside the game page: classic scripts loaded before any game script. Each file adds its
 * pieces to `GameShellParts` (pure factories, unit-tested with node:test in the project); `shell.js` installs them.
 * The text holds no web address at all, and no placeholder in braces.
 */

const SETTINGS = String.raw`(function (root) {
  'use strict';
  // The grown-up question is off in every new project. A card that needs it turns it on here.
  root.GameShellSettings = { parentGate: { enabled: false } };
})(this);
`;

const NET = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});

  /** True for an address inside the app (same origin), data: and blob:. */
  parts.isLocal = function (url, base) {
    if (url === undefined || url === null) return true;
    try {
      var u = new URL(String(url), base);
      if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
      // compare scheme and host: the app's own scheme (capacitor:) has no web origin
      var b = new URL(base);
      return u.protocol === b.protocol && u.host === b.host;
    } catch (e) {
      return false;
    }
  };

  /** Refuses every request that leaves the app: fetch, XHR, WebSocket, EventSource and sendBeacon. */
  parts.installNet = function (win) {
    var base = function () {
      return win.location.href;
    };
    var refuse = function (url) {
      if (win.console) win.console.warn('[shell] blocked a request outside the app: ' + url);
    };
    if (typeof win.fetch === 'function') {
      var fetchOrig = win.fetch.bind(win);
      win.fetch = function (input, init) {
        var url = typeof input === 'string' || input instanceof URL ? String(input) : input && input.url;
        if (!parts.isLocal(url, base())) {
          refuse(url);
          return Promise.reject(new TypeError('This app works without a network.'));
        }
        return fetchOrig(input, init);
      };
    }
    if (win.XMLHttpRequest) {
      var open = win.XMLHttpRequest.prototype.open;
      win.XMLHttpRequest.prototype.open = function (method, url) {
        if (!parts.isLocal(url, base())) {
          refuse(url);
          throw new TypeError('This app works without a network.');
        }
        return open.apply(this, arguments);
      };
    }
    ['WebSocket', 'EventSource'].forEach(function (name) {
      if (!win[name]) return;
      win[name] = function (url) {
        refuse(url);
        throw new TypeError('This app works without a network.');
      };
    });
    if (win.navigator && typeof win.navigator.sendBeacon === 'function') {
      win.navigator.sendBeacon = function (url) {
        refuse(url);
        return false;
      };
    }
  };
})(this);
`;

const LINKS = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});

  /** No links out of the app: clicks on outside links, new windows and window.open are cancelled. */
  parts.installLinks = function (win) {
    var warn = function (url) {
      if (win.console) win.console.warn('[shell] a link out of the app was stopped: ' + url);
    };
    win.document.addEventListener(
      'click',
      function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        if (a.target === '_blank' || !parts.isLocal(a.href, win.location.href)) {
          e.preventDefault();
          warn(a.href);
        }
      },
      true,
    );
    win.open = function (url) {
      warn(url);
      return null;
    };
  };
})(this);
`;

const SAVE = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});
  var KEY = 'game-save';
  var FLAG = 'game-save-restored';

  /**
   * Mirrors localStorage into the app's own storage (Preferences), so saves survive the system clearing the web view.
   * opts: storage, prefs (get/set), session, reload, delayMs, setTimer, clearTimer, proto (Storage.prototype).
   */
  parts.createSaveMirror = function (opts) {
    var storage = opts.storage;
    var prefs = opts.prefs;
    var delay = opts.delayMs === undefined ? 300 : opts.delayMs;
    var setTimer = opts.setTimer || setTimeout;
    var clearTimer = opts.clearTimer || clearTimeout;
    var timer = null;
    var setItem = storage.setItem;

    function snapshot() {
      var o = {};
      for (var i = 0; i < storage.length; i++) {
        var k = storage.key(i);
        if (k !== null) o[k] = storage.getItem(k);
      }
      return o;
    }
    function flush() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      return prefs.set({ key: KEY, value: JSON.stringify(snapshot()) });
    }
    function schedule() {
      if (timer !== null) clearTimer(timer);
      timer = setTimer(flush, delay);
    }
    function wrap(target) {
      ['setItem', 'removeItem', 'clear'].forEach(function (m) {
        var orig = target[m];
        target[m] = function () {
          var r = orig.apply(this, arguments);
          if (this === storage) schedule();
          return r;
        };
      });
    }
    /** Puts a saved snapshot back when the game's storage is empty; reloads once so the game reads it. */
    function restore() {
      if (storage.length > 0 || opts.session.getItem(FLAG)) return Promise.resolve(false);
      return prefs.get({ key: KEY }).then(function (r) {
        var data = {};
        try {
          data = r && r.value ? JSON.parse(r.value) : {};
        } catch (e) {
          data = {};
        }
        var keys = Object.keys(data);
        if (keys.length === 0) return false;
        keys.forEach(function (k) {
          setItem.call(storage, k, data[k]);
        });
        opts.session.setItem(FLAG, '1');
        opts.reload();
        return true;
      });
    }
    wrap(opts.proto || storage);
    return { flush: flush, restore: restore, snapshot: snapshot };
  };

  /** GameShell.save: a small JSON store for new games (plain localStorage, mirrored like the rest). */
  parts.createSaveApi = function (storage) {
    return {
      get: function (key, fallback) {
        var v = storage.getItem(key);
        if (v === null) return fallback;
        try {
          return JSON.parse(v);
        } catch (e) {
          return fallback;
        }
      },
      set: function (key, value) {
        storage.setItem(key, JSON.stringify(value));
      },
    };
  };
})(this);
`;

const AUDIO = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});

  /**
   * Sound starts only after the first touch and stops while the app is in the background or paused.
   * hide(reason) / show(reason): sound comes back when no reason is left.
   */
  parts.createAudioGate = function (win) {
    var contexts = [];
    var media = [];
    var queued = [];
    var reasons = {};
    var stoppedContexts = [];
    var stoppedMedia = [];
    var unlocked = false;

    function quiet() {
      return !unlocked || Object.keys(reasons).length > 0;
    }
    function track(ctx) {
      contexts.push(ctx);
      if (quiet() && typeof ctx.suspend === 'function') ctx.suspend();
      return ctx;
    }
    ['AudioContext', 'webkitAudioContext'].forEach(function (name) {
      var Orig = win[name];
      if (typeof Orig !== 'function') return;
      win[name] = new Proxy(Orig, {
        construct: function (target, args, newTarget) {
          return track(Reflect.construct(target, args, newTarget));
        },
      });
    });
    var proto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
    var play = proto && proto.play;
    if (play) {
      proto.play = function () {
        var el = this;
        if (media.indexOf(el) < 0) media.push(el);
        if (!quiet()) return play.apply(el, arguments);
        return new Promise(function (resolve, reject) {
          queued.push({ el: el, resolve: resolve, reject: reject });
        });
      };
    }
    function startQueued() {
      var list = queued;
      queued = [];
      list.forEach(function (q) {
        play.call(q.el).then(q.resolve, q.reject);
      });
    }
    function unlock() {
      unlocked = true;
      if (quiet()) return;
      contexts.forEach(function (c) {
        if (c.state === 'suspended') c.resume();
      });
      startQueued();
    }
    function hide(reason) {
      var first = Object.keys(reasons).length === 0;
      reasons[reason || 'hidden'] = true;
      if (!first || !unlocked) return;
      stoppedContexts = contexts.filter(function (c) {
        return c.state === 'running';
      });
      stoppedContexts.forEach(function (c) {
        c.suspend();
      });
      stoppedMedia = media.filter(function (m) {
        return !m.paused;
      });
      stoppedMedia.forEach(function (m) {
        m.pause();
      });
    }
    function show(reason) {
      delete reasons[reason || 'hidden'];
      if (quiet()) return;
      stoppedContexts.forEach(function (c) {
        c.resume();
      });
      stoppedMedia.forEach(function (m) {
        play.call(m);
      });
      stoppedContexts = [];
      stoppedMedia = [];
      startQueued();
    }
    function state() {
      return {
        unlocked: unlocked,
        contexts: contexts.map(function (c) {
          return c.state;
        }),
        playing: media.filter(function (m) {
          return !m.paused;
        }).length,
      };
    }
    function listen(doc) {
      // every touch counts until the sound runs: a web view may refuse the first resume
      var onGesture = function () {
        unlock();
      };
      ['pointerdown', 'pointerup', 'touchend', 'mousedown', 'keydown'].forEach(function (t) {
        doc.addEventListener(t, onGesture, true);
      });
      doc.addEventListener('visibilitychange', function () {
        if (doc.visibilityState === 'hidden') hide('hidden');
        else show('hidden');
      });
    }
    return { unlock: unlock, hide: hide, show: show, state: state, listen: listen, track: track };
  };
})(this);
`;

const LIFECYCLE = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});

  /**
   * The Android back button. The game may handle it (GameShell.onBack returns true). Otherwise the first press opens
   * the pause screen and stops the sound, the next press closes it. Only the Leave button closes the app.
   */
  parts.createBackHandler = function (o) {
    return function onBack() {
      if (o.game && typeof o.game.onBack === 'function' && o.game.onBack() === true) return 'game';
      if (o.overlay.isOpen()) {
        o.overlay.close();
        o.audio.show('paused');
        return 'resumed';
      }
      o.overlay.open();
      o.audio.hide('paused');
      return 'paused';
    };
  };

  /** The pause screen: "Paused", a big Play button and a Leave button. */
  parts.createOverlay = function (doc, onPlay, onLeave) {
    var el = null;
    function button(text, action) {
      var b = doc.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.addEventListener('click', action);
      return b;
    }
    return {
      isOpen: function () {
        return el !== null;
      },
      open: function () {
        if (el) return;
        el = doc.createElement('div');
        el.className = 'gw-pause';
        el.setAttribute('role', 'dialog');
        var h = doc.createElement('p');
        h.textContent = 'Paused';
        el.appendChild(h);
        el.appendChild(button('Play', onPlay));
        el.appendChild(button('Leave', onLeave));
        doc.body.appendChild(el);
      },
      close: function () {
        if (el && el.parentNode) el.parentNode.removeChild(el);
        el = null;
      },
    };
  };
})(this);
`;

const PARENT_GATE = String.raw`(function (root) {
  'use strict';
  var parts = (root.GameShellParts = root.GameShellParts || {});
  var WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

  /** A task for a grown-up: two numbers written in words, four answers to choose from. */
  parts.makeParentTask = function (random) {
    var r = random || Math.random;
    var a = 3 + Math.floor(r() * 7);
    var b = 3 + Math.floor(r() * 7);
    var answer = a * b;
    var choices = [answer];
    var step = 1;
    while (choices.length < 4) {
      var c = answer + (choices.length % 2 ? step : -step) * (a > 5 ? 1 : 2);
      if (c > 0 && choices.indexOf(c) < 0) choices.push(c);
      step++;
    }
    choices.sort(function (x, y) {
      return x - y;
    });
    return { question: WORDS[a] + ' times ' + WORDS[b], answer: answer, choices: choices };
  };

  /** GameShell.askParent({ reason }): resolves false at once while the question is switched off (the default). */
  parts.createParentGate = function (settings, doc, random) {
    return function askParent(req) {
      if (!settings || !settings.parentGate || settings.parentGate.enabled !== true) return Promise.resolve(false);
      return new Promise(function (resolve) {
        var wrong = 0;
        var box = doc.createElement('div');
        box.className = 'gw-parent';
        box.setAttribute('role', 'dialog');
        function close(ok) {
          if (box.parentNode) box.parentNode.removeChild(box);
          resolve(ok);
        }
        function draw() {
          var t = parts.makeParentTask(random);
          box.textContent = '';
          var p = doc.createElement('p');
          p.textContent =
            'For grown-ups' + (req && req.reason ? ': ' + req.reason : '') + '. What is ' + t.question + '?';
          box.appendChild(p);
          t.choices.forEach(function (c) {
            var b = doc.createElement('button');
            b.type = 'button';
            b.textContent = String(c);
            b.addEventListener('click', function () {
              if (c === t.answer) return close(true);
              wrong++;
              if (wrong >= 3) return close(false);
              draw();
            });
            box.appendChild(b);
          });
          var x = doc.createElement('button');
          x.type = 'button';
          x.textContent = 'Close';
          x.addEventListener('click', function () {
            close(false);
          });
          box.appendChild(x);
        }
        draw();
        doc.body.appendChild(box);
      });
    };
  };
})(this);
`;

const SHELL = String.raw`(function (root) {
  'use strict';
  var parts = root.GameShellParts;
  var settings = root.GameShellSettings || { parentGate: { enabled: false } };
  var cap = root.Capacitor;
  var native = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  var plugins = (cap && cap.Plugins) || {};

  parts.installNet(root);
  parts.installLinks(root);
  var audio = parts.createAudioGate(root);
  audio.listen(root.document);

  var shell = {
    audio: { state: audio.state },
    save: parts.createSaveApi(root.localStorage),
    askParent: parts.createParentGate(settings, root.document),
    openLink: function (url) {
      // Links out are not part of this app. A later change adds them deliberately, behind the grown-up question.
      return shell.askParent({ reason: 'open ' + url }).then(function () {
        return false;
      });
    },
    onBack: null,
  };
  root.GameShell = shell;

  // Rotation: some games only listen to resize; keep the real height in a variable for old web views.
  var setHeight = function () {
    root.document.documentElement.style.setProperty('--gw-vh', root.innerHeight + 'px');
  };
  setHeight();
  root.addEventListener('resize', setHeight);
  root.addEventListener('orientationchange', function () {
    setTimeout(function () {
      setHeight();
      root.dispatchEvent(new Event('resize'));
    }, 100);
  });

  var mirror = null;
  if (native && plugins.Preferences) {
    mirror = parts.createSaveMirror({
      storage: root.localStorage,
      prefs: plugins.Preferences,
      session: root.sessionStorage,
      reload: function () {
        root.location.reload();
      },
      proto: root.Storage && root.Storage.prototype,
    });
    mirror.restore();
    root.addEventListener('pagehide', function () {
      mirror.flush();
    });
  }

  var App = plugins.App;
  if (native && App) {
    var overlay;
    var onBack = parts.createBackHandler({
      game: shell,
      audio: audio,
      overlay: {
        isOpen: function () {
          return overlay.isOpen();
        },
        open: function () {
          overlay.open();
        },
        close: function () {
          overlay.close();
        },
      },
    });
    overlay = parts.createOverlay(
      root.document,
      function () {
        overlay.close();
        audio.show('paused');
      },
      function () {
        App.exitApp();
      },
    );
    App.addListener('backButton', onBack);
    App.addListener('pause', function () {
      audio.hide('background');
      if (mirror) mirror.flush();
    });
    App.addListener('resume', function () {
      audio.show('background');
    });
  }
})(this);
`;

const SAFE_AREA = String.raw`:root {
  --gw-safe-top: env(safe-area-inset-top, 0px);
  --gw-safe-right: env(safe-area-inset-right, 0px);
  --gw-safe-bottom: env(safe-area-inset-bottom, 0px);
  --gw-safe-left: env(safe-area-inset-left, 0px);
}
:where(html, body) {
  margin: 0;
  height: 100%;
  overscroll-behavior: none;
}
:where(body) {
  box-sizing: border-box;
  padding: var(--gw-safe-top) var(--gw-safe-right) var(--gw-safe-bottom) var(--gw-safe-left);
  touch-action: manipulation;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
}
:where(body > canvas) {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  margin: auto;
}
.gw-pause,
.gw-parent {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  background: rgba(0, 0, 0, 0.75);
  color: #fff;
  font:
    24px system-ui,
    sans-serif;
}
.gw-pause button,
.gw-parent button {
  min-width: 160px;
  min-height: 56px;
  font: inherit;
  border-radius: 16px;
  border: 0;
}
`;

const TEST_NET = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const BASE = 'capacitor://localhost/index.html';

test('only addresses inside the app are local', () => {
  const { isLocal } = load(['net.js']);
  assert.equal(isLocal('/img/a.png', BASE), true);
  assert.equal(isLocal('sounds/pop.wav', BASE), true);
  assert.equal(isLocal('data:text/plain,hi', BASE), true);
  assert.equal(isLocal('//cdn.example.com/x.js', BASE), false);
  assert.equal(isLocal('wss:' + '//example.com', BASE), false);
});

test('fetch, XHR, WebSocket and sendBeacon refuse outside addresses', async () => {
  const calls = [];
  function Xhr() {}
  Xhr.prototype.open = function (m, u) {
    calls.push(u);
  };
  const win = {
    location: { href: BASE },
    console: { warn() {} },
    fetch: async (u) => calls.push(u),
    XMLHttpRequest: Xhr,
    WebSocket() {},
    navigator: { sendBeacon: () => true },
  };
  load(['net.js']).installNet(win);
  await win.fetch('level1.json');
  await assert.rejects(win.fetch('ftp:' + '//example.com/x'));
  new win.XMLHttpRequest().open('GET', 'level2.json');
  assert.throws(() => new win.XMLHttpRequest().open('GET', '//example.com/y'));
  assert.throws(() => new win.WebSocket('wss:' + '//example.com'));
  assert.equal(win.navigator.sendBeacon('//example.com'), false);
  assert.deepEqual(calls, ['level1.json', 'level2.json']);
});
`;

const TEST_SAVE = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

function memoryStorage() {
  const m = new Map();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      m.set(k, String(v));
    },
    removeItem(k) {
      m.delete(k);
    },
    clear() {
      m.clear();
    },
  };
}

function setup(saved) {
  const prefs = {
    value: saved,
    async get() {
      return { value: this.value ?? null };
    },
    async set(o) {
      this.value = o.value;
    },
  };
  const storage = memoryStorage();
  const session = memoryStorage();
  const timers = [];
  let reloads = 0;
  const mirror = load(['save.js']).createSaveMirror({
    storage,
    prefs,
    session,
    reload: () => reloads++,
    setTimer: (f) => timers.push(f),
    clearTimer: () => {},
  });
  return { prefs, storage, session, timers, mirror, reloads: () => reloads };
}

test('every change is mirrored after a short wait, and at once on flush', async () => {
  const s = setup();
  s.storage.setItem('best', '7');
  assert.equal(s.timers.length, 1);
  await s.timers[0]();
  assert.deepEqual(JSON.parse(s.prefs.value), { best: '7' });
  s.storage.removeItem('best');
  await s.mirror.flush();
  assert.deepEqual(JSON.parse(s.prefs.value), {});
});

test('a lost save is put back once and the page reloads once', async () => {
  const s = setup(JSON.stringify({ best: '9' }));
  assert.equal(await s.mirror.restore(), true);
  assert.equal(s.storage.getItem('best'), '9');
  assert.equal(s.reloads(), 1);
  s.storage.clear();
  assert.equal(await s.mirror.restore(), false);
  assert.equal(s.reloads(), 1);
});

test('nothing is restored over a save the game still has', async () => {
  const s = setup(JSON.stringify({ best: '1' }));
  s.storage.setItem('best', '5');
  assert.equal(await s.mirror.restore(), false);
  assert.equal(s.storage.getItem('best'), '5');
});

test('the save api stores JSON', () => {
  const storage = memoryStorage();
  const api = load(['save.js']).createSaveApi(storage);
  api.set('level', { n: 3 });
  assert.deepEqual(api.get('level'), { n: 3 });
  assert.equal(api.get('missing', 0), 0);
});
`;

const TEST_AUDIO = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

class FakeContext {
  constructor() {
    this.state = 'running';
  }
  suspend() {
    this.state = 'suspended';
    return Promise.resolve();
  }
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
}
function FakeMedia() {
  this.paused = true;
}
FakeMedia.prototype.play = function () {
  this.paused = false;
  return Promise.resolve();
};
FakeMedia.prototype.pause = function () {
  this.paused = true;
};

function setup() {
  const win = { AudioContext: FakeContext, HTMLMediaElement: FakeMedia };
  const gate = load(['audio.js']).createAudioGate(win);
  return { win, gate };
}

test('no sound before the first touch', async () => {
  const { win, gate } = setup();
  const ctx = new win.AudioContext();
  assert.ok(ctx instanceof FakeContext);
  assert.equal(ctx.state, 'suspended');
  const el = new win.HTMLMediaElement();
  const p = el.play();
  assert.equal(el.paused, true);
  gate.unlock();
  await p;
  assert.equal(ctx.state, 'running');
  assert.equal(el.paused, false);
  assert.deepEqual(gate.state(), { unlocked: true, contexts: ['running'], playing: 1 });
});

test('hidden stops the sound and visible brings back only what was stopped', () => {
  const { win, gate } = setup();
  gate.unlock();
  const a = new win.AudioContext();
  const b = new win.AudioContext();
  b.suspend();
  gate.hide('hidden');
  assert.deepEqual(gate.state().contexts, ['suspended', 'suspended']);
  gate.hide('paused');
  gate.show('hidden');
  assert.equal(a.state, 'suspended');
  gate.show('paused');
  assert.equal(a.state, 'running');
  assert.equal(b.state, 'suspended');
});
`;

const TEST_BACK = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

function setup(game) {
  let open = false;
  const log = [];
  const handler = load(['lifecycle.js']).createBackHandler({
    game,
    overlay: {
      isOpen: () => open,
      open: () => {
        open = true;
      },
      close: () => {
        open = false;
      },
    },
    audio: { hide: (r) => log.push('hide ' + r), show: (r) => log.push('show ' + r) },
  });
  return { handler, log, isOpen: () => open };
}

test('the first press pauses, the next press resumes, the app never closes', () => {
  const s = setup({ onBack: null });
  assert.equal(s.handler(), 'paused');
  assert.equal(s.isOpen(), true);
  assert.equal(s.handler(), 'resumed');
  assert.equal(s.isOpen(), false);
  assert.deepEqual(s.log, ['hide paused', 'show paused']);
});

test('the game can handle the press itself', () => {
  const s = setup({ onBack: () => true });
  assert.equal(s.handler(), 'game');
  assert.equal(s.isOpen(), false);
});

test('a game handler that returns false falls back to the pause screen', () => {
  const s = setup({ onBack: () => false });
  assert.equal(s.handler(), 'paused');
});
`;

const TEST_GATE = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

test('the grown-up question is off by default and answers no without drawing', async () => {
  const parts = load(['settings.js', 'parent-gate.js']);
  const doc = {
    createElement() {
      throw new Error('drew something');
    },
  };
  const ask = parts.createParentGate(parts.settings, doc);
  assert.equal(parts.settings.parentGate.enabled, false);
  assert.equal(await ask({ reason: 'test' }), false);
});

test('a task has four different answers, one of them right, written in words', () => {
  const parts = load(['parent-gate.js']);
  for (let i = 0; i < 20; i++) {
    const seq = [i / 20, ((i * 7) % 20) / 20];
    const t = parts.makeParentTask(() => seq.shift() ?? 0.5);
    assert.equal(new Set(t.choices).size, 4);
    assert.ok(t.choices.includes(t.answer));
    assert.match(t.question, /^[a-z]+ times [a-z]+$/);
  }
});
`;

const TEST_LOAD = String.raw`import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Runs shell files with a fresh object as their window and returns their parts (and the settings). */
export function load(files) {
  const win = {};
  for (const f of files) new Function(readFileSync(join(here, '..', f), 'utf8')).call(win);
  return Object.assign({}, win.GameShellParts, { settings: win.GameShellSettings });
}
`;

const TEST_ANDROID = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileSdk, javaMajor, missing, platformDirs, platformPackage } from '../../scripts/android-needs.mjs';

test('reads the compile SDK the way Capacitor writes it, and with a minor level', () => {
  const vars = 'ext {\n    minSdkVersion = 24\n    compileSdkVersion = 37\n}';
  assert.deepEqual(compileSdk(vars), { api: '37', minor: '0' });
  assert.deepEqual(compileSdk('compileSdk = release(37) { minorApiLevel = 2 }'), { api: '37', minor: '2' });
  assert.equal(compileSdk('nothing here'), null);
});

test('names the platform package and the folders it may be in', () => {
  assert.equal(platformPackage({ api: '37', minor: '0' }), 'platforms;android-37.0');
  assert.deepEqual(platformDirs({ api: '37', minor: '0' }), ['android-37.0', 'android-37']);
  assert.deepEqual(platformDirs({ api: '37', minor: '2' }), ['android-37.2']);
});

test('reads the Java major version', () => {
  assert.equal(javaMajor('openjdk version "21.0.13" 2026-10-20 LTS'), 21);
  assert.equal(javaMajor('openjdk version "17.0.15" 2025-04-15'), 17);
  assert.equal(javaMajor('java version "1.8.0_402"'), 8);
  assert.equal(javaMajor(''), null);
});

test('names JDK 21 and the platform when they are missing, and nothing when all is there', () => {
  const sdk = { api: '37', minor: '0' };
  assert.deepEqual(missing({ home: '/sdk', java: 21, sdk, hasPlatform: true }), []);
  const old = missing({ home: '/sdk', java: 17, sdk, hasPlatform: true });
  assert.equal(old.length, 1);
  assert.match(old[0], /JDK 17 found, JDK 21 needed/);
  assert.match(missing({ home: '/sdk', java: null, sdk, hasPlatform: true })[0], /JDK 21 not found/);
  const plat = missing({ home: '/sdk', java: 21, sdk, hasPlatform: false });
  assert.deepEqual(plat, ['Android platform missing in /sdk: install platforms;android-37.0 with sdkmanager']);
  assert.match(missing({ home: '', java: 21, sdk, hasPlatform: false })[0], /ANDROID_HOME/);
});
`;

const TEST_BUILD = String.raw`import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CSP, injectHead, replaceVendor } from '../../scripts/build-web.mjs';
import { findAddresses } from '../../scripts/check-defaults.mjs';

test('the policy, the viewport, the styles and the shell come first in head', () => {
  const html =
    '<!doctype html><html><head><meta name="viewport" content="width=800"><link rel="stylesheet" href="style.css"><script src="game.js"></script></head><body></body></html>';
  const out = injectHead(html, { prefix: '', scripts: ['__shell/lib/capacitor.js', '__shell/shell.js'] });
  const head = out.slice(out.indexOf('<head>'), out.indexOf('</head>'));
  assert.ok(head.startsWith('<head><meta http-equiv="Content-Security-Policy" content="' + CSP + '">'));
  assert.equal((out.match(/name="viewport"/g) || []).length, 1);
  assert.ok(out.includes('viewport-fit=cover'));
  assert.ok(head.indexOf('safe-area.css') < head.indexOf('style.css'));
  assert.ok(head.indexOf('__shell/shell.js') < head.indexOf('game.js'));
});

test('a page without a head gets one', () => {
  const out = injectHead('<html><body>hi</body></html>', { prefix: '', scripts: [] });
  assert.ok(out.includes('<head><meta http-equiv="Content-Security-Policy"'));
});

test('the policy allows nothing outside the app', () => {
  assert.doesNotMatch(CSP, /https?:|\*/);
  assert.match(CSP, /default-src 'self'/);
  assert.match(CSP, /connect-src 'self' data: blob:/);
});

test('library addresses are replaced by the local copy', () => {
  const url = 'https:' + '//cdn.example.org/lib@1.0.0/lib.js';
  const out = replaceVendor(
    '<script src="' + url + '"></script>',
    [{ url, package: 'lib', version: '1.0.0', file: 'lib.js' }],
    '',
  );
  assert.equal(out, '<script src="__vendor/lib@1.0.0/lib.js"></script>');
});

test('addresses left in shipped text are found with their line', () => {
  const text = 'a\nfetch("https:' + '//x.example/y")\n';
  assert.deepEqual(findAddresses(text), [{ line: 2, url: 'https:' + '//x.example/y' }]);
});
`;

export const SHELL_FILES: Readonly<Record<string, string>> = {
  'shell/settings.js': SETTINGS,
  'shell/net.js': NET,
  'shell/links.js': LINKS,
  'shell/save.js': SAVE,
  'shell/audio.js': AUDIO,
  'shell/lifecycle.js': LIFECYCLE,
  'shell/parent-gate.js': PARENT_GATE,
  'shell/shell.js': SHELL,
  'shell/safe-area.css': SAFE_AREA,
  'shell/test/load.mjs': TEST_LOAD,
  'shell/test/net.test.mjs': TEST_NET,
  'shell/test/save.test.mjs': TEST_SAVE,
  'shell/test/audio.test.mjs': TEST_AUDIO,
  'shell/test/back.test.mjs': TEST_BACK,
  'shell/test/parent-gate.test.mjs': TEST_GATE,
  'shell/test/build.test.mjs': TEST_BUILD,
  'shell/test/android.test.mjs': TEST_ANDROID,
};

/** The shell scripts in the order the page loads them (settings first, shell.js last). */
export const SHELL_SCRIPT_ORDER = [
  'settings.js',
  'net.js',
  'links.js',
  'save.js',
  'audio.js',
  'lifecycle.js',
  'parent-gate.js',
  'shell.js',
] as const;
