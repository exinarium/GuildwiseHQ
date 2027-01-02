import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { execa } from 'execa';

/**
 * The Claude Code login of this machine (`~/.claude/.credentials.json`, OAuth): detecting that it expired, probing
 * whether it works again, and keeping the refreshed tokens of concurrent agents from racing each other.
 *
 * Nothing here logs, returns or sends a token value: files are read to compare `expiresAt` and are copied whole.
 */

// -------------------------------------------------------------------------------------------- detection

const AUTH_FAILURE_PATTERNS: RegExp[] = [
  /OAuth session expired/i,
  /could not be refreshed/i,
  /Please run \/login/i,
  /OAuth (?:refresh )?token (?:is )?(?:no longer valid|has expired|expired|revoked)/i,
  /refresh token (?:is )?(?:no longer valid|invalid|expired|revoked)/i,
  /Failed to authenticate/i,
  /authentication_error/i,
  /invalid[ _]x-api-key|invalid_api_key/i,
  /\b401\b.*(?:unauthorized|invalid|authenticat)/i,
  /Invalid authentication credentials/i,
  /Not logged in/i,
];

/** Does this text (a result, an error line, a stderr tail) say that the Claude login does not work? */
export function isAuthFailureText(text: string | undefined | null): boolean {
  if (!text) return false;
  return AUTH_FAILURE_PATTERNS.some((re) => re.test(text));
}

/** `none`: never signed in (a config-dir account whose folder holds no login yet). `expired` and `none` both make the login unusable. */
export type ClaudeAuthState = 'ok' | 'expired' | 'none';

/** The Claude login state of this runner: `expired` pauses the runtime until a probe (or a later session) succeeds. */
export class ClaudeAuthMonitor {
  private current: ClaudeAuthState = 'ok';
  private listeners: Array<(s: ClaudeAuthState) => void> = [];
  /** When the login was found expired (ISO), for the log and the status page. */
  expiredSince: string | undefined;

  get state(): ClaudeAuthState {
    return this.current;
  }

  onChange(fn: (s: ClaudeAuthState) => void): void {
    this.listeners.push(fn);
  }

  private set(next: ClaudeAuthState): boolean {
    if (this.current === next) return false;
    this.current = next;
    this.expiredSince = next === 'expired' || next === 'none' ? new Date().toISOString() : undefined;
    for (const l of this.listeners) {
      try {
        l(next);
      } catch {
        // a listener never breaks the monitor
      }
    }
    return true;
  }

  markExpired(): boolean {
    return this.set('expired');
  }

  markNone(): boolean {
    return this.set('none');
  }

  markOk(): boolean {
    return this.set('ok');
  }

  /** The login does not work (expired, or never completed): the account is treated like one that hit its limit. */
  get unusable(): boolean {
    return this.current !== 'ok';
  }
}

// -------------------------------------------------------------------------------------------- credentials

interface OauthEntry {
  expiresAt?: number;
  [k: string]: unknown;
}
export interface CredentialsDoc {
  claudeAiOauth?: OauthEntry;
  mcpOAuth?: Record<string, OauthEntry>;
  [k: string]: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function readCredentials(path: string): CredentialsDoc | null {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isObj(doc) ? (doc as CredentialsDoc) : null;
  } catch {
    return null;
  }
}

