import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GH_CLI_PIN, type GhPin, ghAsset, ghAssetUrl } from '@aom/shared';
import {
  createUserInstaller,
  type UserInstallDeps,
  type UserInstallPlan,
} from '../toolchain/user-install.ts';

/**
 * The runner's own gh: the pinned release in `<dataDir>/tools/gh/<version>`, with its config in `<dataDir>/secrets/gh`
 * (mode 0700). It is never put on PATH, and it never reads or writes a user-wide gh's config or keyring: every login
 * uses `--insecure-storage`, and every process gets {@link privateGhEnv}. The data dir is denied to agent sandboxes.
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

export function ghLogoutArgs(host: string): string[] {
  return ['auth', 'logout', '--hostname', host];
}

/**
 * The git credential helper value for a private host: the private gh with its own config. Shell-quoted for git's `!`
 * form. Never `gh auth setup-git` (that writes the user's git config).
 */
export function privateCredentialHelper(p: PrivateGhPaths): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `!GH_CONFIG_DIR=${q(p.configDir)} GH_TOKEN= GITHUB_TOKEN= ${q(p.bin)} auth git-credential`;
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

/** The doctor's GitHub line (until the doctor's typed checks land). */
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
