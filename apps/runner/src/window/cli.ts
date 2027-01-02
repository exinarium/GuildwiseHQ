import { rmSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { pairCodeFrom } from '@aom/shared';
import type { Command } from 'commander';
import { assertNotAgentSession } from '../policy/integrity.ts';
import { policyDir } from '../policy/store.ts';
import { instanceOfUser } from '../setup/admin-command.ts';
import { audit } from './audit.ts';
import { INSTALL_ID_RE, InstallerPairStore } from './installer-pair.ts';
import { LocalPasskeyStore, type PendingPasskey } from './local-passkeys.ts';
import { DeviceStore, readPort, writePort } from './pairing.ts';
import { localOrigin } from './passkey-register.ts';
import { instanceLabel } from './server.ts';

/**
 * `guildwise-runner approvals ...` (DESIGN "Approvals window"): pairing a browser with this runner's approvals page,
 * listing and forgetting paired browsers, and moving the page to another port. Pairing and the port move need a person
 * at a terminal (stdin a TTY), run as the runner user, like `approve`.
 */

export interface ApprovalsCliDeps {
  /** The policy dir of this runner (per instance). */
  dir: string;
  /** The instance name the prompt names (`uat`, `prod`, `default`). */
  instance: string;
  out: (line: string) => void;
  /**
   * Asks at the terminal. Absent when stdin is not a terminal: pairing and port moves are refused. Rejects on Ctrl+C and
   * when `signal` aborts (a time limit).
   */
  ask?: (question: string, opts?: { signal?: AbortSignal }) => Promise<string>;
  /**
   * Resolves when the person presses Enter while the installer pairing waits for the page (skip to the code). Absent:
   * never. `stop` ends the watch.
   */
  watchEnter?: () => { pressed: Promise<void>; stop: () => void };
  now?: () => number;
  /** Pauses between two looks at a waiting passkey registration (default 500 ms; tests make it instant). */
  sleep?: (ms: number) => Promise<void>;
}

export function defaultApprovalsCliDeps(): ApprovalsCliDeps {
  return {
    dir: policyDir(),
    instance: instanceLabel(instanceOfUser(userInfo().username)),
    out: (l) => console.log(l),
    ...(process.stdin.isTTY
      ? {
          ask: async (q: string, opts?: { signal?: AbortSignal }) => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              // Ctrl+C at the question is a no (without this readline only pauses, and the command could end as a yes)
              const interrupted = new Promise<never>((_, reject) =>
                rl.once('SIGINT', () => reject(new Error('interrupted'))),
              );
              return await Promise.race([
                rl.question(q, opts?.signal ? { signal: opts.signal } : {}),
                interrupted,
              ]);
            } finally {
              rl.close();
            }
          },
          watchEnter: () => {
            const rl = createInterface({ input: process.stdin });
            let stop = (): void => {};
            const pressed = new Promise<void>((resolve) => {
              rl.once('line', () => resolve());
              rl.once('SIGINT', () => {
                rl.close();
                process.exit(130);
              });
              stop = () => rl.close();
            });
            return { pressed, stop: () => stop() };
          },
        }
      : {}),
  };
}

const needTty = (d: ApprovalsCliDeps): NonNullable<ApprovalsCliDeps['ask']> => {
  if (!d.ask) throw new Error('this needs a person at a terminal (stdin must be a terminal)');
  return d.ask;
};

/** `approvals pair <code>`: shows the waiting browser and, after a typed yes, pairs it. */
export async function approvalsPair(d: ApprovalsCliDeps, code: string): Promise<void> {
  const ask = needTty(d);
  const devices = new DeviceStore(d.dir, d.now);
  // the bare code or the whole command the page shows, pasted
  const p = devices.findPending(pairCodeFrom(code) ?? code);
  if (!p)
    throw new Error(
      `no browser waits with code ${code}: open the approvals page again and use the code it shows (codes last 10 minutes)`,
    );
  // review S2: on macOS other local programs (agents included) can ask for a code too; this confirmation is the guard
  const ageSec = Math.max(0, Math.round(((d.now?.() ?? Date.now()) - p.createdAt) / 1000));
  const age = ageSec < 90 ? `${ageSec} seconds ago` : `${Math.round(ageSec / 60)} minutes ago`;
  d.out(`A browser asked to pair ${age}: fingerprint ${p.fingerprint}`);
  d.out(`The browser says it is: ${p.userAgent} (the asking program writes this itself; do not rely on it)`);
  d.out(
    'Only pair a code that your own browser page on this computer showed you. Never one that came from the website, an e-mail, a chat or an agent: that would let someone else change what this computer allows.',
  );
  const answer = await ask(
    `Did you click "Pair this browser" on this computer in the last few minutes, and does that page show fingerprint ${p.fingerprint}? If so, type "yes" to pair it with ${d.instance}: `,
  );
  if (answer.trim() !== 'yes') throw new Error('not paired');
  const dev = devices.confirmPending(p.code);
  audit(d.dir, null, { action: 'pair', target: `fingerprint ${dev.fingerprint}` }, d.now);
  d.out(`Paired. The page signs in by itself within a few seconds (fingerprint ${dev.fingerprint}).`);
}

