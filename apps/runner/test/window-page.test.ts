import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { assetSources, WINDOW_ASSETS } from '../src/window/server.ts';

/**
 * The approvals page's own files [S2]: text only (no innerHTML anywhere), no inline script, and no external URL in any
 * asset (no CDN, works offline). Rendering is checked by running window.js against a minimal DOM whose innerHTML throws:
 * a server-supplied name full of markup must come out as text, and no element the markup names is ever created.
 */

const here = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(p, 'utf8');
const js = read(join(here, 'src', 'window', 'static', 'window.js'));
const html = read(join(here, 'src', 'window', 'static', 'index.html'));

describe('page files', () => {
  it('window.js never parses markup', () => {
    for (const bad of [
      /innerHTML/,
      /outerHTML/,
      /insertAdjacentHTML/,
      /document\.write/,
      /\beval\(/,
      /new Function/,
      /DOMParser/,
      /setAttribute\(\s*['"](?:on|style|href|src)/,
      /localStorage|sessionStorage|document\.cookie/,
    ])
      expect(js, String(bad)).not.toMatch(bad);
  });

  it('index.html has no inline script, handler or style', () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<script[^>]*>[^<]+<\/script>/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\sstyle=/i);
  });

  it('no asset names an external URL (the SVG namespace is not a fetch)', () => {
    const sources = assetSources();
    expect(Object.keys(sources).sort()).toEqual(Object.keys(WINDOW_ASSETS).sort());
    for (const [url, file] of Object.entries(sources)) {
      expect(file, url).not.toBe('');
      if (file.endsWith('.woff2')) continue;
      const text = read(file).replaceAll('xmlns="http://www.w3.org/2000/svg"', '');
      expect(text, url).not.toMatch(/https?:\/\//i);
      expect(text, url).not.toMatch(/\/\/[a-z0-9.-]+\.[a-z]{2,}\//i);
    }
  });

  it('the copy script publishes exactly the files the server serves', () => {
    const script = read(join(here, 'scripts', 'copy-window-assets.mjs'));
    const names = [...script.matchAll(/^\s+'([a-z0-9.-]+\.(?:html|js|css|svg|woff2))':/gm)].map((m) => m[1]);
    expect(names.sort()).toEqual(Object.values(WINDOW_ASSETS).sort());
    expect(read(join(here, 'tsup.config.ts'))).toContain('node scripts/copy-window-assets.mjs');
    expect(read(join(here, 'THIRD_PARTY_NOTICES'))).toContain('SIL OPEN FONT LICENSE');
  });
});

// ---------------------------------------------------------------- a minimal DOM (innerHTML throws)

class FakeText {
  constructor(public data: string) {}
  get textContent(): string {
    return this.data;
  }
}
class FakeEl {
  childNodes: Array<FakeEl | FakeText> = [];
  attrs: Record<string, string> = {};
  className = '';
  checked = false;
  disabled = false;
  constructor(public tagName: string) {}
  appendChild<T extends FakeEl | FakeText>(n: T): T {
    this.childNodes.push(n);
    return n;
  }
  append(...ns: Array<FakeEl | FakeText | null>) {
    for (const n of ns) if (n) this.childNodes.push(n);
  }
  replaceChildren(...ns: Array<FakeEl | FakeText>) {
    this.childNodes = ns;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  listeners: Record<string, Array<() => void>> = {};
  addEventListener(type: string, fn: () => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), fn];
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [new FakeText(String(v))];
  }
  set innerHTML(_v: string) {
    throw new Error('innerHTML used');
  }
}
const fakeDocument = {
  createElement: (t: string) => new FakeEl(t.toUpperCase()),
  createTextNode: (s: string) => new FakeText(s),
  getElementById: () => null,
};

function loadPage(): {
  renderState: (s: unknown) => FakeEl[];
  headerText: (h: unknown) => string;
  pairSteps: (p: unknown, note?: string) => FakeEl[];
  installerSteps: (checkText: string, state: string) => FakeEl[];
  dialogChildren: (...a: unknown[]) => unknown[];
} {
  return loadPageWith({});
}

function loadPageWith(extra: Record<string, unknown>): ReturnType<typeof loadPage> {
  const sandbox: Record<string, unknown> = { document: fakeDocument, ...extra };
  sandbox.self = sandbox;
  runInNewContext(js, sandbox);
  return sandbox.gwApprovals as never;
}

function walk(n: FakeEl | FakeText, out: { tags: string[]; texts: string[] }) {
  if (n instanceof FakeText) out.texts.push(n.data);
  else {
    out.tags.push(n.tagName);
    for (const c of n.childNodes) walk(c, out);
  }
  return out;
}

const EVIL = '<img src=x onerror=alert(1)>';

const stateFixture = {
  header: { instance: 'uat', warn: true, serverHost: 'uat.example.com' },
  status: {
    version: '1.10.0',
    servers: [{ origin: 'https://uat.example.com', host: 'uat.example.com', connected: true }],
    instance: 'uat',
    runnerUser: 'guildwise-runner-uat',
    docker: 'Its own private Docker',
    connected: true,
    shifts: [{ title: `Builder on ${EVIL}` }],
    setupDone: true,
    setupCommand: 'guildwise-runner setup',
  },
  waiting: [
    {
      id: 'abc123def0',
      kind: 'deploy.exec',
      what: 'Publish an app',
      summary: `Publish ${EVIL}`,
      detail: `<script>alert(1)</script>`,
      createdAt: '2026-11-21T10:00:00Z',
      expiresAt: '2026-11-22T10:00:00Z',
      canPin: true,
      command: 'guildwise-runner approve abc123def0',
    },
  ],
  allows: {
    devops: [
      {
        orgId: 'o1',
        orgName: EVIL,
        role: 'Owner',
        agentId: 'a1',
        agentName: `<b>Dana</b>`,
        granted: false,
      },
    ],
    devopsRequests: 'ask',
    repos: [{ url: 'https://github.com/acme/website', name: EVIL, allowed: false }],
    deploy: { mode: 'ask', pinCommit: false, pins: 0 },
    formatterPins: [],
    passkeys: {
      trusted: [],
      offered: [{ credentialId: 'c1', name: EVIL, createdAt: '2026-11-21T10:00:00Z' }],
    },
    readOnly: [{ label: 'Docker for your apps', value: EVIL, command: 'guildwise-runner setup' }],
  },
};

describe('rendering [S2]', () => {
  it('a name with markup renders as text, and no element it names is created', () => {
    const page = loadPage();
    const out = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(stateFixture)) walk(el, out);
    expect(out.tags).not.toContain('IMG');
    expect(out.tags).not.toContain('SCRIPT');
    expect(out.tags).not.toContain('B');
    const text = out.texts.join('\n');
    expect(text).toContain(`Builder on ${EVIL}`);
    expect(text).toContain(`Publish ${EVIL}`);
    expect(text).toContain(`${EVIL}: let DevOps helper "<b>Dana</b>" work outside the safety box`);
    expect(text).toContain(`Let "${EVIL}" run its own install scripts`);
    expect(text).toContain('Waiting for your yes');
    expect(text).toContain('What this computer allows');
  });

  it('a stale DevOps grant shows plainly, with a one-click "Use the current helper" (UAT 1.10.0 finding 2)', () => {
    const page = loadPage();
    const state = structuredClone(stateFixture);
    state.allows.devops = [
      {
        orgId: 'o1',
        orgName: 'Acme Law',
        role: 'Owner',
        agentId: 'a-new',
        agentName: 'Forge',
        granted: false,
        grantedOther: true,
        grantedAgentId: '45236b3a-0000-7000-8000-000000000000',
      } as never,
    ];
    const out = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(state)) walk(el, out);
    const text = out.texts.join('\n');
    expect(text).toContain('The permission for Acme Law still names an old DevOps helper (agent 45236b3a)');
    expect(text).toContain('Use the current helper');
    // without a stale grant there is no such notice
    const clean = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(stateFixture)) walk(el, clean);
    expect(clean.texts.join('\n')).not.toContain('Use the current helper');
  });

  it('a DevOps request blocked by Install off is one card with the switch, a button and the command (UAT 1.10.0 finding 3)', () => {
    const page = loadPage();
    const state = structuredClone(stateFixture) as Record<string, any>;
    state.waiting = [];
    state.blocked = [
      {
        requestId: 'r1',
        switch: 'allowInstall',
        switchLabel: 'Install packages and tools',
        agentName: 'Forge',
        summary: 'install Node 22',
        at: '2026-11-22T10:00:00Z',
        command: '/home/guildwise-runner/.local/bin/guildwise-runner devops install on',
      },
    ];
    state.allows.devopsInstall = false;
    const out = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(state)) walk(el, out);
    const text = out.texts.join('\n');
    expect(text).toContain('A DevOps request waits for a setting');
    expect(text).toContain('Forge needs "Install packages and tools" for: install Node 22');
    expect(text).toContain('Let DevOps helpers install tools');
    expect(text).toContain('guildwise-runner devops install on');
    expect(text).not.toContain('Nothing is waiting for your yes.');
    expect(text).toContain('Let DevOps helpers install the tools your projects need');
  });

  it('a held item shows its request code (the one the Desk passkey dialog shows), and none without one', () => {
    const page = loadPage();
    const state = structuredClone(stateFixture) as Record<string, any>;
    state.waiting[0].requestCode = '0123456789ab';
    const out = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(state)) walk(el, out);
    expect(out.texts.join('\n')).toContain('Request code 0123456789ab');
    const none = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.renderState(stateFixture)) walk(el, none);
    expect(none.texts.join('\n')).not.toContain('Request code');
  });

  it('the header names the instance and the server host', () => {
    const page = loadPage();
    expect(page.headerText({ instance: 'uat', serverHost: 'uat.example.com' })).toBe(
      'Approvals on this computer · instance uat · uat.example.com',
    );
  });

  it('no installer: the code large with its own Copy (the code only), and the command under "No installer open?"', async () => {
    const copied: string[] = [];
    const page = loadPageWith({
      navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
      setTimeout: () => 0,
    });
    const p = {
      code: 'K7M2-Q9',
      command: 'guildwise-runner approvals pair K7M2-Q9',
      fingerprint: '3fa9c210',
    };
    const els: FakeEl[] = [];
    const all = (n: FakeEl | FakeText) => {
      if (n instanceof FakeEl) {
        els.push(n);
        n.childNodes.forEach(all);
      }
    };
    page.pairSteps(p).forEach(all);
    const code = els.find((e) => e.className === 'pair-code');
    expect(code?.textContent).toBe('K7M2-Q9');
    const box = els.find((e) => e.className === 'pair-code-box') as FakeEl;
    const copy = box.childNodes.find((c) => c instanceof FakeEl && c.tagName === 'BUTTON') as FakeEl;
    expect(copy.textContent).toBe('Copy');
    for (const fn of copy.listeners.click ?? []) fn();
    await new Promise((r) => setImmediate(r));
    expect(copied).toEqual(['K7M2-Q9']);
    const h2 = els.findIndex((e) => e.tagName === 'H2' && e.textContent === 'Setup not running?');
    expect(h2).toBeGreaterThanOrEqual(0);
    const cmd = els.findIndex((e) => e.tagName === 'CODE' && e.textContent === p.command);
    expect(cmd).toBeGreaterThan(h2);
    // the command's own Copy copies the command
    const cmdCopy = els.find((e) => e.className === 'cmd') as FakeEl;
    const cb = cmdCopy.childNodes.find((c) => c instanceof FakeEl && c.tagName === 'BUTTON') as FakeEl;
    for (const fn of cb.listeners.click ?? []) fn();
    await new Promise((r) => setImmediate(r));
    expect(copied).toEqual(['K7M2-Q9', p.command]);
    // a note (installer closed, link used) is shown above
    const [first] = page.pairSteps(p, 'Setup is no longer waiting.');
    expect(first?.className).toBe('notice');
    expect(first?.textContent).toBe('Setup is no longer waiting.');
  });

  it('the installer opened the page: the check text large, and a not-paired message after a no', () => {
    const page = loadPage();
    const out = { tags: [] as string[], texts: [] as string[] };
    const els = page.installerSteps('3fa9c210', 'waiting');
    for (const el of els) walk(el, out);
    expect(out.texts.join('\n')).toContain('Setup in your terminal asks: Pair the browser that shows');
    expect(els.some((e) => e.className === 'check-text' && e.textContent === '3fa9c210')).toBe(true);
    expect(out.texts.join('\n')).toContain('type yes there');
    const refused = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.installerSteps('3fa9c210', 'refused')) walk(el, refused);
    expect(refused.texts.join('\n')).toContain('This browser was not paired');
    expect(refused.texts.join('\n')).not.toContain('3fa9c210');
  });

  it('the pairing steps show the command and the fingerprint as text', () => {
    const page = loadPage();
    const out = { tags: [] as string[], texts: [] as string[] };
    for (const el of page.pairSteps({
      command: 'guildwise-runner approvals pair K7M2-Q9',
      fingerprint: '3fa9c210',
    }))
      walk(el, out);
    const text = out.texts.join('');
    expect(text).toContain('guildwise-runner approvals pair K7M2-Q9');
    expect(text).toContain('Fingerprint 3fa9c210');
  });
});

