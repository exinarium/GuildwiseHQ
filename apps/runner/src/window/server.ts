import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OfficeKeyAnswer, OfficeKeyInput } from '../direct/office-key.ts';
import type { Logger } from '../log.ts';
import type { SeenTarget } from '../policy/deploy-targets-seen.ts';
import type { HeldRecord, HeldStore } from '../policy/held.ts';
import { cliHint, localCommand, runnerPrefix } from '../policy/local-command.ts';
import { CHANGED_AFTER_SHOWN } from '../policy/passkey.ts';
import type { PasskeyStore } from '../policy/passkey-store.ts';
import { type PolicyStore, policyDir } from '../policy/store.ts';
import {
  applyChange,
  buildState,
  ChangeSchema,
  headerInfo,
  type WindowContext,
  type WindowOffers,
} from './api.ts';
import { audit } from './audit.ts';
import { INSTALL_TOKEN_RE, InstallerPairStore } from './installer-pair.ts';
import { LocalPasskeyStore } from './local-passkeys.ts';
import {
  changeHashOf,
  DeviceStore,
  PORT_MAX,
  PORT_MIN,
  passkeyChangeChallenge,
  readPort,
  SessionStore,
  writePort,
} from './pairing.ts';
import { completeRegistration, failReason, localOrigin, registrationOptions } from './passkey-register.ts';

/**
 * Approvals on this computer (DESIGN "Approvals window", easy-runner-setup 1.10.0): a small page the runner serves for
 * its own instance, on 127.0.0.1 only, with node:http and no dependencies.
 *
 * `startApprovalsWindow(deps)` is what runner.ts calls after the start-up check. Its deps:
 *
 * ```ts
 * interface ApprovalsWindowDeps {
 *   instance: string | null;          // the named instance (`uat`, `prod`), or null for the single runner
 *   serverOrigins: string[];          // the paired server(s), e.g. ['https://uat.example.com']
 *   version: string;                  // RUNNER_VERSION
 *   status: () => WindowStatus;       // live state, read on every page refresh
 *   held: HeldStore;                  // the held items (read; decisions go through `decide`)
 *   policy: PolicyStore;              // policy.json (writes only through window/api.ts's allowlist)
 *   passkeys: PasskeyStore;           // pending passkey offers
 *   offers: () => WindowOffers;       // organizations (with DevOps helper) and repositories the server offers
 *   log: Logger;                      // the runner log
 *   decide: (id, state, extra) => unknown;  // may return a promise (awaited)
 *                                     // the same HeldStore state change `guildwise-runner approve|deny` makes
 *                                     // (e.g. `(id, s, x) => held.decide(id, s, 'local', x)`); the Approvals tick runs it
 *   dir?: string;                     // the policy dir (default policyDir(): per instance)
 *   cli?: string;                     // the CLI part of shown commands (default runnerPrefix(policy): the short command, else the WSL-aware full form)
 *   now?: () => number;
 *   portRange?: [number, number];     // tests only (default 47600-47699)
 * }
 * ```
 *
 * Security contract (all of it is tested in test/window-*.test.ts):
 * - Binds 127.0.0.1 and [::1] on one port, picked once in 47600-47699 and stored in `<policy dir>/window/port`. No ::1
 *   on this machine: 127.0.0.1 alone. Either address taken: nothing is served, `windowError` says why [B1].
 * - Every request: Host exactly `127.0.0.1:<port>` or `localhost:<port>` (421 otherwise). `localhost` is for the approval
 *   passkey (WebAuthn takes no IP address as relying party id): the `/api/passkey/*` routes answer there alone (421 on
 *   `127.0.0.1`). Non-GET: Origin `http://<the Host used>`, Sec-Fetch-Site same-origin when sent, Content-Type
 *   application/json (403 otherwise).
 *   No CORS headers ever; CSP, X-Frame-Options, Referrer-Policy and Cache-Control on every response.
 * - Without a session only the sign-in page, its static files and the sign-in calls answer; everything else is 401.
 */

export interface WindowStatus {
  /** Per server origin: connected now. */
  connected: Record<string, boolean>;
  /** Running shifts: a short plain title each (never a secret). */
  shifts: Array<{ title: string; startedAt?: string }>;
  /** The account the runner runs as. */
  runnerUser: string;
  /** Docker as the runner sees it now ("running", "not reachable"); the mode itself comes from policy.json. */
  docker?: string;
}