/**
 * `approvals installer-link`: one line `<id> <url>` for the installer. The url holds a one-time token in its fragment
 * (10 minutes, single use); the installer opens it from a private file and never passes it on a command line.
 */
export function approvalsInstallerLink(d: ApprovalsCliDeps): void {
  assertNotAgentSession();
  const port = readPort(d.dir);
  if (!port) throw new Error('The approvals page has not started yet. Start the Guildwise app once first.');
  const { id, url } = new InstallerPairStore(d.dir, d.now).start(port);
  d.out(`${id} ${url}`);
}

/** How long `pair --installer` waits for the page, and for the yes. */
export const INSTALLER_WAIT_MS = 3 * 60_000;
export const INSTALLER_ANSWER_MS = 2 * 60_000;

/** Exit codes of `approvals pair --installer`: paired (or already paired), not paired, nothing came (type a code). */
export const INSTALLER_PAIR_EXIT = { paired: 0, refused: 2, noPage: 3 } as const;

/**
 * `approvals pair --installer <id>`: waits for the page the installer opened, then asks about that one request by the
 * check text the page shows. Only the request bound to this session is ever looked at; only a typed yes pairs.
 */
export async function approvalsPairInstaller(
  d: ApprovalsCliDeps,
  id: string,
  o: { waitMs?: number; answerMs?: number } = {},
): Promise<number> {
  const ask = needTty(d);
  assertNotAgentSession();
  const now = d.now ?? Date.now;
  const store = new InstallerPairStore(d.dir, d.now);
  const devices = new DeviceStore(d.dir, d.now);
  const s = INSTALL_ID_RE.test(id) ? store.session() : null;
  if (!s || s.id !== id) {
    d.out('This pairing link has expired.');
    return INSTALLER_PAIR_EXIT.noPage;
  }
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = o.waitMs ?? INSTALLER_WAIT_MS;
  d.out(
    `Waiting for the page in your browser (at most ${Math.round(waitMs / 60_000) || 1} minutes). Press Enter to type a code instead.`,
  );
  const enter = d.watchEnter?.();
  let skipped = false;
  void enter?.pressed.then(() => {
    skipped = true;
  });
  const end = now() + waitMs;
  let bound = store.bound(id);
  try {
    while (!bound) {
      store.heartbeat(id);
      if (skipped || now() >= end) {
        store.setState(id, 'closed');
        return INSTALLER_PAIR_EXIT.noPage;
      }
      await sleep(500);
      bound = store.bound(id);
    }
  } finally {
    enter?.stop();
  }

  if ('known' in bound) {
    if (devices.device(bound.keyHash)) {
      store.setState(id, 'paired');
      d.out(`This browser is already paired with ${d.instance}.`);
      return INSTALLER_PAIR_EXIT.paired;
    }
    store.setState(id, 'refused');
    d.out('Not paired.');
    return INSTALLER_PAIR_EXIT.refused;
  }
  const p = devices.findPending(bound.code);
  if (!p || p.keyHash !== bound.keyHash) {
    store.setState(id, 'refused');
    d.out('Not paired: the request from the page is gone. Open the page again.');
    return INSTALLER_PAIR_EXIT.refused;
  }

  store.setState(id, 'asking');
  store.heartbeat(id);
  const beat = setInterval(() => store.heartbeat(id), 1000);
  let answer = '';
  try {
    d.out('Your browser shows a check text. Answer yes only if it is exactly the same.');
    answer = await ask(`Pair the browser that shows ${p.fingerprint}? (yes/no) `, {
      signal: AbortSignal.timeout(o.answerMs ?? INSTALLER_ANSWER_MS),
    });
  } catch {
    answer = ''; // Ctrl+C, the time limit or a closed input: no
  } finally {
    clearInterval(beat);
  }
  if (answer.trim().toLowerCase() !== 'yes') {
    devices.dropPending(p.code);
    store.setState(id, 'refused');
    audit(
      d.dir,
      null,
      { action: 'pair.refused', target: `fingerprint ${p.fingerprint}`, method: 'cli' },
      d.now,
    );
    d.out('Not paired.');
    return INSTALLER_PAIR_EXIT.refused;
  }
  const dev = devices.confirmPending(p.code);
  store.setState(id, 'paired');
  audit(d.dir, null, { action: 'pair', target: `fingerprint ${dev.fingerprint}`, method: 'cli' }, d.now);
  d.out('Paired. The page in your browser opens by itself.');
  return INSTALLER_PAIR_EXIT.paired;
}