const expiryOf = (e: unknown): number => {
  const n = isObj(e) ? e.expiresAt : undefined;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

/** When the model login's access token expires (ms since the epoch); 0 when unknown. */
export const loginExpiresAt = (doc: CredentialsDoc | null): number => expiryOf(doc?.claudeAiOauth);

/** The model login's access and refresh token (non-empty strings only); none when the doc or entry is missing. Never logged. */
export function loginTokens(doc: CredentialsDoc | null): string[] {
  const o: unknown = doc?.claudeAiOauth;
  if (!isObj(o)) return [];
  return [o.accessToken, o.refreshToken].filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/**
 * The access and refresh token of every MCP sign-in in the file (`mcpOAuth`, any server; non-empty strings only); none when
 * the doc, the map or an entry is missing or malformed. Never logged.
 */
export function mcpTokens(doc: CredentialsDoc | null): string[] {
  const m: unknown = doc?.mcpOAuth;
  if (!isObj(m)) return [];
  const out: string[] = [];
  for (const e of Object.values(m)) {
    if (!isObj(e)) continue;
    for (const v of [e.accessToken, e.refreshToken]) if (typeof v === 'string' && v.length > 0) out.push(v);
  }
  return out;
}

/** Writes the file whole, atomically (a temp file in the same folder, then a rename), readable by this user only. */
export function writeCredentialsAtomic(path: string, doc: CredentialsDoc): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

// -------------------------------------------------------------------------------------------- lock

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A runner-wide lock (a file created exclusively in the runner data dir). A lock older than `staleMs` belongs to a
 * crashed process and is taken over. Waits up to `timeoutMs`, then runs `fn` anyway (a stuck lock must not stop work).
 */
export async function withLock<T>(
  lockFile: string,
  fn: () => Promise<T>,
  opts: {
    timeoutMs?: number;
    staleMs?: number;
    /** False: a lock folder that is gone (a removed account's folder) is not created again; `fn` runs without the lock. */
    createDir?: boolean;
  } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const staleMs = opts.staleMs ?? 180_000;
  if (opts.createDir === false && !existsSync(dirname(lockFile))) return fn();
  mkdirSync(dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let held = false;
  for (;;) {
    try {
      closeSync(openSync(lockFile, 'wx', 0o600));
      held = true;
      break;
    } catch {
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > staleMs) rmSync(lockFile, { force: true });
      } catch {
        // released meanwhile
      }
      if (Date.now() > deadline) break;
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) rmSync(lockFile, { force: true });
  }
}

// -------------------------------------------------------------------------------------------- sharing

/** An access token this close to expiry is refreshed once, under the lock, before agents are started on it. */
export const REFRESH_WINDOW_MS = 10 * 60_000;

export interface CredentialPaths {
  /** The machine's own login (`~/.claude/.credentials.json`). */
  canonical: string;
  /** The agent's private copy (`<agent config dir>/.credentials.json`). */
  copy: string;
  /** The runner-wide lock file. */
  lock: string;
  /** Claude Code's profile beside the login (`.claude.json`, its `oauthAccount` names the signed-in account). */
  profile?: string;
  /** False for a named account: its lock folder is never created again once the account folder is gone. */
  createLockDir?: boolean;
}

// -------------------------------------------------------------------------------------------- account of a login

/**
 * Where an agent's copy of a login came from: the digest of its refresh token, and the account the profile named
 * (`accountUuid|organizationUuid`). Only SHA-256 digests and ids are kept, in memory; never a token, never logged.
 */
export interface LoginOrigin {
  refresh: string;
  account?: string;
}

const digest = (v: string): string => createHash('sha256').update(v).digest('hex');

function profileAccount(profileFile: string | undefined): string | undefined {
  if (!profileFile) return undefined;
  try {
    const j = JSON.parse(readFileSync(profileFile, 'utf8')) as unknown;
    const a: unknown = isObj(j) ? j.oauthAccount : undefined;
    if (!isObj(a) || typeof a.accountUuid !== 'string' || a.accountUuid.length === 0) return undefined;
    const org = typeof a.organizationUuid === 'string' ? a.organizationUuid : '';
    return `${a.accountUuid}|${org}`;
  } catch {
    return undefined;
  }
}

/** The origin of a login doc (see `LoginOrigin`); `profileFile` is the `.claude.json` beside it. */
export function loginOrigin(doc: CredentialsDoc | null, profileFile: string | undefined): LoginOrigin {
  const o: unknown = doc?.claudeAiOauth;
  const r = isObj(o) && typeof o.refreshToken === 'string' && o.refreshToken.length > 0 ? o.refreshToken : '';
  const account = profileAccount(profileFile);
  return { refresh: r ? digest(r) : '', ...(account ? { account } : {}) };
}

/**
 * Per canonical file: refresh-token digest → the digest it descends from (a token an agent refreshed and handed back). Refresh
 * tokens rotate, so equal tokens alone cannot prove the same account after a refresh; the lineage does. At most 64 per file.
 */
const lineage = new Map<string, Map<string, string>>();

const rootOf = (canonical: string, refresh: string): string =>
  lineage.get(canonical)?.get(refresh) ?? refresh;

function noteLineage(canonical: string, from: string, to: string): void {
  if (!from || !to || from === to) return;
  let m = lineage.get(canonical);
  if (!m) {
    m = new Map();
    lineage.set(canonical, m);
  }
  m.set(to, rootOf(canonical, from));
  while (m.size > 64) m.delete(m.keys().next().value as string);
}

/** Tests only: forgets the lineage. */
export function resetLoginLineage(): void {
  lineage.clear();
}

export type SameAccount = 'same' | 'different' | 'unknown';

/**
 * Is the login now in `canonical` (`current`) the account the agent's copy came from (`origin`)? Same refresh-token lineage:
 * same. Else both profiles name an account: same or different. Else (or no origin): unknown.
 */
export function sameClaudeAccount(
  origin: LoginOrigin | null | undefined,
  current: LoginOrigin,
  canonical: string,
): SameAccount {
  if (!origin) return 'unknown';
  if (
    origin.refresh &&
    current.refresh &&
    rootOf(canonical, origin.refresh) === rootOf(canonical, current.refresh)
  )
    return 'same';
  if (origin.account && current.account) return origin.account === current.account ? 'same' : 'different';
  return 'unknown';
}

/**
 * Before an agent session: gives the agent a private COPY of the machine's credentials (a symlink let the refresh of one
 * agent replace the file under the others and rotate the refresh token out from under them). When the access token
 * expires within `REFRESH_WINDOW_MS`, `refresh` runs first, under the lock, so every agent starts with a fresh token and
 * only one process refreshes at a time.
 */
export async function prepareAgentCredentials(
  p: CredentialPaths,
  opts: {
    refresh?: () => Promise<void>;
    now?: () => number;
    /** Runs under the lock right after the copy was written, with the doc written (its origin, its generation). */
    onCopied?: (doc: CredentialsDoc) => void;
    /** Runs first under the lock: false means the account is gone, so no copy is made (and the caller's copy goes). */
    allowed?: () => boolean;
  } = {},
): Promise<'copied' | 'missing'> {
  if (!existsSync(p.canonical)) return 'missing';
  const now = opts.now ?? Date.now;
  return withLock(
    p.lock,
    async () => {
      if (opts.allowed && !opts.allowed()) {
        rmSync(p.copy, { force: true });
        return 'missing';
      }
      let doc = readCredentials(p.canonical);
      if (!doc) return 'missing';
      const exp = loginExpiresAt(doc);
      if (opts.refresh && exp > 0 && exp - now() < REFRESH_WINDOW_MS) {
        try {
          await opts.refresh();
        } catch {
          // the session below reports a login that still does not work
        }
        doc = readCredentials(p.canonical) ?? doc;
      }
      rmSync(p.copy, { force: true }); // also removes a symlink left by an older runner
      writeCredentialsAtomic(p.copy, doc);
      opts.onCopied?.(doc);
      return 'copied';
    },
    lockOpts(p),
  );
}

const lockOpts = (p: CredentialPaths): { createDir?: boolean } =>
  p.createLockDir === false ? { createDir: false } : {};

/** What a harvest guard decides: false = the usual checks; true / `login` = the model login stays; `all` = nothing goes back. */
export type HarvestVerdict = boolean | 'login' | 'all';

/**
 * After an agent session: when the agent's copy holds a newer login (its Claude Code refreshed the token) or newer
 * plugin sign-ins (`mcpOAuth`), writes them back to the machine's credentials, atomically and under the lock. Entries are
 * compared by `expiresAt` only; the canonical file keeps everything else it has. Returns what was written back. A model login
 * goes back only into a file that still holds one: a signed-out file is never signed in again from a copy.
 * `guard` runs first under the lock, also when there is nothing to hand back; true or `login`: the model login of this session
 * does not go back (it ran across a sign-out), plugin sign-ins still go back while the canonical file exists; `all`: nothing
 * goes back (the account was removed). The copy is read under the lock, after the guard.
 * `origin` (where the copy came from at prepare; null: unknown): checked under the lock against the login now in the canonical
 * file; a different or unknown account gets nothing back, so the person's newer sign-in stays. Omitted: no account check.
 */
export async function harvestAgentCredentials(
  p: CredentialPaths,
  o: { guard?: () => HarvestVerdict; origin?: LoginOrigin | null } = {},
): Promise<{ login: boolean; mcp: number; account?: SameAccount }> {
  const none = { login: false, mcp: 0 };
  if (!o.guard && (!readCredentials(p.copy) || !existsSync(p.canonical))) return none;
  return withLock(
    p.lock,
    async () => {
      const verdict = o.guard?.() ?? false;
      if (verdict === 'all') return none;
      const blocked = verdict !== false;
      const copy = readCredentials(p.copy);
      const canon = existsSync(p.canonical) ? readCredentials(p.canonical) : null;
      if (!canon || !copy) return none;
      let account: SameAccount | undefined;
      if (o.origin !== undefined) {
        account = sameClaudeAccount(o.origin, loginOrigin(canon, p.profile), p.canonical);
        if (account !== 'same') return { ...none, account };
      }
      let login = false;
      let mcp = 0;
      if (
        !blocked &&
        canon.claudeAiOauth &&
        copy.claudeAiOauth &&
        loginExpiresAt(copy) > loginExpiresAt(canon)
      ) {
        const before = loginOrigin(canon, undefined).refresh;
        canon.claudeAiOauth = copy.claudeAiOauth;
        login = true;
        // the refreshed token descends from the one it replaced: later sessions of the same account still match
        noteLineage(p.canonical, before, loginOrigin(copy, undefined).refresh);
        if (o.origin?.refresh)
          noteLineage(p.canonical, o.origin.refresh, loginOrigin(copy, undefined).refresh);
      }
      for (const [k, v] of Object.entries(copy.mcpOAuth ?? {})) {
        const have = canon.mcpOAuth?.[k];
        if (!have || expiryOf(v) > expiryOf(have)) {
          canon.mcpOAuth = { ...(canon.mcpOAuth ?? {}), [k]: v };
          mcp += 1;
        }
      }
      if (login || mcp > 0) writeCredentialsAtomic(p.canonical, canon);
      return { login, mcp, ...(account ? { account } : {}) };
    },
    lockOpts(p),
  );
}

// -------------------------------------------------------------------------------------------- MCP sign-in state

export type McpAuth = 'signed_in' | 'needs_sign_in';

/**
 * Whether a plugin MCP server has a stored sign-in: a `mcpOAuth` key equal to the server's key (`plugin:atlassian:atlassian`)
 * or starting with `<key>|` (Claude Code adds a hash of the connection). An entry whose access token expired counts as
 * signed in when it has a refresh token (Claude Code refreshes it on use). Never reads or returns a token value.
 */
export function mcpAuthOf(
  creds: CredentialsDoc | null,
  serverKey: string,
  now: number = Date.now(),
): McpAuth {
  const entries = Object.entries(creds?.mcpOAuth ?? {}).filter(
    ([k]) => k === serverKey || k.startsWith(`${serverKey}|`),
  );
  for (const [, e] of entries) {
    if (!isObj(e)) continue;
    const exp = expiryOf(e);
    const hasAccess = typeof e.accessToken === 'string' && e.accessToken.length > 0;
    const hasRefresh = typeof e.refreshToken === 'string' && e.refreshToken.length > 0;
    if (hasAccess && (exp === 0 || exp > now)) return 'signed_in';
    if (hasRefresh) return 'signed_in';
  }
  return 'needs_sign_in';
}

// -------------------------------------------------------------------------------------------- probe

export type ProbeResult = 'ok' | 'expired' | 'unknown';

export interface ProbeOpts {
  bin: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  /** A seam for tests: runs a command and returns what it printed. */
  run?: (
    bin: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const defaultRun: NonNullable<ProbeOpts['run']> = async (bin, args, env) => {
  const r = await execa(bin, args, {
    env,
    extendEnv: false,
    reject: false,
    stdin: 'ignore',
    timeout: 120_000,
  });
  return { exitCode: r.exitCode ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
};

/**
 * A cheap check that the login works: `claude auth status` says at once when nobody is signed in; otherwise one
 * minimal `claude -p` call (one turn, the smallest model) exercises the token, which also refreshes it when it can.
 * 'unknown' (a network error, a missing binary) leaves the state as it is.
 */
export async function probeClaudeLogin(opts: ProbeOpts): Promise<ProbeResult> {
  const run = opts.run ?? defaultRun;
  const env = opts.env ?? process.env;
  try {
    const status = await run(opts.bin, ['auth', 'status', '--json'], env);
    if (status.exitCode === 0) {
      try {
        const j = JSON.parse(status.stdout) as { loggedIn?: unknown };
        if (j.loggedIn === false) return 'expired';
      } catch {
        // not JSON: fall through to the real call
      }
    } else if (isAuthFailureText(`${status.stdout}\n${status.stderr}`)) return 'expired';
    const r = await run(
      opts.bin,
      ['-p', 'Reply with: ok', '--max-turns', '1', '--output-format', 'json', '--model', 'haiku'],
      env,
    );
    const out = `${r.stdout}\n${r.stderr}`;
    if (isAuthFailureText(out)) return 'expired';
    if (r.exitCode !== 0) return 'unknown';
    try {
      const j = JSON.parse(r.stdout) as { is_error?: unknown; result?: unknown };
      if (j.is_error === true) return isAuthFailureText(String(j.result ?? '')) ? 'expired' : 'unknown';
    } catch {
      // plain text answer: exit 0 is enough
    }
    return 'ok';
  } catch {
    return 'unknown';
  }
}
