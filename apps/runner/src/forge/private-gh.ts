import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GH_CLI_PIN, type GhPin, ghAsset, ghAssetUrl } from '@aom/shared';
import {
  createUserInstaller,
  type UserInstallDeps,
  type UserInstallPlan,
} from '../toolchain/user-install.ts';
import type { AccessRead } from './github-access.ts';

/**
 * The runner's own gh: the pinned release in `<dataDir>/tools/gh/<version>`, with its config in `<dataDir>/secrets/gh`
 * (mode 0700). It is never put on PATH, and it never changes a user-wide gh's config or keyring: every login uses
 * `--insecure-storage`, every process gets {@link privateGhEnv} (Linux: off the keyring), and on macOS the login is
 * wrapped in {@link guardGhKeychainSlot}. The data dir is denied to agent sandboxes.
 */

export interface PrivateGhPaths {
  root: string;
  bin: string;
  configDir: string;
}

export function privateGhPaths(dataDir: string, pin: GhPin = GH_CLI_PIN): PrivateGhPaths {
  const root = join(dataDir, 'tools', 'gh');
  return { root, bin: join(root, pin.version, 'bin', 'gh'), configDir: join(dataDir, 'secrets', 'gh') };
}

/** Variables a user-wide gh setup could use to sign the private gh in elsewhere; never inherited. */
export const STRIPPED_GH_ENV = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
] as const;

/**
 * A session bus address nothing listens on. gh reaches the OS keyring on Linux through the D-Bus session bus (Secret
 * Service), and that keyring entry (`gh:<host>`) is shared with a user-wide gh: its login deletes the entry's active
 * slot even with `--insecure-storage`, and its logout deletes the user's token. With this address every keyring call of
 * the private gh fails (gh ignores those failures), so it keeps to its own config. Set, never just removed: with no
 * address the D-Bus client falls back to `$XDG_RUNTIME_DIR/bus`.
 */
export const NO_KEYRING_BUS = 'unix:path=/dev/null';

/** The environment of every private gh process. */
export function privateGhEnv(
  configDir: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || (STRIPPED_GH_ENV as readonly string[]).includes(k)) continue;
    env[k] = v;
  }
  env.DBUS_SESSION_BUS_ADDRESS = NO_KEYRING_BUS;
  env.GH_CONFIG_DIR = configDir;
  env.GH_PROMPT_DISABLED = '1';
  env.GH_NO_UPDATE_NOTIFIER = '1';
  env.NO_COLOR = '1';
  return env;
}

/** The device login: browser approval, https for git, the token kept in the private config (never the OS keyring). */
export function ghLoginArgs(host: string): string[] {
  return [
    'auth',
    'login',
    '--web',
    '--hostname',
    host,
    '--git-protocol',
    'https',
    '--insecure-storage',
    '--scopes',
    'workflow',
  ];
}

/**
 * Signs the private gh out of a host without running `gh auth logout`: that command deletes the shared OS keyring
 * entries `gh:<host>` (the active slot and the user's), which hold a user-wide gh's token on macOS and Linux desktops.
 * The private sign-in lives only in `<configDir>/hosts.yml` (`--insecure-storage`), so removing that file is the whole
 * sign-out: `gh auth status` then reports no host logged in. Never touches anything outside the private config.
 */
export function privateGhSignOut(configDir: string, rm: (file: string) => void = rmFile): void {
  rm(join(configDir, 'hosts.yml'));
}

function rmFile(file: string): void {
  rmSync(file, { force: true });
}

/**
 * The git credential helper value for a private host: the private gh with its own config. Shell-quoted for git's `!`
 * form. Never `gh auth setup-git` (that writes the user's git config).
 */
export function privateCredentialHelper(p: PrivateGhPaths, runner?: string[]): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  // with the runner's own command: `guildwise-runner git-credential` checks the limit first, then asks the private gh
  if (runner?.length)
    return `!${[...runner, 'git-credential', '--data-dir', dirname(dirname(p.configDir))].map(q).join(' ')}`;
  return `!GH_CONFIG_DIR=${q(p.configDir)} GH_TOKEN= GITHUB_TOKEN= DBUS_SESSION_BUS_ADDRESS=${q(NO_KEYRING_BUS)} ${q(p.bin)} auth git-credential`;
}

/**
 * The OS keychain slots gh uses (macOS: the login Keychain through `/usr/bin/security`, the same calls gh's keyring
 * library makes). A slot is a generic password with service `gh:<host>` and an account: `''` is gh's active slot.
 * Values never go on argv or into a log: they are read from stdout and written through `security -i` on stdin.
 */
