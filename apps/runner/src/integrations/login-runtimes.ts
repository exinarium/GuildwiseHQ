import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { IntegrationKindId, IntegrationScope, IntegrationStatus } from '@aom/shared';
import { MAIN_ACCOUNT } from '@aom/shared';
import { rememberConfigFolders } from '../adapters/account-folders.ts';
import { OWNER_MARKER } from '../adapters/claude-account-provision.ts';
import {
  ensureLoginAccount,
  type LoginAccount,
  type LoginRuntime,
  type LoginRuntimeDef,
  loginDef,
  setMainLoginDir,
  unregisterLoginAccount,
} from '../adapters/login-accounts.ts';
import {
  noteMainSignedOut,
  removeAccountCopiesLocked,
  removeMainCopiesLocked,
} from '../adapters/login-copies.ts';
import { withLoginLock } from '../adapters/login-lock.ts';
import {
  ensureCodexMainOwnedDir,
  isUnder,
  keyEnding,
  type MainSignInOwner,
  mainSignInOwner,
  runnerOwned,
  writeCodexFileStore,
} from './ai-connect.ts';
import type { LoginSpec, ParseResult, Transcript } from './session.ts';
import { findUrl } from './terminal.ts';
import {
  type AdapterEnv,
  baseStatus,
  errText,
  type IntegrationAdapter,
  type IntegrationFailure,
  type Outcome,
} from './types.ts';

/**
 * Sign-in for the login-based runtimes besides Claude Code (S-A): Codex (`codex login --device-auth`) and the Gemini CLI (Google
 * login). One class for both, driven by the runtime's definition. Each account is a folder of its own (`login-accounts.ts`); the
 * sign-in runs the CLI's own login headlessly on the workstation with that folder as its home, in the existing pseudo-terminal login
 * session, and the page shows the link and the device code (Codex) or the paste box (Gemini). `finish` never trusts the screen
 * text: it looks at the login files.
 *
 * UNVERIFIED against the real CLIs (a real login must not be started during development): the Codex screen is the documented
 * device-code flow ("Open this link ... Enter this one-time code"), the Gemini one is the documented `NO_BROWSER` flow ("Enter the
 * authorization code"). The parsers below are written from those descriptions and pinned by fixtures that say so.
 */

/** Hosts the sign-in pages may be on. The runner never hands the page a link anywhere else. */
export const CODEX_SIGN_IN_HOSTS = ['openai.com', 'chatgpt.com'];
export const GEMINI_SIGN_IN_HOSTS = ['google.com', 'googleusercontent.com'];
const hostAllowed = (host: string, allowed: readonly string[]): boolean =>
  allowed.some((a) => host === a || host.endsWith(`.${a}`));

/** `ABCD-EFGH1`: the one-time code of the device flow (letters and digits in two groups). */
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,8})\b/;

/** Codex's device flow: a link and a code to type there; nothing to paste back. */
export function parseCodexDeviceAuth(folder: string, def: LoginRuntimeDef) {
  return (t: Transcript): ParseResult => {
    if (/(?:error|failed|denied|expired)/i.test(t.sinceInput) && t.inputs > 0)
      return { failed: 'OpenAI did not accept the sign-in. Start it again.' };
    if (def.hasLogin(folder) && /(?:successfully|logged in|signed in)/i.test(t.text)) return { done: true };
    const url = findUrl(t.raw, (u) => hostAllowed(u.hostname, CODEX_SIGN_IN_HOSTS));
    if (!url) return {};
    const code = DEVICE_CODE_RE.exec(t.text)?.[1];
    return {
      awaiting: 'user',
      prompt: {
        url,
        urlHost: new URL(url).hostname,
        ...(code ? { userCode: code } : {}),
        inputKind: 'none',
      },
    };
  };
}

/** Gemini's Google login: a link, then "Enter the authorization code" and a paste. */
export function parseGeminiLogin(folder: string, def: LoginRuntimeDef) {
  return (t: Transcript): ParseResult => {
    if (t.inputs > 0 && def.hasLogin(folder)) return { done: true };
    if (t.inputs > 0 && /(?:invalid|error|failed|denied)/i.test(t.sinceInput))
      return { failed: 'Google did not accept the code. Start the sign-in again and paste the new code.' };
    const url = findUrl(t.raw, (u) => hostAllowed(u.hostname, GEMINI_SIGN_IN_HOSTS));
    if (!url) return {};
    const waiting = /authorization code/i.test(t.text);
    return {
      awaiting: waiting ? 'code' : 'user',
      prompt: {
        url,
        urlHost: new URL(url).hostname,
        inputKind: 'code',
        inputLabel: 'The authorization code the Google page shows after you sign in',
      },
    };
  };
}

