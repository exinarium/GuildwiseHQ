import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GH_CLI_PIN, GH_PLATFORMS, type GhPin, isPinnedDigest, parseMinisignPublicKey } from '@aom/shared';
import { BRAND_NAME } from './brand.ts';
import { type OfficeNodePins, usableOfficeNode } from './office-node.ts';

/**
 * The workstation installers.
 *
 * The scripts are real files under `templates/` (so they can be linted with shellcheck) and contain no placeholders:
 * a generated header assigns every per-install value from a safely quoted literal, and the fixed body only reads those
 * variables. Quoting is therefore done in exactly two functions, `shq` (bash) and `psq` (PowerShell).
 */

export type InstallerOs = 'linux' | 'macos' | 'windows';

export interface InstallerParams {
  /** The public origin of this server, without a trailing slash. */
  serverUrl: string;
  /** The one-time pairing code made for this install session. */
  pairingCode: string;
  /** The short-lived token in the script URLs; also authorises progress reports. */
  sessionToken: string;
  /** Suggested workstation name; empty: the script uses the machine's host name. */
  workstationName: string;
  /** The runner release the server serves; null when the server has none. */
  release: { version: string; sha256: string } | null;
  /** When the one-time code and the links stop working. */
  expiresAt: Date;
  generatedAt: Date;
  /** The user turned on expert mode: the installer then asks where the code lives (simple mode uses ~/src). */
  expertMode?: boolean;
  /**
   * "Only signed runners" (R27) is on for this server: the installer refuses an unsigned release and replaces an old
   * runner it finds (R21). Off (the self-hosted default): existing installs are kept and upgraded as before.
   */
  requireSignedRunners?: boolean;
  /**
   * The minisign public key line (`RW...`) this server trusts for runner releases (the official key, or
   * `AOM_RUNNER_RELEASE_PUBKEY`); null or anything that is not a public key line: none. Public data, never a secret.
   */
  releasePubkey?: string | null;
  /** GitHub's command-line tool the scripts install into the runner's own folder; default: the shared pin. */
  gh?: GhPin;
}

/** `GH_VERSION` and, per platform, the pinned file and its sha256 (empty while not pinned: the step then skips it). */
function ghLines(pin: GhPin): string[] {
  const lines = [`GH_VERSION=${shq(pin.version)}`];
  for (const k of GH_PLATFORMS) {
    const f = pin.files[k];
    const v = k.toUpperCase().replace('-', '_');
    lines.push(
      `GH_FILE_${v}=${shq(f.file)}`,
      `GH_SHA256_${v}=${shq(isPinnedDigest(f.sha256) ? f.sha256 : '')}`,
    );
  }
  return lines;
}

/** The release key as the scripts carry it: a valid minisign public key line, or empty. */
const pubkeyLine = (k: string | null | undefined): string => (k && parseMinisignPublicKey(k) ? k.trim() : '');

/** Bash single-quoted literal: everything is literal inside, except the quote itself. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
/**
 * PowerShell single-quoted literal: only the quote itself is special (doubled). Windows PowerShell 5.1 reads a script
 * without a byte order mark as the ANSI code page and treats the typographic quotes (U+2018, U+2019, U+201A, U+201B) as
 * quote characters, so any non-ASCII text (a name like "Pieter's laptop" typed with a smart quote) is emitted as
 * `[char]` code units: the generated script stays pure ASCII and survives every encoding.
 */
export const psq = (s: string): string => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: splitting on non-ASCII
  if (!/[^\u0000-\u007f]/.test(s)) return `'${s.replace(/'/g, "''")}'`;
  const parts: string[] = [];
  let run = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 128) {
      run += s[i];
      continue;
    }
    if (run) parts.push(`'${run.replace(/'/g, "''")}'`);
    run = '';
    parts.push(`[char]${code}`);
  }
  if (run) parts.push(`'${run.replace(/'/g, "''")}'`);
  return `(${parts.join(' + ')})`;
};

/** Control characters never belong in a name; one line, at most 80 characters. */
export const cleanName = (s: string): string =>
  Array.from(s, (c) => {
    const n = c.charCodeAt(0);
    return n < 32 || n === 127 ? ' ' : c;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

function templatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const d of [join(here, 'templates'), join(here, 'installer-templates')]) {
    try {
      readFileSync(join(d, 'common.sh'));
      return d;
    } catch {
      // try the next layout (source tree, or the bundled dist/)
    }
  }
  throw new Error('setup script templates not found');
}

const cache = new Map<string, string>();
const template = (name: string): string => {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  const text = readFileSync(join(templatesDir(), name), 'utf8');
  cache.set(name, text);
  return text;
};

const banner = (os: string, p: InstallerParams, comment: string): string =>
  [
    `${comment} ${BRAND_NAME} setup for ${os}: makes this computer ready for your team and installs the Guildwise app.`,
    `${comment} Generated ${p.generatedAt.toISOString()}. Contains a one-time pairing code that expires ${p.expiresAt.toISOString()};`,
    `${comment} it contains no other secret. Read it before you run it: it only installs software for your own user,`,
    `${comment} asks for administrator rights just to install system packages, and reports its progress to ${p.serverUrl}.`,
  ].join('\n');

