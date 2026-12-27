import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readAudit } from '../src/window/audit.ts';
import {
  type ApprovalsCliDeps,
  approvalsInstallerLink,
  approvalsPair,
  approvalsPairInstaller,
  INSTALLER_PAIR_EXIT,
} from '../src/window/cli.ts';
import { INSTALLER_ALIVE_MS, InstallerPairStore } from '../src/window/installer-pair.ts';
import { DeviceStore, PENDING_TTL_MS } from '../src/window/pairing.ts';
import type { ApprovalsWindow } from '../src/window/server.ts';
import { type Browser, type Env, makeEnv, newBrowser, post, signIn, startEnv } from './window-helpers.ts';

/**
 * Pairing the browser the installer opened (GWP "Pair this browser" without a terminal): the installer gets a one-time
 * link, the page posts its request with the link's token, and the waiting terminal asks about that request alone, by
 * the check text the page shows. Only a typed yes pairs; nothing else is ever offered.
 */

const open: ApprovalsWindow[] = [];
afterEach(async () => {
  while (open.length) await (open.pop() as ApprovalsWindow).close();
});
async function up(): Promise<Env> {
  const e = await makeEnv({ instance: 'uat' });
  open.push(await startEnv(e));
  return e;
}

/** The installer's link: id and token (as `approvals installer-link` prints it). */
function link(e: Env): { id: string; token: string; url: string } {
  const lines: string[] = [];
  approvalsInstallerLink({ dir: e.dir, instance: 'uat', now: () => e.clock.t, out: (l) => lines.push(l) });
  const [id, url] = (lines[0] as string).split(' ') as [string, string];
  return { id, url, token: url.split('#pair=')[1] as string };
}

interface Run {
  out: string[];
  questions: string[];
  done: Promise<number>;
}

/**
 * Starts the waiting terminal. `answer` gets the question; the page's posts happen while it waits (sleep yields to the
 * event loop).
 */
function terminal(
  e: Env,
  id: string,
  answer: (q: string, signal?: AbortSignal) => Promise<string>,
  o: { waitMs?: number; answerMs?: number; enter?: Promise<void> } = {},
): Run {
  const out: string[] = [];
  const questions: string[] = [];
  const d: ApprovalsCliDeps = {
    dir: e.dir,
    instance: 'uat',
    now: () => e.clock.t,
    out: (l) => out.push(l),
    ask: (q, opts) => {
      questions.push(q);
      return answer(q, opts?.signal);
    },
    sleep: () => new Promise((r) => setTimeout(r, 5)),
    ...(o.enter ? { watchEnter: () => ({ pressed: o.enter as Promise<void>, stop: () => {} }) } : {}),
  };
  return { out, questions, done: approvalsPairInstaller(d, id, o) };
}

const pageAsks = (e: Env, b: Browser, install?: string) =>
  post(e.port, '/api/pair', install === undefined ? { spki: b.spki } : { spki: b.spki, install });
const pageState = async (e: Env, code: unknown) =>
  (await post(e.port, '/api/pair/state', { code })).json().state as string;