/** The last 4 characters of the API key a Codex folder is signed in with (an `OPENAI_API_KEY` login), else undefined. */
export function codexKeyEnding(folder: string): string | undefined {
  try {
    const j = JSON.parse(readFileSync(join(folder, 'auth.json'), 'utf8')) as { OPENAI_API_KEY?: unknown };
    return typeof j.OPENAI_API_KEY === 'string' ? keyEnding(j.OPENAI_API_KEY) : undefined;
  } catch {
    return undefined;
  }
}

const lstatOrUndefined = (f: string): Stats | undefined => {
  try {
    return lstatSync(f);
  } catch {
    return undefined;
  }
};

/** The login registries and the programs, as the runner knows them. */
export interface LoginRuntimeHandle {
  registry: import('../adapters/login-accounts.ts').LoginAccountRegistry;
  /** The resolved program, or undefined when it is not installed (the runtime is not registered). */
  bin: () => string | undefined;
  /** Called after an account's state changed (the runner re-reports its runtimes). */
  afterChange: () => Promise<void> | void;
}

export class LoginRuntimeIntegration implements IntegrationAdapter {
  readonly kind: IntegrationKindId;
  private readonly def: LoginRuntimeDef;

  constructor(
    runtime: LoginRuntime,
    private readonly env: AdapterEnv,
  ) {
    this.kind = runtime;
    this.def = loginDef(runtime);
  }

  private get handle(): LoginRuntimeHandle | undefined {
    return this.env.loginRuntimes?.[this.def.runtime];
  }

  scopeOf(method?: string): IntegrationScope {
    return method ? 'machine' : 'workstation';
  }

  async instances(): Promise<string[]> {
    const others = (this.handle?.registry.list() ?? []).filter((a) => !a.main).map((a) => a.key);
    return ['', ...others];
  }

  private account(instance: string): LoginAccount | undefined {
    return this.handle?.registry.get(instance === '' ? MAIN_ACCOUNT : instance);
  }

  async status(instance = ''): Promise<IntegrationStatus> {
    const now = this.env.now();
    const h = this.handle;
    const method = this.def.runtime === 'codex' ? 'codex_login' : 'gemini_login';
    if (!h)
      return baseStatus(this.kind, instance, 'workstation', now, 'unavailable', {
        detail: `This Guildwise app cannot manage ${this.def.label} sign-ins: update it.`,
      });
    if (!h.bin()) {
      const installable = this.def.runtime === 'codex' && instance === '' && !!this.env.installRuntime;
      return baseStatus(this.kind, instance, 'machine', now, 'unavailable', {
        detail: installable
          ? `${this.def.label} is not installed on this computer. Install it from here.`
          : `${this.def.label} is not installed on this computer. Install it, then restart the Guildwise app.`,
        ...(installable ? { installable: true } : {}),
      });
    }
    h.registry.poll();
    const a = this.account(instance);
    if (!a)
      return baseStatus(this.kind, instance, 'machine', now, 'not_connected', {
        detail: `The account ${instance} is not set up on this computer yet. Sign in to set it up.`,
      });
    const email = this.def.emailOf(a.folder);
    const login = a.auth.state;
    if (login === 'none') {
      const found =
        this.def.runtime === 'codex' && instance === ''
          ? (await this.env.foundSignIns?.())?.codex
          : undefined;
      return baseStatus(this.kind, instance, 'machine', now, 'not_connected', {
        method,
        ...(instance === '' && this.env.runnerUserMode ? { signInMethod: method } : {}),
        ...(found ? { found } : {}),
        detail: `Not signed in. Sign in from here, or run: ${a.terminalLogin()}`,
      });
    }
    const signOut = instance === '' ? { signOut: this.signOutFact(a) } : {};
    if (login === 'expired')
      return baseStatus(this.kind, instance, 'machine', now, 'expired', {
        method,
        ...(email ? { account: email } : {}),
        ...signOut,
        detail: 'The login of this account expired. Sign in again.',
      });
    const ending = this.def.runtime === 'codex' ? codexKeyEnding(a.folder) : undefined;
    return baseStatus(this.kind, instance, 'machine', now, 'connected', {
      method: ending ? 'api_key' : method,
      ...(email ? { account: email } : {}),
      ...(ending ? { keyEnding: ending } : {}),
      ...signOut,
    });
  }