/** A DevOps request that waits for a switch of this workstation (UAT 1.10.0 finding 3). */
export interface BlockedDevops {
  requestId: string;
  switch: 'allowInstall' | 'allowDocker' | 'allowedPaths';
  switchLabel: string;
  agentName: string;
  summary: string;
  at: string;
}

export interface ApprovalsWindowDeps {
  /** DevOps requests waiting for a switch (shown as one item each). */
  blocked?: () => BlockedDevops[];
  instance: string | null;
  serverOrigins: string[];
  version: string;
  status: () => WindowStatus;
  held: HeldStore;
  policy: PolicyStore;
  passkeys: PasskeyStore;
  offers: () => WindowOffers;
  /** What setup reads (offers, code folders): lets the page's Balanced write exactly what setup's Standard writes. */
  safetyInputs?: () => import('../setup/safety-apply.ts').SafetyInputs;
  /** The deploy targets seen on this computer (default: `deploy-targets.json` beside the policy). */
  deployTargets?: () => SeenTarget[];
  log: Logger;
  decide: (
    id: string,
    state: 'approved' | 'denied',
    extra: Partial<HeldRecord>,
    /** S2: the version the page showed; the decision is a compare-and-set on it. */
    expectedVersion?: string,
  ) => unknown;
  dir?: string;
  cli?: string;
  now?: () => number;
  portRange?: [number, number];
  /**
   * Office work only: the AI API key page (`/office#<token>`). The key is checked with the provider and sealed by this runner; it
   * never goes to the server. The token is new on every start and written to `<dir>/office-token` (owner only) for the installer.
   */
  office?: OfficeWindowDeps;
}

export interface OfficeWindowState {
  /** The computer's name, for "<PC> is connected for office work only". */
  pc: string;
  /** Connected to the server (the hello was answered). */
  connected: boolean;
  /** An API key is stored (the direct-model runtime is available). */
  keyStored: boolean;
  officeReason: string | null;
}

export interface OfficeWindowDeps {
  enterKey: (input: OfficeKeyInput) => Promise<OfficeKeyAnswer>;
  state: () => OfficeWindowState;
}

export interface ApprovalsWindow {
  /** The page's port (also when it could not start: the port it tried). */
  port: number;
  /** Why the page is not served (`another program uses port N`); absent when it runs. */
  windowError?: string;
  /** Both addresses bound (127.0.0.1 always; [::1] when the machine has it). */
  addresses: string[];
  close(): Promise<void>;
}

/** The name in the header and in the signed text: the instance, or `default` for the single runner. */
export const instanceLabel = (instance: string | null): string => instance || 'default';

// ---------------------------------------------------------------- static files

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
};

/** URL path -> published file name in `dist/window/`. */
export const WINDOW_ASSETS: Record<string, string> = {
  '/': 'index.html',
  '/window.js': 'window.js',
  '/window.css': 'window.css',
  '/office': 'office.html',
  '/office.js': 'office.js',
  '/tokens.css': 'tokens.css',
  '/logo-light.svg': 'logo-light.svg',
  '/logo-dark.svg': 'logo-dark.svg',
  '/favicon.svg': 'favicon.svg',
  '/geist-latin.woff2': 'geist-latin.woff2',
  '/geist-latin-ext.woff2': 'geist-latin-ext.woff2',
};

/**
 * Where each asset is on disk. The bundle (`dist/aom-runner.mjs`) finds them in `dist/window/` (copy-window-assets.mjs);
 * from source (dev, tests) they come from `src/window/static/`, the web app's tokens and logos, and the font package.
 */