// ---------------------------------------------------------------- the installer-opened page, run as a whole

/**
 * The page the installer opens (#pair=<token>) run from start(): a real browser key (WebCrypto), a fake IndexedDB, a
 * fake runner (fetch) and interval timers this test fires by hand. The terminal's answer is mocked by what the runner
 * answers to /api/session and /api/pair/state.
 */
function installerPage() {
  const app = new FakeEl('DIV');
  const runner = { paired: false, pairState: 'waiting' as string };
  const calls: Array<{ method: string; path: string; body: any; auth?: string }> = [];
  const intervals = new Map<number, () => unknown>();
  let nextId = 1;
  const reloads: string[] = [];
  const replaced: unknown[] = [];
  const location = {
    hash: `#pair=${'T'.repeat(43)}`,
    pathname: '/',
    reload: () => void reloads.push('reload'),
    assign: (u: string) => void reloads.push(String(u)),
    replace: (u: string) => void reloads.push(String(u)),
  };
  const store = new Map<string, unknown>();
  const indexedDB = {
    open() {
      const q: Record<string, any> = {};
      q.result = {
        createObjectStore() {},
        transaction() {
          const tx: Record<string, any> = {
            objectStore: () => ({
              get: (k: string) => ({ result: store.get(k) }),
              put: (v: unknown, k: string) => {
                store.set(k, v);
                return { result: k };
              },
            }),
          };
          setImmediate(() => tx.oncomplete?.());
          return tx;
        },
      };
      setImmediate(() => {
        q.onupgradeneeded?.();
        q.onsuccess?.();
      });
      return q;
    },
  };
  const json = (status: number, data: unknown) => ({ status, json: async () => data });
  const fetch = async (
    path: string,
    init: { method: string; body?: string; headers: Record<string, string> },
  ) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, auth: init.headers.Authorization });
    if (path === '/api/hello')
      return json(200, { instance: 'uat', port: 4173, serverHost: 'uat.example.com' });
    if (path === '/api/pair')
      return json(200, {
        code: 'K7M2-Q9',
        command: 'guildwise-runner approvals pair K7M2-Q9',
        fingerprint: '3fa9c210',
        installer: body.install ? 'waiting' : 'none',
      });
    if (path === '/api/challenge') return json(200, { nonce: 'n1' });
    if (path === '/api/session') return runner.paired ? json(200, { token: 'session-1' }) : json(401, {});
    if (path === '/api/pair/state') return json(200, { state: runner.pairState });
    if (path === '/api/state')
      return init.headers.Authorization === 'Bearer session-1' ? json(200, stateFixture) : json(401, {});
    return json(404, {});
  };
  const doc = {
    ...fakeDocument,
    documentElement: { setAttribute() {} },
    title: '',
    getElementById: (id: string) => (id === 'app' ? app : null),
  };
  const sandbox: Record<string, unknown> = {
    document: doc,
    location,
    history: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        replaced.push(url);
        location.hash = '';
      },
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch,
    indexedDB,
    crypto: globalThis.crypto,
    TextEncoder,
    btoa,
    atob,
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    setInterval: (fn: () => unknown) => {
      intervals.set(nextId, fn);
      return nextId++;
    },
    clearInterval: (id: number | null) => {
      if (id !== null) intervals.delete(id);
    },
    navigator: {},
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  runInNewContext(js, sandbox);
  /** Fire every interval once (as the clock would), and let what they started finish. */
  const tick = async () => {
    await Promise.all([...intervals.values()].map((fn) => fn()));
    await settle();
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await settle();
    expect(cond()).toBe(true);
  };
  return { app, runner, calls, intervals, reloads, replaced, tick, until };
}