  /** Whose the main sign-in is (`mainSignInOwner`): only the runner's own may be signed out from the page. */
  private mainOwner(a: LoginAccount): MainSignInOwner {
    return mainSignInOwner({
      loginFolder: a.folder,
      accountRoot: a.root,
      runnerRoot: this.env.paths.root,
      home: this.env.home,
      mode: this.env.runnerUserMode?.(),
    });
  }

  /** The runner's answer to "can the page sign the main account out": the page shows it before anything is clicked. */
  private signOutFact(a: LoginAccount): NonNullable<IntegrationStatus['signOut']> {
    const owner = this.mainOwner(a);
    if (owner === 'runner') return { from: 'page' };
    return {
      from: 'terminal',
      reason:
        owner === 'person'
          ? `This ${this.def.provider} sign-in is also your own command line sign-in on this computer, so Guildwise does not remove it.`
          : `Guildwise cannot tell that this ${this.def.provider} sign-in is only its own, so it leaves it alone.`,
      step: this.def.signOutStep,
    };
  }

  /**
   * Signs the main account out: only when the sign-in is the runner's own (`signOutFact`), and only its sign-in files go (never
   * the folder, its settings or `loginDir`), under the locks the adapters take, so a shift copying the login never interleaves.
   * A running shift keeps its private copy and finishes; its copy never goes back (the adapters skip a missing owner file).
   */
  private async signOutMain(): Promise<Outcome> {
    const h = this.handle;
    const a = this.account('');
    if (!h || !a) return this.status('');
    const files = this.def.signInFiles(a.folder);
    const present = files.filter((f) => lstatOrUndefined(f));
    if (present.length === 0) return this.status('');
    const fact = this.signOutFact(a);
    // a sign-in file that is a link may lead anywhere: treat it as not the runner's
    const linked = present.some((f) => lstatOrUndefined(f)?.isSymbolicLink());
    if (fact.from !== 'page' || linked) {
      const why = linked
        ? {
            from: 'terminal' as const,
            reason: `Guildwise cannot tell that this ${this.def.provider} sign-in is only its own, so it leaves it alone.`,
            step: this.def.signOutStep,
          }
        : fact;
      const status = await this.status('');
      return {
        error: `${why.reason} ${why.step}`,
        code: 'not_owned',
        status: { ...status, signOut: why },
      };
    }
    let copies = 0;
    try {
      await withLoginLock(this.def.runtime, this.def.lockFiles(a.folder), () => {
        for (const f of files) rmSync(f, { force: true });
        // the agents' private copies of this sign-in go in the same step, under the same locks (no prepare or harvest between)
        noteMainSignedOut(this.def.runtime, true);
        copies = removeMainCopiesLocked(this.def.runtime, this.env.paths.agents);
      });
    } catch {
      // an fs error names the path: never passed on
      return {
        error: 'The sign-in could not be removed on this computer.',
        code: 'failed',
        status: await this.status(''),
      };
    }
    a.auth.markNone();
    a.watchedMtime = 0;
    this.env.log?.info(`${this.kind} main account: signed out from the page, ${copies} agent copies removed`);
    h.registry.refresh();
    await h.afterChange();
    return this.status('');
  }

  /**
   * `current` mode, main Codex account: the main login must live in a folder the runner owns, never the user's own
   * `~/.codex`. When it does not yet, the runner-owned `codex-main` folder is created and saved as `loginDir`. Returns the
   * folder to log in to, or why not.
   */
  private mainLoginFolder(
    h: LoginRuntimeHandle,
  ): { ok: true; folder: string } | { ok: false; error: string } {
    const current = h.registry.main.folder;
    // no mode known (an older setup): the main login stays where it is, as before
    const mode = this.env.runnerUserMode?.();
    if (mode !== 'current' || runnerOwned(current, this.env.paths.root)) return { ok: true, folder: current };
    try {
      const dir = ensureCodexMainOwnedDir(this.env.paths.root);
      rememberConfigFolders(this.env.paths);
      setMainLoginDir(this.env.paths.config, 'codex', dir);
      rememberConfigFolders(this.env.paths);
      h.registry.refresh();
      this.env.log?.info('codex main account: login moved to a runner-owned folder', { folder: dir });
      return { ok: true, folder: dir };
    } catch (err) {
      return { ok: false, error: `The Guildwise app could not make its own Codex folder: ${errText(err)}` };
    }
  }