export function assetSources(here: string = dirname(fileURLToPath(import.meta.url))): Record<string, string> {
  const dist = join(here, 'window');
  if (existsSync(join(dist, 'index.html')))
    return Object.fromEntries(Object.entries(WINDOW_ASSETS).map(([u, f]) => [u, join(dist, f)]));
  const web = join(here, '..', '..', '..', 'web');
  const req = createRequire(join(here, '..', '..', 'package.json'));
  const font = (sub: string) => {
    try {
      return req.resolve(`@fontsource-variable/geist/files/geist-${sub}-wght-normal.woff2`);
    } catch {
      return '';
    }
  };
  return {
    '/': join(here, 'static', 'index.html'),
    '/window.js': join(here, 'static', 'window.js'),
    '/window.css': join(here, 'static', 'window.css'),
    '/office': join(here, 'static', 'office.html'),
    '/office.js': join(here, 'static', 'office.js'),
    '/tokens.css': join(web, 'src', 'tokens.css'),
    '/logo-light.svg': join(web, 'public', 'brand', 'logo-light.svg'),
    '/logo-dark.svg': join(web, 'public', 'brand', 'logo-dark.svg'),
    '/favicon.svg': join(web, 'public', 'brand', 'favicon.svg'),
    '/geist-latin.woff2': font('latin'),
    '/geist-latin-ext.woff2': font('latin-ext'),
  };
}

function loadAssets(log: Logger): Map<string, { body: Buffer; type: string }> {
  const out = new Map<string, { body: Buffer; type: string }>();
  for (const [url, file] of Object.entries(assetSources())) {
    try {
      const ext = file.slice(file.lastIndexOf('.') + 1);
      out.set(url, { body: readFileSync(file), type: TYPES[ext] ?? 'application/octet-stream' });
    } catch {
      log.warn(`approvals page: asset ${url} missing (${file || 'not found'})`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- binding

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const BODY_MAX = 16 * 1024;
const PAIR_BODY_MAX = 1024;

type Listen = { server: Server } | { code: string };

function listenOn(server: Server, host: string, port: number): Promise<Listen> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      resolve({ code: err.code ?? String(err) });
    };
    const onListening = () => {
      server.off('error', onError);
      resolve({ server });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host, port, exclusive: true, ipv6Only: host === '::1' });
  });
}

const closeServer = (s: Server): Promise<void> =>
  new Promise((resolve) => {
    s.closeAllConnections();
    s.close(() => resolve());
  });

/** Binds both loopback addresses on `port`; on any failure nothing stays bound. */
async function bindBoth(
  make: () => Server,
  port: number,
): Promise<{ servers: Server[]; addresses: string[] } | { code: string }> {
  const v4 = await listenOn(make(), '127.0.0.1', port);
  if ('code' in v4) return v4;
  const v6 = await listenOn(make(), '::1', port);
  if ('code' in v6) {
    // no IPv6 loopback on this machine: 127.0.0.1 alone
    if (v6.code === 'EADDRNOTAVAIL' || v6.code === 'EAFNOSUPPORT')
      return { servers: [v4.server], addresses: ['127.0.0.1'] };
    await closeServer(v4.server);
    return v6;
  }
  return { servers: [v4.server, v6.server], addresses: ['127.0.0.1', '::1'] };
}

// ---------------------------------------------------------------- requests

/** A new one-time token for the office key page, readable only by this user (the installer opens `/office#<token>`). */
function writeOfficeToken(dir: string): string {
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'office-token');
  writeFileSync(file, token, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows: the file is under the user's own profile
  }
  return token;
}