const checkTextOf = async (spkiB64: string) =>
  Buffer.from(await globalThis.crypto.subtle.digest('SHA-256', Buffer.from(spkiB64, 'base64')))
    .toString('hex')
    .slice(0, 8);

describe('the installer-opened page, from start to paired', () => {
  it('shows the check text, waits, and after the terminal yes moves to the signed-in page without a reload', async () => {
    const p = installerPage();
    await p.until(() => p.app.textContent.includes('Setup in your terminal asks'));
    // the token left the address at once, and was sent once, with this browser's key
    expect(p.replaced).toEqual(['/']);
    const pair = p.calls.find((c) => c.path === '/api/pair');
    expect(pair?.body.install).toBe('T'.repeat(43));
    const check = await checkTextOf(pair?.body.spki);
    const els: FakeEl[] = [];
    const all = (n: FakeEl | FakeText) => {
      if (n instanceof FakeEl) {
        els.push(n);
        n.childNodes.forEach(all);
      }
    };
    all(p.app);
    expect(els.find((e) => e.className === 'check-text')?.textContent).toBe(check);
    // nothing to type or paste on this page: no input field and no code shown
    expect(els.some((e) => e.tagName === 'INPUT' || e.tagName === 'TEXTAREA')).toBe(false);
    expect(p.app.textContent).not.toContain('K7M2-Q9');

    // the terminal asks; no answer yet: the page keeps waiting and is not signed in
    p.runner.pairState = 'asking';
    await p.tick();
    await p.tick();
    expect(p.app.textContent).toContain(check);
    expect(p.calls.some((c) => c.path === '/api/state')).toBe(false);

    // the terminal said yes: the next poll signs in and shows the page with what this computer allows
    p.runner.paired = true;
    p.runner.pairState = 'paired';
    await p.tick();
    await p.until(() => p.app.textContent.includes('What this computer allows'));
    expect(p.app.textContent).not.toContain('Setup in your terminal asks');
    expect(p.calls.find((c) => c.path === '/api/state')?.auth).toBe('Bearer session-1');
    expect(p.reloads).toEqual([]);
  });

  it('a no in the terminal: the page says it was not paired, never signs in, and offers a code instead', async () => {
    const p = installerPage();
    await p.until(() => p.app.textContent.includes('Setup in your terminal asks'));
    p.runner.pairState = 'refused';
    await p.tick();
    await p.until(() => p.app.textContent.includes('This browser was not paired'));
    expect(p.app.textContent).toContain('Pair with a code instead');
    expect(p.intervals.size).toBe(0);
    expect(p.calls.some((c) => c.path === '/api/state')).toBe(false);
    expect(p.reloads).toEqual([]);
  });

  it('the installer went away: the page falls back to the large code and "No installer open?"', async () => {
    const p = installerPage();
    await p.until(() => p.app.textContent.includes('Setup in your terminal asks'));
    p.runner.pairState = 'none';
    await p.tick();
    await p.until(() => p.app.textContent.includes('Setup not running?'));
    expect(p.app.textContent).toContain('Setup is no longer waiting. This browser is not paired yet.');
    expect(p.app.textContent).toContain('K7M2-Q9');
    // a pairing by the command still opens the page by itself
    p.runner.paired = true;
    await p.tick();
    await p.until(() => p.app.textContent.includes('What this computer allows'));
    expect(p.reloads).toEqual([]);
  });
});

