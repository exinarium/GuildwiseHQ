import type { DesktopFile } from '@aom/shared';
import type { Command, OsKind } from '../elevate.ts';

/**
 * The last check before an update is installed. The signed manifest's sha256 is checked again on the file at rest, then
 * the OS signature: a signed running app accepts only a file signed by the same publisher (Windows subject, macOS
 * team); an unsigned test build may take an unsigned one (the signed manifest is then the authority). A present but
 * invalid OS signature is always refused. Nothing is installed before this passes.
 */

/** What the OS says about one file's code signature. */
export type OsSignature =
  | { state: 'signed'; publisher: string }
  | { state: 'unsigned' }
  /** A signature is present but does not verify (Windows HashMismatch, codesign --verify fails, spctl refuses). */
  | { state: 'invalid'; detail: string };

export type GateResult =
  | { ok: true }
  | { ok: false; reason: 'changed' | 'publisher' | 'invalid_signature' | 'package' };

// ------------------------------------------------------------------------------------------ commands and parsers

/** Windows: Authenticode of one file; the path is an argument, never part of the script. */
export const windowsSignatureCommand = (path: string): Command => ({
  file: 'powershell.exe',
  args: [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-AuthenticodeSignature -LiteralPath $args[0] | Select-Object @{n='Status';e={[string]$_.Status}},@{n='Subject';e={$_.SignerCertificate.Subject}} | ConvertTo-Json -Compress",
    path,
  ],
});

export function parseWindowsSignature(stdout: string): OsSignature {
  try {
    const j = JSON.parse(stdout.trim()) as { Status?: string; Subject?: string | null };
    if (j.Status === 'Valid' && j.Subject) return { state: 'signed', publisher: j.Subject };
    if (j.Status === 'NotSigned') return { state: 'unsigned' };
    return { state: 'invalid', detail: String(j.Status ?? 'unknown') };
  } catch {
    return { state: 'invalid', detail: 'unreadable signature check' };
  }
}

/** macOS: `codesign -dv` prints `TeamIdentifier=<id>` (or `not set` for ad-hoc) on stderr. */
export const macTeamCommand = (app: string): Command => ({
  file: '/usr/bin/codesign',
  args: ['-dv', '--verbose=2', app],
});
export const macVerifyCommand = (app: string): Command => ({
  file: '/usr/bin/codesign',
  args: ['--verify', '--deep', '--strict', app],
});
export const macAssessCommand = (app: string): Command => ({
  file: '/usr/sbin/spctl',
  args: ['--assess', '--type', 'execute', app],
});

export function parseMacTeam(output: string): string | null {
  const m = /^TeamIdentifier=(.+)$/m.exec(output);
  const team = m?.[1]?.trim();
  return team && team !== 'not set' ? team : null;
}

/** Linux: the package name inside a deb or rpm. */
export const linuxPackageNameCommand = (path: string, kind: 'deb' | 'rpm'): Command =>
  kind === 'deb'
    ? { file: '/usr/bin/dpkg-deb', args: ['-f', path, 'Package'] }
    : { file: '/usr/bin/rpm', args: ['-qp', '--qf', '%{NAME}', path] };

export const LINUX_PACKAGE_NAME = 'guildwise';

// ------------------------------------------------------------------------------------------ the gate

export interface Run {
  (cmd: Command): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface GateInput {
  os: OsKind;
  path: string;
  expected: Pick<DesktopFile, 'sha256' | 'kind'>;
  /** The running app: its executable (Windows) or bundle (macOS). */
  running: string;
  sha256: (path: string) => Promise<string>;
  run: Run;
}

async function windowsSig(run: Run, path: string): Promise<OsSignature> {
  const r = await run(windowsSignatureCommand(path));
  return parseWindowsSignature(r.stdout);
}

async function macSig(run: Run, app: string, assess: boolean): Promise<OsSignature> {
  const team = parseMacTeam((await run(macTeamCommand(app))).stderr);
  if (!team) return { state: 'unsigned' };
  if ((await run(macVerifyCommand(app))).code !== 0) return { state: 'invalid', detail: 'codesign --verify' };
  if (assess && (await run(macAssessCommand(app))).code !== 0) return { state: 'invalid', detail: 'spctl' };
  return { state: 'signed', publisher: team };
}

/** The publisher rule, on what the OS said about the running app and the new file. */
export function publisherRule(running: OsSignature, next: OsSignature): GateResult {
  if (next.state === 'invalid') return { ok: false, reason: 'invalid_signature' };
  if (running.state === 'signed') {
    if (next.state !== 'signed' || next.publisher !== running.publisher)
      return { ok: false, reason: 'publisher' };
    return { ok: true };
  }
  // an unsigned (or unreadable) running app is a test build: the signed manifest is the authority
  return { ok: true };
}

export async function gateInstall(input: GateInput): Promise<GateResult> {
  if ((await input.sha256(input.path)) !== input.expected.sha256) return { ok: false, reason: 'changed' };
  if (input.os === 'win32') {
    const running = await windowsSig(input.run, input.running);
    return publisherRule(running, await windowsSig(input.run, input.path));
  }
  if (input.os === 'darwin') {
    // `path` is the .app extracted from the update zip
    const running = await macSig(input.run, input.running, false);
    return publisherRule(running, await macSig(input.run, input.path, running.state === 'signed'));
  }
  const kind = input.expected.kind === 'rpm' ? 'rpm' : 'deb';
  const r = await input.run(linuxPackageNameCommand(input.path, kind));
  if (r.code !== 0 || r.stdout.trim() !== LINUX_PACKAGE_NAME) return { ok: false, reason: 'package' };
  return { ok: true };
}