/** `approvals devices`: the paired browsers. */
export function approvalsDevices(d: ApprovalsCliDeps): void {
  const list = new DeviceStore(d.dir, d.now).devices();
  const port = readPort(d.dir);
  d.out(port ? `Approvals page: http://127.0.0.1:${port}/` : 'The approvals page has not started yet.');
  const passkeys = new LocalPasskeyStore(d.dir, d.now).list().length;
  if (passkeys) d.out(`Approval passkeys: ${passkeys} (approvals passkey list)`);
  if (!list.length) {
    d.out('No browser is paired with the Guildwise app on this computer.');
    return;
  }
  for (const x of list) d.out(`${x.fingerprint}  paired ${x.pairedAt}  ${x.userAgent}`);
}

/** `approvals forget <fingerprint>|--all`. */
export function approvalsForget(d: ApprovalsCliDeps, fingerprint: string | undefined, all: boolean): void {
  if (!all && !(fingerprint && /^[0-9a-f]{8}$/i.test(fingerprint)))
    throw new Error(
      'use: approvals forget <fingerprint> (8 characters, `approvals devices` shows them) or --all',
    );
  const gone = new DeviceStore(d.dir, d.now).forget(all ? 'all' : (fingerprint as string));
  if (!gone.length) throw new Error(`no paired browser has fingerprint ${fingerprint}`);
  for (const g of gone)
    audit(d.dir, null, { action: 'forget', target: `fingerprint ${g.fingerprint}` }, d.now);
  d.out(
    `Forgot ${gone.length} browser${gone.length === 1 ? '' : 's'}; ${gone.length === 1 ? 'it' : 'they'} must pair again.`,
  );
}

/**
 * `approvals port <new>` [R2-B1]: every paired browser is forgotten and an audit line written BEFORE the new port is
 * saved, so a key made under the old origin (which another program may now serve) never works on the moved page.
 */
export async function approvalsPort(d: ApprovalsCliDeps, value: string): Promise<void> {
  const ask = needTty(d);
  const port = Number(value);
  if (!/^\d{4,5}$/.test(value) || port < 1024 || port > 65535)
    throw new Error('use: approvals port <number between 1024 and 65535> (47600-47699 is the usual range)');
  const old = readPort(d.dir);
  if (old === port) {
    d.out(`The approvals page already uses port ${port}.`);
    return;
  }
  d.out(`Moving the approvals page from port ${old ?? '(none yet)'} to ${port}.`);
  d.out('Every paired browser and approval passkey is forgotten and must be set up again.');
  if ((await ask('Move it? Type "yes": ')).trim() !== 'yes') throw new Error('not changed');
  const devices = new DeviceStore(d.dir, d.now);
  const gone = devices.devices().length;
  const passkeys = new LocalPasskeyStore(d.dir, d.now);
  const gonePasskeys = passkeys.clear();
  devices.writeDevices([]);
  rmSync(devices.pendingDir, { recursive: true, force: true });
  audit(
    d.dir,
    null,
    {
      action: 'port',
      target: `port ${port}`,
      before: { port: old, devices: gone, passkeys: gonePasskeys },
      after: { port, devices: 0, passkeys: 0 },
    },
    d.now,
  );
  writePort(d.dir, port);
  d.out(
    `Done. Restart the Guildwise app, then open http://127.0.0.1:${port}/ and pair this browser again (${gone} forgotten).`,
  );
}

// ---------------------------------------------------------------- the approval passkey