describe('gate-fixes-6 (R4): the confirm dialog', () => {
  it('has no "null" child when there is no detail or extra (the ceiling "Add folder" dialog showed "nullnull")', () => {
    const page = loadPage();
    const kids = page.dialogChildren(
      'Let a Desk click give DevOps the folder /srv/qa?',
      null,
      undefined,
      'ERR',
      'ACT',
    );
    expect(kids).toHaveLength(3);
    expect(kids).not.toContain(null);
    // what a real DOM would render: append() stringifies null, so no child may be null
    const rendered = kids.map((k) => (k instanceof FakeEl ? k.textContent : String(k))).join('');
    expect(rendered).not.toContain('null');
    expect(rendered).toContain('Let a Desk click give DevOps the folder /srv/qa?');
    expect(page.dialogChildren('q', 'details', 'X', 'E', 'A')).toHaveLength(5);
  });
});

describe('A6: the trust profile has no typed sentence', () => {
  function textOf(n: FakeEl | FakeText): string {
    return n instanceof FakeText
      ? String((n as { data?: string }).data ?? n.textContent ?? '')
      : n.textContent;
  }
  const all = (n: FakeEl | FakeText, out: FakeEl[] = []): FakeEl[] => {
    if (n instanceof FakeText) return out;
    out.push(n);
    for (const c of n.childNodes) all(c, out);
    return out;
  };
  const render = (profile: string) => {
    const page = loadPage();
    const s = structuredClone(stateFixture) as Record<string, any>;
    s.allows.trustProfile = profile;
    s.allows.trustProfileContents = ['checksum-verified tool downloads'];
    return page.renderState(s).flatMap((e: FakeEl) => all(e));
  };
  it('Strict offers a Balanced button and no text field for a sentence', () => {
    const els = render('strict');
    expect(els.some((e) => e.tagName === 'BUTTON' && textOf(e) === 'Switch to Balanced')).toBe(true);
    expect(els.some((e) => textOf(e).includes('I accept the Standard profile'))).toBe(false);
  });
  it('Balanced offers Strict and says the approval passkey is asked', () => {
    const els = render('standard');
    expect(els.some((e) => e.tagName === 'BUTTON' && textOf(e).startsWith('Switch to Strict'))).toBe(true);
    expect(els.some((e) => textOf(e) === 'Changing this asks for your approval passkey.')).toBe(true);
  });
});