function tokenMatches(given: string | undefined | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

class TooLarge extends Error {}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > max) {
      reject(new TooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new TooLarge());
        req.pause();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const bearer = (req: IncomingMessage): string | null => {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer ([A-Za-z0-9_-]{1,100})$/.exec(h) : null;
  return m ? (m[1] as string) : null;
};

/** Starts the page. Never throws for a taken port: the result carries `windowError` and nothing is served. */
export async function startApprovalsWindow(deps: ApprovalsWindowDeps): Promise<ApprovalsWindow> {
  const dir = deps.dir ?? policyDir();
  const now = deps.now ?? Date.now;
  const log = deps.log;
  // review S4: from the policy setup wrote, so under WSL the page's own commands are `wsl -d <distro> -u <user> --`
  // the page is local (no server grammar involved): the short command when it is in place
  const cli = deps.cli ?? runnerPrefix(deps.policy.get());
  const instanceName = instanceLabel(deps.instance);
  const devices = new DeviceStore(dir, now);
  const installer = new InstallerPairStore(dir, now);
  const localPasskeys = new LocalPasskeyStore(dir, now);
  const assets = loadAssets(log);

  const officeToken = deps.office ? writeOfficeToken(dir) : null;

  let port = readPort(dir) ?? 0;
  let sessions: SessionStore | null = null;
  let ctx: WindowContext | null = null;

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((err) => {
      log.warn(`approvals page: ${String(err)}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.end();
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (!ctx || !sessions) return send(res, 503, { error: 'starting' });
    // DNS rebinding: only the two literal loopback names and the port this page is served on. WebAuthn works only on
    // `localhost` (an IP address is no relying party id), so the passkey routes answer there alone.
    const host = req.headers.host;
    const onLocalhost = host === `localhost:${port}`;
    if (host !== `127.0.0.1:${port}` && !onLocalhost)
      return send(res, 421, { error: 'use http://127.0.0.1' });
    const method = req.method ?? 'GET';
    if (method !== 'GET') {
      const site = req.headers['sec-fetch-site'];
      const type = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        ?.trim()
        .toLowerCase();
      if (
        req.headers.origin !== `http://${host}` ||
        (site !== undefined && site !== 'same-origin') ||
        type !== 'application/json'
      )
        return send(res, 403, { error: 'refused' });
      if (method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    }
    const path = (req.url ?? '/').split('?')[0] as string;

    // ---- the sign-in page: its static files and the sign-in calls, without a session
    if (method === 'GET') {
      const a = assets.get(path);
      if (a) {
        res.writeHead(200, { 'Content-Type': a.type });
        res.end(a.body);
        return;
      }
      if (path === '/api/hello')
        return send(res, 200, {
          ...headerInfo(ctx),
          port,
          approvalPasskey: localPasskeys.list().length > 0,
          passkeyHost: localOrigin(port),
        });
      if (path === '/api/challenge') return send(res, 200, sessions.challenge());
    } else if (
      (path === '/api/pair' || path === '/api/pair/state' || path === '/api/pair/known') &&
      readPort(dir) !== port
    ) {
      // `approvals port` moved the page: until the restart this old port pairs nothing (a key paired here would survive)
      return send(res, 409, {
        error: 'The approvals page moved to another port. Restart the Guildwise app and open the new link.',
      });
    } else if (path === '/api/pair') {
      let raw: string;
      try {
        raw = await readBody(req, PAIR_BODY_MAX);
      } catch (err) {
        if (err instanceof TooLarge) {
          res.setHeader('Connection', 'close');
          return send(res, 413, { error: 'too large' });
        }
        throw err;
      }
      const body = parseJson(raw);
      const keys = body && typeof body === 'object' ? Object.keys(body).sort().join(',') : '';
      const b = (body ?? {}) as { spki?: unknown; install?: unknown };
      // {spki}, or {spki, install} from the page the installer opened (the one-time token of its link)
      const withInstall = keys === 'install,spki';
      if (
        typeof b.spki !== 'string' ||
        (keys !== 'spki' && !withInstall) ||
        (withInstall && (typeof b.install !== 'string' || !INSTALL_TOKEN_RE.test(b.install)))
      )
        return send(res, 400, { error: 'send {spki}' });
      let rec: ReturnType<DeviceStore['addPending']>;
      try {
        rec = devices.addPending(b.spki, String(req.headers['user-agent'] ?? 'unknown browser'));
      } catch {
        return send(res, 400, { error: 'not an ECDSA P-256 public key' });
      }
      // the token is never logged: only whether this request is the one the waiting installer asks about
      const bind = withInstall ? installer.bind(b.install, { code: rec.code, keyHash: rec.keyHash }) : 'none';
      audit(
        dir,
        log,
        {
          action: 'pair.request',
          target: `fingerprint ${rec.fingerprint}${bind === 'ok' ? ' (installer)' : ''}`,
        },
        now,
      );
      return send(res, 200, {
        code: rec.code,
        fingerprint: rec.fingerprint,
        command:
          localCommand(cli, 'approvals pair', [rec.code]) ?? `${cliHint(`approvals pair ${rec.code}`)}`,
        expiresAt: rec.expiresAt,
        installer: bind === 'ok' ? 'waiting' : 'none',
        ...(bind === 'used' ? { installNote: 'used' } : {}),
      });
    } else if (path === '/api/pair/state') {
      // the page asks how its own request stands with the waiting installer (the code is no secret; only a state)
      let raw: string;
      try {
        raw = await readBody(req, PAIR_BODY_MAX);
      } catch (err) {
        if (err instanceof TooLarge) {
          res.setHeader('Connection', 'close');
          return send(res, 413, { error: 'too large' });
        }
        throw err;
      }
      const code = (parseJson(raw) as { code?: unknown } | null)?.code;
      if (typeof code !== 'string') return send(res, 400, { error: 'send {code}' });
      return send(res, 200, { state: installer.view(code) });
    } else if (path === '/api/session') {
      const body = await jsonBody(req, res);
      if (body === undefined) return;
      const b = (body ?? {}) as { keyHash?: unknown; nonce?: unknown; sig?: unknown };
      const r = sessions.signIn(b.keyHash, b.nonce, b.sig);
      if (!r.ok) return send(res, 401, { error: 'not paired', reason: r.reason });
      return send(res, 200, { token: r.token });
    }

    // ---- the approval passkey of this computer: localhost only
    if (path.startsWith('/api/passkey/')) {
      if (!onLocalhost) return send(res, 421, { error: `use ${localOrigin(port)}` });
      return passkeyRoute(req, res, path, method);
    }

    // ---- office work only: the key page's calls, with the one-time token the installer opened the page with
    if (path === '/api/office/key' || path === '/api/office/state') {
      if (!deps.office || !officeToken) return send(res, 404, { error: 'not found' });
      if (!tokenMatches(bearer(req), officeToken))
        return send(res, 401, { error: 'open the page from the setup link' });
      if (method === 'GET' && path === '/api/office/state') return send(res, 200, deps.office.state());
      if (method === 'POST' && path === '/api/office/key') {
        const body = await jsonBody(req, res);
        if (body === undefined) return;
        const b = (body ?? {}) as Record<string, unknown>;
        if (typeof b.provider !== 'string' || typeof b.key !== 'string')
          return send(res, 400, { error: 'send {provider, key}' });
        const answer = await deps.office.enterKey({
          provider: b.provider,
          key: b.key,
          ...(typeof b.baseUrl === 'string' ? { baseUrl: b.baseUrl } : {}),
          ...(typeof b.model === 'string' ? { model: b.model } : {}),
        });
        audit(dir, log, { action: 'office.key', target: `${b.provider}: ${answer.state}` }, now);
        return send(res, 200, answer);
      }
      return send(res, 405, { error: 'method not allowed' });
    }

    // ---- everything else needs a session
    const who = sessions.check(bearer(req));
    if (!who) return send(res, 401, { error: 'not signed in' });
    const device = who.type === 'device' ? who.keyHash : `passkey:${who.credentialId}`;
    if (method === 'POST' && path === '/api/pair/known') {
      // a browser that is already paired opened the installer's link: tell the waiting installer, so it does not wait
      const body = await jsonBody(req, res);
      if (body === undefined) return;
      if (who.type !== 'device') return send(res, 403, { error: 'refused' });
      const r = installer.bind((body as { install?: unknown } | null)?.install, {
        known: true,
        keyHash: who.keyHash,
      });
      return send(res, 200, { ok: r === 'ok' });
    }
    if (method === 'GET' && path === '/api/state')
      return send(res, 200, buildState(ctx, who.type === 'passkey' ? 'setup-passkey' : 'paired-browser'));
    if (method === 'POST' && path === '/api/change') {
      const body = await jsonBody(req, res);
      if (body === undefined) return;
      // a passkey session may refuse and remove its passkey without a second touch; anything else needs one (below)
      if (who.type === 'passkey') {
        const action = (body as { action?: unknown } | null)?.action;
        if (action !== 'held.deny' && action !== 'held.denyGroup' && action !== 'localPasskey.remove')
          return send(res, 403, { error: 'Confirm this with your passkey.' });
      }
      const r = await applyChange(ctx, device, body);
      return send(res, r.status, r.body);
    }
    return send(res, 404, { error: 'not found' });
  }

  /** The passkey routes (Host is already `localhost:<port>`). */
  async function passkeyRoute(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
  ): Promise<void> {
    if (!ctx || !sessions) return send(res, 503, { error: 'starting' });
    if (method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = await jsonBody(req, res);
    if (body === undefined) return;
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const id12 = (v: unknown) =>
      String(v)
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 12);

    if (
      (path === '/api/passkey/register/options' || path === '/api/passkey/register') &&
      readPort(dir) !== port
    )
      return send(res, 409, {
        error: 'The approvals page moved to another port. Restart the Guildwise app and start again.',
      });
    if (path === '/api/passkey/register/options') {
      const p = localPasskeys.pendingByToken(b.token);
      if (!p || (p.state !== 'waiting' && p.state !== 'opened'))
        return send(res, 403, { error: 'This link has expired. Start again from the app.' });
      localPasskeys.setPending(p.id, { state: 'opened' });
      return send(
        res,
        200,
        registrationOptions(p, {
          instance: instanceName,
          port,
          registeredIds: localPasskeys.list().map((k) => k.credentialId),
        }),
      );
    }
    if (path === '/api/passkey/register') {
      const p = localPasskeys.pendingByToken(b.token);
      if (!p || (p.state !== 'waiting' && p.state !== 'opened'))
        return send(res, 403, { error: 'This link has expired. Start again from the app.' });
      const r = completeRegistration(localPasskeys, p, b, { port, now: now() });
      if (!r.ok) {
        localPasskeys.setPending(p.id, { state: 'failed', reason: 'refused' });
        audit(
          dir,
          log,
          {
            action: 'passkey.refused',
            target: 'register',
            method: 'setup-passkey',
            after: { reason: r.reason },
          },
          now,
        );
        return send(res, 400, { error: r.reason });
      }
      audit(
        dir,
        log,
        {
          action: 'passkey.register',
          target: `passkey ${id12(r.passkey.credentialId)}`,
          device: `passkey:${r.passkey.credentialId}`,
        },
        now,
      );
      return send(res, 200, { ok: true, name: r.passkey.name });
    }
    if (path === '/api/passkey/register/failed') {
      const p = localPasskeys.pendingByToken(b.token);
      if (!p || (p.state !== 'waiting' && p.state !== 'opened'))
        return send(res, 403, { error: 'This link has expired. Start again from the app.' });
      localPasskeys.setPending(p.id, { state: 'failed', reason: failReason(b.reason) });
      return send(res, 200, { ok: true });
    }
    if (path === '/api/passkey/session-challenge') {
      const c = sessions.passkeyChallenge();
      return send(res, 200, {
        nonce: c.nonce,
        challenge: c.challenge,
        allowCredentials: localPasskeys.list().map((k) => k.credentialId),
        rpId: 'localhost',
        timeout: 60_000,
      });
    }
    if (path === '/api/passkey/session') {
      const r = sessions.signInPasskey(b.nonce, b as never, localPasskeys);
      if (!r.ok) {
        audit(
          dir,
          log,
          {
            action: 'passkey.refused',
            target: 'signin',
            method: 'setup-passkey',
            ...(r.credentialId ? { device: `passkey:${r.credentialId}` } : {}),
            after: { reason: r.reason },
          },
          now,
        );
        return send(res, 401, { error: 'not signed in', reason: r.reason });
      }
      audit(
        dir,
        log,
        {
          action: 'passkey.signin',
          target: `passkey ${id12(r.credentialId)}`,
          device: `passkey:${r.credentialId}`,
        },
        now,
      );
      return send(res, 200, { token: r.token });
    }

    // ---- the touch for one change: a passkey session
    const who = sessions.check(bearer(req));
    if (!who) return send(res, 401, { error: 'not signed in' });
    if (who.type !== 'passkey') return send(res, 403, { error: 'This needs the approval passkey.' });
    const device = `passkey:${who.credentialId}`;
    const parsed = ChangeSchema.safeParse(b.change);
    if (path === '/api/passkey/change-challenge' || path === '/api/passkey/change') {
      if (!parsed.success) {
        // a refused shape is audited by the same path as on /api/change
        await applyChange(ctx, device, b.change);
        return send(res, 403, {
          error: 'This cannot be changed on this page. Use the command shown next to it.',
        });
      }
    }
    if (path === '/api/passkey/change-challenge' && parsed.success) {
      const nonce = sessions.changeNonce();
      return send(res, 200, {
        nonce,
        challenge: passkeyChangeChallenge(
          instanceName,
          port,
          who.credentialId,
          nonce,
          changeHashOf(parsed.data),
        ),
        allowCredentials: [who.credentialId],
        rpId: 'localhost',
        timeout: 60_000,
      });
    }
    if (path === '/api/passkey/change' && parsed.success) {
      const target = `${parsed.data.action}${'id' in parsed.data ? ` ${parsed.data.id}` : ''}`;
      const v = sessions.verifyChange(localPasskeys, who, b, parsed.data);
      if (!v.ok) {
        audit(
          dir,
          log,
          { action: 'passkey.refused', target, device, method: 'setup-passkey', after: { reason: v.reason } },
          now,
        );
        return send(res, 403, { error: v.reason });
      }
      const r = await applyChange(ctx, device, parsed.data, 'passkey');
      if (r.status === 409)
        audit(
          dir,
          log,
          {
            action: 'passkey.refused',
            target,
            device,
            method: 'setup-passkey',
            after: { reason: CHANGED_AFTER_SHOWN },
          },
          now,
        );
      return send(res, r.status, r.body);
    }
    return send(res, 404, { error: 'not found' });
  }

  async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown | undefined> {
    try {
      const body = parseJson(await readBody(req, BODY_MAX));
      if (body === undefined) send(res, 400, { error: 'not JSON' });
      return body;
    } catch (err) {
      if (err instanceof TooLarge) {
        res.setHeader('Connection', 'close');
        send(res, 413, { error: 'too large' });
        return undefined;
      }
      throw err;
    }
  }

  const make = () => {
    const s = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, handler);
    s.keepAliveTimeout = 5_000;
    return s;
  };

  let bound: { servers: Server[]; addresses: string[] } | null = null;
  let windowError: string | undefined;
  if (port) {
    const r = await bindBoth(make, port);
    if ('code' in r)
      windowError = r.code === 'EADDRINUSE' ? `another program uses port ${port}` : `port ${port}: ${r.code}`;
    else bound = r;
  } else {
    // first start: pick a free port once and keep it (browser keys are tied to it)
    const [min, max] = deps.portRange ?? [PORT_MIN, PORT_MAX];
    const span = max - min + 1;
    const start = Math.floor(Math.random() * span);
    for (let i = 0; i < span && !bound; i++) {
      const p = min + ((start + i) % span);
      const r = await bindBoth(make, p);
      if ('code' in r) {
        if (r.code !== 'EADDRINUSE') {
          windowError = `port ${p}: ${r.code}`;
          port = p;
          break;
        }
        continue;
      }
      bound = r;
      port = p;
      // a fresh pick (no port file, e.g. it was lost): browsers paired under any earlier port never carry over
      const old = new DeviceStore(dir, now);
      const forgotten = old.devices().length;
      const forgottenPasskeys = localPasskeys.list().length;
      if (forgottenPasskeys > 0 || localPasskeys.pending().length > 0) localPasskeys.clear();
      if (forgotten > 0 || forgottenPasskeys > 0 || old.pending().length > 0) {
        old.writeDevices([]);
        rmSync(old.pendingDir, { recursive: true, force: true });
        audit(
          dir,
          log,
          {
            action: 'port-picked',
            target: `port ${p}`,
            before: { devices: forgotten, passkeys: forgottenPasskeys },
            after: { devices: 0, passkeys: 0 },
          },
          now,
        );
      }
      try {
        writePort(dir, p);
      } catch (err) {
        // not kept: browser keys would not survive a restart on another port, so serve nothing now
        await Promise.all(r.servers.map(closeServer));
        bound = null;
        windowError = `could not keep port ${p}: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
    }
    if (!bound && !windowError) windowError = `no free port in ${min}-${max}`;
  }

  if (!bound) {
    log.warn(`approvals page not started: ${windowError}`);
    return { port, windowError, addresses: [], close: async () => {} };
  }
  sessions = new SessionStore(devices, instanceName, port, now, localPasskeys);
  ctx = { deps, dir, cli, port, instanceName, now };
  log.info(`approvals page on http://127.0.0.1:${port}/ (instance ${instanceName})`);
  const servers = bound.servers;
  return {
    port,
    addresses: bound.addresses,
    close: async () => {
      await Promise.all(servers.map(closeServer));
    },
  };
}

function parseJson(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}