export interface GhKeychain {
  /** The stored value, null when there is none, `unknown` when the keychain could not be read. */
  read(service: string, account: string): Promise<string | null | 'unknown'>;
  write(service: string, account: string, value: string): Promise<boolean>;
  remove(service: string, account: string): Promise<boolean>;
}

const SECURITY_BIN = '/usr/bin/security';
/** `security`'s exit code for "the specified item could not be found in the keychain". */
const SECURITY_NOT_FOUND = 44;

/** Single-quotes a word for `security -i` (it splits its input lines like a shell). */
function securityQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

export function securityKeychain(exec: {
  run(
    cmd: string,
    args: string[],
    opts?: { input?: string; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string }>;
}): GhKeychain {
  return {
    async read(service, account) {
      const r = await exec
        .run(SECURITY_BIN, ['find-generic-password', '-s', service, '-wa', account], { timeoutMs: 10_000 })
        .catch(() => null);
      if (!r) return 'unknown';
      if (r.exitCode === SECURITY_NOT_FOUND) return null;
      if (r.exitCode !== 0) return 'unknown';
      return r.stdout.replace(/\r?\n$/, '');
    },
    async write(service, account, value) {
      const line = `add-generic-password -U -s ${securityQuote(service)} -a ${securityQuote(account)} -w ${securityQuote(value)}\n`;
      const r = await exec.run(SECURITY_BIN, ['-i'], { input: line, timeoutMs: 10_000 }).catch(() => null);
      return r?.exitCode === 0;
    },
    async remove(service, account) {
      const r = await exec
        .run(SECURITY_BIN, ['delete-generic-password', '-s', service, '-a', account], { timeoutMs: 10_000 })
        .catch(() => null);
      return r?.exitCode === 0 || r?.exitCode === SECURITY_NOT_FOUND;
    },
  };
}

/** The keychain a private login must leave alone: macOS only (Linux is kept off its keyring by {@link NO_KEYRING_BUS}). */
export function defaultGhKeychain(
  exec: Parameters<typeof securityKeychain>[0],
  platform: NodeJS.Platform = process.platform,
): GhKeychain | null {
  return platform === 'darwin' ? securityKeychain(exec) : null;
}

/**
 * Keeps a user-wide gh's active token across a private `gh auth login`. gh's login always clears the active slot of the
 * shared keychain entry `gh:<host>` (and may fill it from another slot), even with `--insecure-storage`; on macOS that is
 * the user's login Keychain, which no environment variable keeps the private gh away from. So the slot is read before the
 * login, and the returned step, run once the login process has ended (any outcome), puts it back as it was: the same
 * value, or no entry when there was none. A slot that could not be read is left to gh (a locked keychain refuses gh too).
 */
export async function guardGhKeychainSlot(
  host: string,
  keychain: GhKeychain | null,
  log: (l: string) => void = () => {},
): Promise<() => Promise<void>> {
  if (!keychain) return async () => {};
  const service = `gh:${host}`;
  const before = await keychain.read(service, '').catch(() => 'unknown' as const);
  const restorable =
    before === null || (typeof before === 'string' && before !== 'unknown' && !/[\r\n]/.test(before));
  if (!restorable) {
    log(`GitHub sign-in: the keychain entry ${service} could not be read; it is left as it is`);
    return async () => {};
  }
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    const after = await keychain.read(service, '').catch(() => 'unknown' as const);
    if (after === before) return;
    const ok =
      before === null ? await keychain.remove(service, '') : await keychain.write(service, '', before);
    if (!ok) log(`GitHub sign-in: the keychain entry ${service} could not be put back as it was`);
  };
}

/** Parses git's credential request (`key=value` lines). */
export function parseCredentialRequest(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).replace(/\r$/, '');
  }
  return out;
}

/** The install plan of the pinned gh: verified archive, nothing linked. Null when this platform has no pinned digest. */
export function ghPlan(platform: string, arch: string, pin: GhPin = GH_CLI_PIN): UserInstallPlan | null {
  const asset = ghAsset(platform, arch, pin);
  if (!asset) return null;
  return {
    archives: [
      {
        url: ghAssetUrl(pin, asset.file),
        checksum: { algo: 'sha256', hex: asset.sha256 },
        format: asset.file.endsWith('.zip') ? 'zip' : 'tar',
        tool: 'gh',
        version: pin.version,
        strip: true,
      },
    ],
  };
}