type PasskeyState =
  | { state: 'waiting'; url: string; expiresAt: string }
  | { state: 'opened' }
  | { state: 'done'; credentialId: string; name: string }
  | { state: 'failed'; reason: string };

/** The state a registration is in, as one JSON line each (the desktop app reads them). */
function stateOf(rec: PendingPasskey | null, store: LocalPasskeyStore): PasskeyState {
  if (!rec) return { state: 'failed', reason: 'expired' };
  if (rec.state === 'done') {
    const k = rec.credentialId ? store.get(rec.credentialId) : null;
    return k
      ? { state: 'done', credentialId: k.credentialId.slice(0, 12), name: k.name }
      : { state: 'failed', reason: 'refused' };
  }
  if (rec.state === 'failed') return { state: 'failed', reason: rec.reason ?? 'refused' };
  return rec.state === 'opened'
    ? { state: 'opened' }
    : { state: 'waiting', url: '', expiresAt: new Date(rec.expiresAt).toISOString() };
}

function beginPasskey(
  dir: string,
  name: string | undefined,
  now?: () => number,
): { rec: PendingPasskey; url: string; store: LocalPasskeyStore } {
  assertNotAgentSession();
  const port = readPort(dir);
  if (!port) throw new Error('The approvals page has not started yet. Start the Guildwise app once first.');
  const store = new LocalPasskeyStore(dir, now);
  const { rec, token } = store.addPending(name?.trim() || hostname());
  return { rec, url: `${localOrigin(port)}/#passkey-new=${token}`, store };
}

/** The state of one registration, as the desktop app reads it through the app API. */
export type PasskeyRegistrationState = PasskeyState;

/**
 * Starts a registration for the desktop app (the app API, inside the running runner, as the runner's own account): the
 * record id to ask about later and the link to open in the browser on this computer.
 */
export function startPasskeyRegistration(
  dir: string,
  name: string | undefined,
  now?: () => number,
): { id: string; url: string } {
  const { rec, url } = beginPasskey(dir, name, now);
  return { id: rec.id, url };
}

/** Where a registration the app started stands (an unknown or removed record reads as failed: expired). */
export function passkeyRegistrationState(
  dir: string,
  id: string,
  now?: () => number,
): PasskeyRegistrationState {
  const store = new LocalPasskeyStore(dir, now);
  const st = stateOf(store.pendingById(id), store);
  return st.state === 'waiting' ? { state: 'waiting', url: '', expiresAt: st.expiresAt } : st;
}

/**
 * `approvals passkey add [--json] [--name <text>]`: starts the registration of this computer's approval passkey. It
 * prints a link (with a one-time token in the fragment) to open in the browser on this computer, then waits for the page
 * to finish. With `--json` every state change is one JSON line; the exit code is 0 for `done` and 2 for `failed`.
 */
export async function approvalsPasskeyAdd(
  d: ApprovalsCliDeps,
  o: { json?: boolean; name?: string },
): Promise<number> {
  const { rec, url, store } = beginPasskey(d.dir, o.name, d.now);
  const emit = (st: PasskeyState): void => d.out(o.json ? JSON.stringify(st) : text(st));
  const text = (st: PasskeyState): string => {
    switch (st.state) {
      case 'waiting':
        return `Open this link in your browser on this computer and follow the prompt:\n${url}`;
      case 'opened':
        return 'Waiting for you to finish in the browser...';
      case 'done':
        return `Approval passkey created on ${st.name} (${st.credentialId}).`;
      case 'failed':
        return `The passkey was not created (${st.reason}). Nothing was saved. Run this command again to retry.`;
    }
  };
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const first = stateOf(rec, store);
  emit(first.state === 'waiting' ? { ...first, url } : first);
  let last = 'waiting';
  for (;;) {
    await sleep(500);
    const cur = stateOf(store.pendingById(rec.id), store);
    if (cur.state !== last) {
      last = cur.state;
      emit(cur);
    }
    if (cur.state === 'done') return 0;
    if (cur.state === 'failed') return 2;
  }
}