  /** Installs Codex for the runner user (`runtime-install.ts`); the runner registers it at once. */
  async install(): Promise<Outcome> {
    if (this.def.runtime !== 'codex' || !this.env.installRuntime)
      return {
        error: `This Guildwise app cannot install ${this.def.label} from the app.`,
        code: 'unsupported',
      };
    const r = await this.env.installRuntime('codex');
    if (!r.ok) return { error: r.reason, code: 'failed', status: await this.status('') };
    await this.handle?.afterChange();
    return this.status('');
  }

  /**
   * `codex login --with-api-key` for the main account: the key goes on stdin only (never argv, never a long-lived env), in
   * the runner's own Codex folder. Only the last 4 characters ever leave the runner.
   */
  async connect(instance: string, method: string, fields: Record<string, string>): Promise<Outcome> {
    if (this.def.runtime !== 'codex' || method !== 'api_key')
      return { error: 'This method cannot be connected from here.', code: 'unsupported' };
    if (instance !== '')
      return { error: 'An API key can be set for the main Codex account only.', code: 'unsupported' };
    const key = fields.apiKey?.trim();
    if (!key) return { error: 'Nothing was entered.', code: 'failed' };
    const h = this.handle;
    if (!h)
      return { error: `This Guildwise app cannot manage ${this.def.label} sign-ins.`, code: 'unsupported' };
    const bin = h.bin();
    if (!bin) return { error: `${this.def.label} is not installed on this computer.`, code: 'unavailable' };
    const where = this.mainLoginFolder(h);
    if (!where.ok) return { error: where.error, code: 'failed' };
    writeCodexFileStore(
      where.folder,
      runnerOwned(where.folder, this.env.paths.root) || this.isRunnerHome(where.folder),
    );
    const r = await this.env.exec.run(bin, ['login', '--with-api-key'], {
      timeoutMs: 30_000,
      input: `${key}\n`,
      env: { CODEX_HOME: where.folder, OPENAI_API_KEY: '' },
      cwd: this.env.sessionCwd,
    });
    h.registry.poll();
    const account = this.account('');
    if (r.exitCode !== 0 || !account?.hasLogin())
      return {
        error: 'Codex did not accept the key. Check that it is complete and not revoked.',
        code: 'refused',
      };
    account.auth.markOk();
    await h.afterChange();
    return this.status('');
  }

  /** Dedicated mode: the runner user's own `~/.codex` is its own location. */
  private isRunnerHome(folder: string): boolean {
    return (this.env.runnerUserMode?.() ?? 'current') === 'dedicated' && isUnder(folder, this.env.home);
  }

  /** Re-reads the login files (no network call: a sign-in that works is what the files say). */
  async test(instance = ''): Promise<IntegrationStatus> {
    const h = this.handle;
    const a = this.account(instance);
    if (h && a) {
      if (!a.hasLogin()) a.auth.markNone();
      else if (a.auth.state === 'none') a.auth.markOk();
      await h.afterChange();
    }
    return this.status(instance);
  }