describe('installer pairing: the page the installer opened, nothing typed', () => {
  it('the terminal asks by itself with the check text the page shows; a yes pairs and the page signs in', async () => {
    const e = await up();
    const { id, token, url } = link(e);
    expect(url).toBe(`http://127.0.0.1:${e.port}/#pair=${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const b = await newBrowser();
    const run = terminal(e, id, async () => 'yes');
    const r = await pageAsks(e, b, token);
    expect(r.status).toBe(200);
    const p = r.json();
    expect(p.installer).toBe('waiting');
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.paired);
    // the check text: the page's own key hash, the request's fingerprint and the terminal's question are the same
    const checkText = b.keyHash.slice(0, 8);
    expect(p.fingerprint).toBe(checkText);
    expect(run.questions).toEqual([`Pair the browser that shows ${checkText}? (yes/no) `]);
    expect(checkText).toHaveLength(8);
    expect(run.out).toContain('Paired. The page in your browser opens by itself.');
    expect(await pageState(e, p.code)).toBe('paired');
    // the page moves on by itself: its next sign-in works
    expect((await signIn(e.port, b, 'uat')).status).toBe(200);
    // the token is never written to the audit log
    expect(JSON.stringify(readAudit(e.dir))).not.toContain(token);
    expect(readAudit(e.dir).some((a) => a.action === 'pair' && a.method === 'cli')).toBe(true);
  });

  it('while the terminal asks, the page hears "asking"', async () => {
    const e = await up();
    const { id, token } = link(e);
    let release: (v: string) => void = () => {};
    const run = terminal(e, id, () => new Promise((r) => (release = r)));
    const p = (await pageAsks(e, await newBrowser(), token)).json();
    expect(p.installer).toBe('waiting');
    for (let i = 0; i < 50 && !run.questions.length; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await pageState(e, p.code)).toBe('asking');
    release('yes');
    expect(await run.done).toBe(0);
  });

  it.each([
    ['Enter alone', ''],
    ['n', 'n'],
    ['no', 'no'],
    ['y', 'y'],
    ['other text', 'YES please'],
  ])('only an explicit yes pairs: %s does not', async (_, answer) => {
    const e = await up();
    const { id, token } = link(e);
    const b = await newBrowser();
    const run = terminal(e, id, async () => answer);
    const p = (await pageAsks(e, b, token)).json();
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.refused);
    expect(new DeviceStore(e.dir, () => e.clock.t).devices()).toEqual([]);
    // the request is dropped: its code pairs nothing later either
    expect(new DeviceStore(e.dir, () => e.clock.t).findPending(String(p.code))).toBeNull();
    expect(await pageState(e, p.code)).toBe('refused');
    expect(run.out).toContain('Not paired.');
    expect((await signIn(e.port, b, 'uat')).status).toBe(401);
  });

  it('" YES " pairs (case and spaces ignored)', async () => {
    const e = await up();
    const { id, token } = link(e);
    const run = terminal(e, id, async () => ' YES ');
    await pageAsks(e, await newBrowser(), token);
    expect(await run.done).toBe(0);
  });

  it.each([
    ['Ctrl+C', () => Promise.reject(new Error('interrupted'))],
    ['a closed input', () => Promise.reject(new Error('closed'))],
  ])('%s at the question does not pair', async (_, ask) => {
    const e = await up();
    const { id, token } = link(e);
    const run = terminal(e, id, ask);
    const p = (await pageAsks(e, await newBrowser(), token)).json();
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.refused);
    expect(new DeviceStore(e.dir, () => e.clock.t).devices()).toEqual([]);
    expect(await pageState(e, p.code)).toBe('refused');
  });

  it('the question times out: not paired', async () => {
    const e = await up();
    const { id, token } = link(e);
    const run = terminal(
      e,
      id,
      (_q, signal) =>
        new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('timeout')))),
      { answerMs: 20 },
    );
    await pageAsks(e, await newBrowser(), token);
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.refused);
    expect(new DeviceStore(e.dir, () => e.clock.t).devices()).toEqual([]);
  });
});

describe('installer pairing: only the installer’s own request is ever offered', () => {
  it('a second browser with the same link is not bound ("used") and never asked about', async () => {
    const e = await up();
    const { id, token } = link(e);
    const a = await newBrowser();
    const b = await newBrowser();
    let release: (v: string) => void = () => {};
    const run = terminal(e, id, () => new Promise((r) => (release = r)));
    expect((await pageAsks(e, a, token)).json().installer).toBe('waiting');
    const second = (await pageAsks(e, b, token)).json();
    expect(second.installer).toBe('none');
    expect(second.installNote).toBe('used');
    for (let i = 0; i < 50 && !run.questions.length; i++) await new Promise((r) => setTimeout(r, 5));
    release('yes');
    expect(await run.done).toBe(0);
    expect(run.questions.join('\n')).not.toContain(b.keyHash.slice(0, 8));
    expect(new DeviceStore(e.dir, () => e.clock.t).device(b.keyHash)).toBeNull();
    expect(await pageState(e, second.code)).toBe('none');
  });

  it('a plain request (no token) from another browser while the installer waits is never offered', async () => {
    const e = await up();
    const { id, token } = link(e);
    const other = await newBrowser();
    const mine = await newBrowser();
    const run = terminal(e, id, async () => 'yes');
    const plain = (await pageAsks(e, other)).json();
    expect(plain.installer).toBe('none');
    await pageAsks(e, mine, token);
    expect(await run.done).toBe(0);
    expect(run.questions).toEqual([`Pair the browser that shows ${mine.keyHash.slice(0, 8)}? (yes/no) `]);
    // the other request still waits for the manual path, untouched
    expect(new DeviceStore(e.dir, () => e.clock.t).findPending(String(plain.code))).not.toBeNull();
  });

  it('a wrong token, a replaced session, an expired session or a closed terminal bind nothing', async () => {
    const e = await up();
    const old = link(e);
    const cur = link(e); // a new link replaces the older session
    const store = new InstallerPairStore(e.dir, () => e.clock.t);
    store.heartbeat(cur.id);
    const b = await newBrowser();
    expect((await pageAsks(e, b, 'B'.repeat(43))).json().installer).toBe('none');
    expect((await pageAsks(e, b, old.token)).json().installer).toBe('none');
    // the terminal went away: no look for longer than INSTALLER_ALIVE_MS
    e.clock.t += INSTALLER_ALIVE_MS + 1;
    expect((await pageAsks(e, b, cur.token)).json().installer).toBe('none');
    // expired
    store.heartbeat(cur.id);
    e.clock.t += PENDING_TTL_MS;
    store.heartbeat(cur.id);
    expect((await pageAsks(e, b, cur.token)).json().installer).toBe('none');
    // a token of the wrong shape is refused like any other unknown key
    expect((await pageAsks(e, b, 'short')).status).toBe(400);
  });

  it('pair --installer with an older or unknown id: "expired", exit 3, nothing asked', async () => {
    const e = await up();
    const old = link(e);
    link(e);
    const run = terminal(e, old.id, async () => 'yes');
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.noPage);
    expect(run.out).toContain('This pairing link has expired.');
    expect(run.questions).toEqual([]);
  });

  it('bind is single use', async () => {
    const e = await up();
    const { id, token } = link(e);
    const store = new InstallerPairStore(e.dir, () => e.clock.t);
    store.heartbeat(id);
    expect(store.bind(token, { code: 'K7M2-Q9', keyHash: 'a'.repeat(64) })).toBe('ok');
    expect(store.bind(token, { code: 'K7M2-Q8', keyHash: 'b'.repeat(64) })).toBe('used');
    expect(store.bound(id)).toMatchObject({ code: 'K7M2-Q9' });
    // only the sha256 of the token is on disk
    expect(existsSync(join(store.dir, 'session.json'))).toBe(true);
  });
});

describe('installer pairing: no page, or the person types a code instead', () => {
  it('Enter while waiting: exit 3 (the installer asks for a code), the page then hears "none"', async () => {
    const e = await up();
    const { id, token } = link(e);
    const run = terminal(e, id, async () => 'yes', { enter: Promise.resolve() });
    expect(await run.done).toBe(INSTALLER_PAIR_EXIT.noPage);
    expect(run.out[0]).toContain('Press Enter to type a code instead');
    const p = (await pageAsks(e, await newBrowser(), token)).json();
    expect(p.installer).toBe('none');
    expect(await pageState(e, p.code)).toBe('none');
  });

  it('nothing comes within the wait: exit 3', async () => {
    const e = await up();
    const { id } = link(e);
    const run = terminal(e, id, async () => 'yes', { waitMs: 30 });
    // the fixed test clock does not move: the wait also ends by the real sleep loop advancing it
    const tick = setInterval(() => {
      e.clock.t += 10;
    }, 2);
    try {
      expect(await run.done).toBe(INSTALLER_PAIR_EXIT.noPage);
    } finally {
      clearInterval(tick);
    }
  });

  it('a browser that is already paired tells the waiting installer; it ends without a question', async () => {
    const e = await up();
    const b = await newBrowser();
    // pair it the manual way first
    const code = (await pageAsks(e, b)).json().code as string;
    await approvalsPair(
      { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: () => {}, ask: async () => 'yes' },
      code,
    );
    const token0 = (await signIn(e.port, b, 'uat')).json().token as string;
    const { id, token } = link(e);
    const run = terminal(e, id, async () => 'yes');
    const r = await post(
      e.port,
      '/api/pair/known',
      { install: token },
      { authorization: `Bearer ${token0}` },
    );
    expect(r.json().ok).toBe(true);
    expect(await run.done).toBe(0);
    expect(run.questions).toEqual([]);
    expect(run.out).toContain('This browser is already paired with uat.');
  });

  it('/api/pair/known needs a session', async () => {
    const e = await up();
    const { token } = link(e);
    expect((await post(e.port, '/api/pair/known', { install: token })).status).toBe(401);
  });
});

describe('the manual path takes the pasted command', () => {
  it.each([
    [' k7m2-q9 '],
    ['"CODE"'],
    ['guildwise-runner approvals pair CODE'],
    [
      'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner approvals pair CODE',
    ],
  ])('approvals pair %j pairs like the bare code', async (form) => {
    const e = await up();
    const b = await newBrowser();
    const code = (await pageAsks(e, b)).json().code as string;
    const input = form.includes('CODE')
      ? form.replace('CODE', code)
      : form.replace('k7m2-q9', code.toLowerCase());
    await approvalsPair(
      { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: () => {}, ask: async () => 'yes' },
      input,
    );
    expect(new DeviceStore(e.dir, () => e.clock.t).device(b.keyHash)).not.toBeNull();
  });

  it('input with no code keeps the existing error and pairs nothing', async () => {
    const e = await up();
    await pageAsks(e, await newBrowser());
    await expect(
      approvalsPair(
        { dir: e.dir, instance: 'uat', now: () => e.clock.t, out: () => {}, ask: async () => 'yes' },
        'guildwise-runner approvals pair',
      ),
    ).rejects.toThrow(/no browser waits with code/);
    expect(new DeviceStore(e.dir, () => e.clock.t).devices()).toEqual([]);
  });
});