/** `approvals passkey list [--json]`: name, dates and the first 12 characters of the id; never the public key. */
export function approvalsPasskeyList(d: ApprovalsCliDeps, o: { json?: boolean }): void {
  const list = new LocalPasskeyStore(d.dir, d.now).list();
  if (o.json) {
    d.out(
      JSON.stringify({
        passkeys: list.map((k) => ({
          id: k.credentialId.slice(0, 12),
          name: k.name,
          createdAt: k.createdAt,
          ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
        })),
      }),
    );
    return;
  }
  if (!list.length) {
    d.out('No approval passkey on this computer. Create one with: approvals passkey add');
    return;
  }
  for (const k of list)
    d.out(
      `${k.credentialId.slice(0, 12)}  ${k.name}  created ${k.createdAt}${k.lastUsedAt ? `  last used ${k.lastUsedAt}` : ''}`,
    );
}

/** `approvals passkey remove <id-prefix>|--all`. */
export function approvalsPasskeyRemove(d: ApprovalsCliDeps, prefix: string | undefined, all: boolean): void {
  if (!all && !(prefix && /^[A-Za-z0-9_-]{4,}$/.test(prefix)))
    throw new Error(
      'use: approvals passkey remove <id> (at least 4 characters, `approvals passkey list` shows them) or --all',
    );
  const gone = new LocalPasskeyStore(d.dir, d.now).remove(all ? 'all' : (prefix as string));
  if (!gone.length) throw new Error(`no approval passkey starts with ${prefix}`);
  for (const g of gone)
    audit(
      d.dir,
      null,
      { action: 'passkey.remove', target: `passkey ${g.credentialId.slice(0, 12)}`, method: 'cli' },
      d.now,
    );
  d.out(
    `Removed ${gone.length} approval passkey${gone.length === 1 ? '' : 's'}; ${gone.length === 1 ? 'it' : 'they'} can no longer approve anything.`,
  );
}

const run =
  <A extends unknown[]>(fn: (...a: A) => unknown | Promise<unknown>) =>
  async (...a: A) => {
    try {
      await fn(...a);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  };

/** Registers `approvals pair|devices|forget|port` on the runner CLI. */
export function registerApprovalsCommands(
  program: Command,
  make: () => ApprovalsCliDeps = defaultApprovalsCliDeps,
): void {
  const a = program
    .command('approvals')
    .description('Approvals on this computer: the local page and its paired browsers');
  a.command('pair [code]')
    .description(
      'pair the browser that shows this code with the Guildwise app on this computer; the whole command pasted works too (needs a terminal)',
    )
    .option('--installer <id>', 'pair the browser that setup opened (from installer-link), by its check text')
    .action(async (code: string | undefined, o: { installer?: string }) => {
      try {
        if (!!code === !!o.installer)
          throw new Error('use: approvals pair <code>  or  approvals pair --installer <id>');
        if (o.installer) process.exitCode = await approvalsPairInstaller(make(), o.installer);
        else await approvalsPair(make(), code as string);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
  a.command('devices')
    .description('list the browsers paired with the Guildwise app on this computer')
    .action(run(() => approvalsDevices(make())));
  a.command('forget [fingerprint]')
    .description('forget a paired browser (or every one with --all)')
    .option('--all', 'forget every paired browser')
    .action(run((fp: string | undefined, o: { all?: boolean }) => approvalsForget(make(), fp, !!o.all)));
  const pk = a
    .command('passkey')
    .description('the approval passkey of this computer (Windows Hello, Touch ID or a security key)');
  pk.command('add')
    .description('create the approval passkey: prints a link to open in the browser on this computer')
    .option('--json', 'one JSON line per state (for the Guildwise app)')
    .option('--name <text>', 'the name shown for this computer')
    .action(async (o: { json?: boolean; name?: string }) => {
      try {
        process.exitCode = await approvalsPasskeyAdd(make(), o);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
  pk.command('list')
    .description('list the approval passkeys of this computer')
    .option('--json', 'JSON output')
    .action(run((o: { json?: boolean }) => approvalsPasskeyList(make(), o)));
  pk.command('remove [id]')
    .description('remove an approval passkey (or every one with --all)')
    .option('--all', 'remove every approval passkey')
    .action(
      run((id: string | undefined, o: { all?: boolean }) => approvalsPasskeyRemove(make(), id, !!o.all)),
    );
  a.command('port <port>')
    .description('move the approvals page to another port; every browser must pair again (needs a terminal)')
    .action(run((p: string) => approvalsPort(make(), p)));
  a.command('installer-link')
    .description('a one-time link to the approvals page for setup (prints: <id> <url>)')
    .action(run(() => approvalsInstallerLink(make())));
}