  async begin(instance: string, method: string): Promise<LoginSpec | IntegrationFailure> {
    const want = this.def.runtime === 'codex' ? 'codex_login' : 'gemini_login';
    if (method !== want)
      return { error: 'This sign-in cannot be started from here yet.', code: 'unsupported' };
    const h = this.handle;
    if (!h)
      return { error: `This Guildwise app cannot manage ${this.def.label} sign-ins.`, code: 'unsupported' };
    const bin = h.bin();
    if (!bin)
      return {
        error: `${this.def.label} is not installed on this computer. Install it, then restart the Guildwise app.`,
        code: 'unavailable',
      };
    if (instance === '' && this.def.runtime === 'codex') {
      const where = this.mainLoginFolder(h);
      if (!where.ok) return { error: where.error, code: 'failed' };
      writeCodexFileStore(
        where.folder,
        runnerOwned(where.folder, this.env.paths.root) || this.isRunnerHome(where.folder),
      );
    }
    let account = this.account(instance);
    if (!account && instance !== '') {
      const r = ensureLoginAccount(this.def, instance, {
        home: this.env.home,
        root: this.env.paths.root,
        configPath: this.env.paths.config,
        mainFolder: h.registry.main.folder,
      });
      if (!r.ok) return { error: r.error ?? 'The account could not be set up.', code: 'failed' };
      rememberConfigFolders(this.env.paths);
      h.registry.refresh();
      account = this.account(instance);
    }
    if (!account) return { error: 'The account could not be set up.', code: 'failed' };
    const key = account.key;
    const folder = account.folder;
    const root = account.root;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    mkdirSync(this.env.sessionCwd, { recursive: true });
    const hint = account.terminalLogin();
    const log = this.env.log;
    log?.info(`${this.kind} account ${key}: sign-in started`, { folder });
    const finish: LoginSpec['finish'] = async () => {
      h.registry.poll();
      if (!account.hasLogin()) {
        log?.warn(`${this.kind} account ${key}: sign-in did not finish`, { folder });
        return { error: `Sign-in did not finish. Run ${hint} on the computer.` };
      }
      log?.info(`${this.kind} account ${key}: sign-in finished`, { folder });
      account.auth.markOk();
      await h.afterChange();
      return this.status(instance);
    };
    if (this.def.runtime === 'codex')
      return {
        cmd: bin,
        args: ['login', '--device-auth'],
        pty: true,
        env: { CODEX_HOME: root },
        cwd: this.env.sessionCwd,
        parse: parseCodexDeviceAuth(folder, this.def),
        terminalHint: hint,
        finish,
      };
    // Gemini: the CLI opens its login on start when the auth type is set; NO_BROWSER prints the link instead of opening one, and
    // the login goes to a file (not the keychain) in the account's own home
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(folder, 'settings.json'),
      `${JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    return {
      cmd: bin,
      args: [],
      pty: true,
      env: { GEMINI_CLI_HOME: root, NO_BROWSER: 'true', GEMINI_FORCE_FILE_STORAGE: 'true' },
      cwd: this.env.sessionCwd,
      parse: parseGeminiLogin(folder, this.def),
      terminalHint: hint,
      finish,
    };
  }

  /**
   * Removes a named account: it is unregistered and the login the runner stored in its own folder is deleted (a folder the runner
   * did not create is only unregistered). The main account is signed out only when its sign-in is the runner's own
   * (`signOutMain`); otherwise it is refused (`not_owned`) with the reason and the one step to do in a terminal.
   */
  async remove(instance = ''): Promise<Outcome> {
    if (instance === '') return this.signOutMain();
    const h = this.handle;
    const a = this.account(instance);
    if (a && h) {
      // the folder (and so the lock) is the one prepare and harvest took, captured before the name stops leading to it
      const folder = a.folder;
      let copies = 0;
      try {
        await withLoginLock(this.def.runtime, this.def.lockFiles(folder), () => {
          // the folder stays hidden from every shift after the account goes
          rememberConfigFolders(this.env.paths);
          unregisterLoginAccount(this.env.paths.config, this.def.runtime, instance);
          h.registry.refresh();
          // the agents' copies of this account go in the same step, under the same lock (no prepare or harvest between)
          copies = removeAccountCopiesLocked(this.def.runtime, this.env.paths.agents, instance);
        });
      } catch {
        // an fs error names the path: never passed on
        return {
          error: 'The account could not be removed on this computer.',
          code: 'failed',
          status: await this.status(instance),
        };
      }
      this.env.log?.info(`${this.kind} account ${instance}: removed, ${copies} agent copies removed`);
      if (existsSync(join(a.root, OWNER_MARKER))) {
        try {
          rmSync(a.folder, { recursive: true, force: true });
          if (this.def.runtime === 'gemini' && existsSync(a.root) && readdirSync(a.root).length <= 1)
            rmSync(a.root, { recursive: true, force: true });
        } catch {
          // best effort: the account is gone either way
        }
      }
      h.registry.refresh();
      await h.afterChange();
    }
    return this.status(instance);
  }
}