function bashHeader(os: string, p: InstallerParams): string {
  const rel = p.release;
  return `${[
    '#!/usr/bin/env bash',
    banner(os, p, '#'),
    'set -u -o pipefail',
    '',
    `APP_NAME=${shq(BRAND_NAME)}`,
    `SERVER_URL=${shq(p.serverUrl)}`,
    `PAIRING_CODE=${shq(p.pairingCode)}`,
    `SESSION_TOKEN=${shq(p.sessionToken)}`,
    `DEFAULT_NAME=${shq(cleanName(p.workstationName))}`,
    `RELEASE_VERSION=${shq(rel?.version ?? '')}`,
    // The checksum the command was made with, for the record: the scripts check the one in the (signed) release manifest.
    '# shellcheck disable=SC2034',
    `RELEASE_SHA256=${shq(rel?.sha256 ?? '')}`,
    `EXPERT_MODE=${p.expertMode ? '1' : '0'}`,
    `REQUIRE_SIGNED_RUNNERS=${p.requireSignedRunners ? '1' : '0'}`,
    `RELEASE_PUBKEY=${shq(pubkeyLine(p.releasePubkey))}`,
    ...ghLines(p.gh ?? GH_CLI_PIN),
    'CURRENT_STEP=installer',
    'DOCTOR_FAILED=0',
    '',
  ].join('\n')}\n`;
}

/** The bash installer for Linux (also run inside WSL2 by the Windows script) or macOS. */
export function renderBash(os: 'linux' | 'macos', p: InstallerParams): string {
  return `${bashHeader(os === 'linux' ? 'Linux' : 'macOS', p)}${template('common.sh')}\n${template(os === 'linux' ? 'linux.sh' : 'macos.sh')}`;
}

export interface WindowsParams extends InstallerParams {
  /** URL of this very script (so it can save a copy of itself before a restart). */
  scriptUrl: string;
  /** URL of the Linux installer the script runs inside Ubuntu. */
  linuxScriptUrl: string;
  /**
   * Office work only (no WSL): the pinned Node zip per CPU. Absent or null for a CPU: the option is listed as not available
   * on this server yet.
   */
  officeNode?: OfficeNodePins | null;
}

export function renderPowerShell(p: WindowsParams): string {
  return `${[
    banner('Windows', p, '#'),
    `$AppName = ${psq(BRAND_NAME)}`,
    `$ServerUrl = ${psq(p.serverUrl)}`,
    `$SessionToken = ${psq(p.sessionToken)}`,
    `$ScriptUrl = ${psq(p.scriptUrl)}`,
    `$LinuxScriptUrl = ${psq(p.linuxScriptUrl)}`,
    `$DefaultName = ${psq(cleanName(p.workstationName))}`,
    `$RequireSignedRunners = ${p.requireSignedRunners ? '$true' : '$false'}`,
    // office work only: the native runner pairs with this code and checks the release manifest with this key
    `$PairingCode = ${psq(p.pairingCode)}`,
    `$ReleasePubkey = ${psq(pubkeyLine(p.releasePubkey))}`,
    ...(['x64', 'arm64'] as const).flatMap((arch) => {
      const pin = usableOfficeNode(p.officeNode?.[arch]);
      const Arch = arch === 'x64' ? 'X64' : 'Arm64';
      return [
        `$OfficeNode${Arch}Url = ${psq(pin?.url ?? '')}`,
        `$OfficeNode${Arch}Sha256 = ${psq(pin?.sha256 ?? '')}`,
      ];
    }),
    '',
  ].join('\n')}\n${template('windows.ps1')}`.replace(/\r?\n/g, '\r\n');
}

/** The two lines an expired, unknown or used install link shows. */
export function linkFailedLines(origin: string): [string, string] {
  return [
    'This install link has expired or was already used.',
    `Make a new one: ${origin}/settings/computers > Add a computer, then run the new command.`,
  ];
}

/**
 * What an expired or unknown install link serves instead of a 404 (curl -f would print only "error 22" and bash would run
 * nothing): a script that prints how to get a new link and stops before it changes anything. It holds no token, name or
 * state, so it is safe to serve to anyone.
 */
export function renderLinkFailed(kind: 'bash' | 'powershell', origin: string): string {
  const lines = linkFailedLines(origin);
  if (kind === 'powershell')
    // return, not exit: `irm | iex` runs in the person's own window, which exit would close
    return `${[...lines.map((l) => `Write-Host ${psq(l)}`), 'return', ''].join('\r\n')}`;
  return `${['#!/usr/bin/env bash', ...lines.map((l) => `printf '%s\\n' ${shq(l)} >&2`), 'exit 1', ''].join('\n')}`;
}

const WINDOWS_TLS12 = '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12';

/** What the wizard shows for "copy one command" per system. The URL carries the short-lived token. */
export function oneLiner(os: InstallerOs, scriptUrl: string): string {
  // Windows PowerShell 5.1 on older builds offers only TLS 1.0/1.1 by default, which the server refuses: ask for TLS 1.2 first.
  if (os === 'windows') return `${WINDOWS_TLS12}; irm ${psq(scriptUrl)} | iex`;
  return `curl -fsSL ${shq(scriptUrl)} | bash`;
}

export const scriptFileName = (os: InstallerOs): string =>
  os === 'windows'
    ? 'install-guildwise-hq.ps1'
    : os === 'macos'
      ? 'install-guildwise-hq-mac.sh'
      : 'install-guildwise-hq.sh';