/** Installs the pinned gh when it is missing. The config folder is made (0700) either way. */
export async function ensurePrivateGh(
  dataDir: string,
  deps: Partial<UserInstallDeps> = {},
  log: (l: string) => void = () => {},
  pin: GhPin = GH_CLI_PIN,
): Promise<{ ok: true; bin: string } | { ok: false; detail: string }> {
  const p = privateGhPaths(dataDir, pin);
  mkdirSync(p.configDir, { recursive: true, mode: 0o700 });
  if (existsSync(p.bin)) return { ok: true, bin: p.bin };
  // the installer puts a tool in `<root>/<tool>/<version>`: here `<dataDir>/tools/gh/<version>`
  const installer = createUserInstaller({ ...deps, root: dirname(p.root) });
  const r = await installer.install('gh', async (ctx) => ghPlan(ctx.platform, ctx.arch, pin), {}, log);
  if (r === null)
    return {
      ok: false,
      detail: `GitHub's sign-in tool (gh ${pin.version}) is not pinned for ${deps.platform ?? process.platform}/${deps.arch ?? process.arch}`,
    };
  if (!r.ok) return { ok: false, detail: r.detail };
  return existsSync(p.bin)
    ? { ok: true, bin: p.bin }
    : { ok: false, detail: `gh was installed but ${p.bin} is missing` };
}

/** The doctor's GitHub sentence (the code hosting check uses it through `privateGitHubDoctorState`). */
export function privateGhDoctorLine(s: {
  mode: 'private' | 'legacy';
  installed: boolean;
  signedIn: boolean;
  expired?: boolean;
  login?: string;
}): { ok: boolean; text: string } {
  if (s.mode === 'legacy')
    return s.signedIn
      ? { ok: true, text: 'GitHub: signed in the old way (gh on this account)' }
      : { ok: false, text: 'GitHub: not signed in' };
  if (!s.installed) return { ok: false, text: 'GitHub: not installed (GitHub sign-in tool missing)' };
  if (s.expired) return { ok: false, text: 'GitHub: sign-in expired' };
  if (!s.signedIn) return { ok: false, text: 'GitHub: not signed in' };
  return { ok: true, text: `GitHub · ${s.login ?? 'signed in'}` };
}

/** Runs the private gh (doctor); exit code and combined output. */
export type GhRun = (
  bin: string,
  args: string[],
  env: Record<string, string>,
) => Promise<{ exitCode: number; output: string }>;

/**
 * The doctor's GitHub state: private mode when `<dataDir>/github-access.json` has a github.com record, else legacy (the
 * system gh, checked the old way).
 */
export async function githubDoctorLine(
  dataDir: string,
  run: GhRun,
  o: { mode: 'private' | 'legacy'; connected: boolean; login?: string; systemGh?: string },
): Promise<{ ok: boolean; text: string }> {
  const host = 'github.com';
  if (o.mode === 'legacy') {
    const r = await run(o.systemGh ?? 'gh', ['auth', 'status', '--hostname', host], {
      ...process.env,
    } as Record<string, string>).catch(() => ({ exitCode: 127, output: '' }));
    return privateGhDoctorLine({ mode: 'legacy', installed: r.exitCode !== 127, signedIn: r.exitCode === 0 });
  }
  const p = privateGhPaths(dataDir);
  if (!existsSync(p.bin)) return privateGhDoctorLine({ mode: 'private', installed: false, signedIn: false });
  if (!o.connected) return privateGhDoctorLine({ mode: 'private', installed: true, signedIn: false });
  const r = await run(p.bin, ['auth', 'status', '--hostname', host], privateGhEnv(p.configDir)).catch(() => ({
    exitCode: 1,
    output: '',
  }));
  const expired =
    r.exitCode !== 0 && /invalid|expired|token .*(no longer|revoked)|re-?authenticate/i.test(r.output);
  return privateGhDoctorLine({
    mode: 'private',
    installed: true,
    signedIn: r.exitCode === 0,
    expired,
    ...(o.login ? { login: o.login } : {}),
  });
}

/**
 * The code hosting check's view of github.com signed in through the runner's own gh: null while there is no access record
 * for github.com (the old way decides, unchanged). An unreadable record fails closed.
 */
export async function privateGitHubDoctorState(
  dataDir: string,
  run: GhRun,
  read: AccessRead,
): Promise<{ ok: boolean; detail: string } | null> {
  if (read.kind === 'none') return null;
  const h = read.kind === 'ok' ? read.access.hosts['github.com'] : undefined;
  if (read.kind === 'ok' && !h) return null;
  const line = await githubDoctorLine(dataDir, run, {
    mode: 'private',
    connected: !!h?.connected,
    ...(h?.account ? { login: h.account.login } : {}),
  });
  if (line.ok) return { ok: true, detail: `GitHub connected${h?.account ? ` as ${h.account.login}` : ''}.` };
  return { ok: false, detail: `${line.text}.` };
}
