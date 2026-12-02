import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

/**
 * OpenPGP checks for `aom fetch-pinned` with the host's `gpg` (to look at and export one key) and `gpgv` (to verify): no
 * OpenPGP code of our own. The tools come from fixed folders only, never from a shift's PATH, run with an exact environment in a
 * throwaway home folder, with a timeout, and on Linux inside a minimal bubblewrap box with no network.
 */

export const PGP_BIN_DIRS = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'] as const;
const TIMEOUT_MS = 60_000;

export interface PgpRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type PgpRun = (cmd: string, args: string[], cwd: string) => Promise<PgpRunResult>;

export interface PgpToolOptions {
  /** Test hook: the folders the binaries are looked for in. */
  dirs?: readonly string[];
  /** Run inside bubblewrap (default: on Linux when `bwrap` is there). */
  boxed?: boolean;
  run?: PgpRun;
}

const ENV = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } as const;

const findBin = (name: string, dirs: readonly string[]): string | undefined =>
  dirs.map((d) => join(d, name)).find((p) => existsSync(p));

const plainRun: PgpRun = (cmd, args, cwd) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        env: { ...ENV },
        timeout: TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err
          ? typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1
          : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });

/** The `bwrap` arguments that box one command: read-only /usr, the work folder writable, no network, a private /tmp. */
export function boxArgs(work: string, cmd: string, args: string[]): string[] {
  return [
    '--unshare-all',
    '--die-with-parent',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--symlink',
    'usr/bin',
    '/bin',
    '--ro-bind-try',
    '/etc/ld.so.cache',
    '/etc/ld.so.cache',
    '--ro-bind-try',
    '/etc/passwd',
    '/etc/passwd',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    work,
    work,
    '--chdir',
    work,
    '--clearenv',
    '--setenv',
    'PATH',
    ENV.PATH,
    '--setenv',
    'LANG',
    'C',
    '--',
    cmd,
    ...args,
  ];
}

export type PgpKeyInfo =
  | { ok: true; fingerprints: string[]; revoked: boolean }
  | { ok: false; reason: string };

export type PgpOutcome =
  | { kind: 'good'; fingerprint: string }
  /** The file or the signature is not right (tampered, wrong file, expired or revoked key). */
  | { kind: 'bad'; reason: string }
  /** Signed by another key; `issuer` is its fingerprint or long key id when the signature names one. */
  | { kind: 'other_key'; issuer?: string; reason: string };

export class PgpTool {
  private constructor(
    readonly gpg: string,
    readonly gpgv: string,
    private readonly run: PgpRun,
  ) {}

  /** The tools, or null when `gpg` or `gpgv` is not installed in a fixed folder. */
  static discover(o: PgpToolOptions = {}): PgpTool | null {
    const dirs = o.dirs ?? PGP_BIN_DIRS;
    const gpg = findBin('gpg', dirs);
    const gpgv = findBin('gpgv', dirs);
    if (!gpg || !gpgv) return null;
    const bwrap = process.platform === 'linux' ? findBin('bwrap', ['/usr/bin', '/usr/local/bin']) : undefined;
    const boxed = o.boxed ?? Boolean(bwrap);
    const base = o.run ?? plainRun;
    const run: PgpRun =
      boxed && bwrap && !o.run ? (cmd, args, cwd) => base(bwrap, boxArgs(cwd, cmd, args), cwd) : base;
    return new PgpTool(gpg, gpgv, run);
  }

  private common(home: string): string[] {
    return ['--batch', '--no-options', '--no-autostart', '--homedir', home];
  }

  /** The public keys a key file holds (`gpg --show-only`), with the primary fingerprint of each. */
  async inspectKey(work: string, keyFile: string): Promise<PgpKeyInfo> {
    const r = await this.run(
      this.gpg,
      [
        ...this.common(join(work, 'gnupg')),
        '--with-colons',
        '--import-options',
        'show-only',
        '--import',
        keyFile,
      ],
      work,
    );
    if (r.code !== 0) return { ok: false, reason: `gpg could not read the key file: ${firstLine(r.stderr)}` };
    const fingerprints: string[] = [];
    let revoked = false;
    let expectPrimary = false;
    for (const line of r.stdout.split('\n')) {
      const f = line.split(':');
      if (f[0] === 'sec' || f[0] === 'ssb') return { ok: false, reason: 'the key file holds a secret key' };
      if (f[0] === 'pub') {
        expectPrimary = true;
        if (f[1] === 'r') revoked = true;
      } else if (f[0] === 'fpr' && expectPrimary) {
        fingerprints.push((f[9] ?? '').toUpperCase());
        expectPrimary = false;
      }
    }
    return { ok: true, fingerprints, revoked };
  }

  /**
   * A keyring file for `gpgv` from the key file (already shown to hold exactly the pinned key): the armour taken off with
   * `gpg --dearmor`, no import and no agent. Only a key file shown to be binary OpenPGP (its first byte is a packet tag) is
   * used as it is; an armoured file that does not dearmor, or anything else, is a failure.
   */
  async makeKeyring(
    work: string,
    keyFile: string,
  ): Promise<{ ok: true; keyring: string } | { ok: false; reason: string }> {
    const form = keyFileForm(keyFile);
    if (form === 'binary') return { ok: true, keyring: keyFile };
    if (form !== 'armored')
      return { ok: false, reason: 'the key file is neither an armoured nor a binary OpenPGP key' };
    const keyring = join(work, 'keyring.gpg');
    const r = await this.run(
      this.gpg,
      [...this.common(join(work, 'gnupg')), '--output', keyring, '--dearmor', keyFile],
      work,
    );
    if (r.code === 0 && existsSync(keyring)) return { ok: true, keyring };
    return { ok: false, reason: `gpg could not take the armour off the key file: ${firstLine(r.stderr)}` };
  }

  /** `gpgv` of a detached signature against `keyring`; success needs GOODSIG and a VALIDSIG of the pinned primary key. */
  async verify(
    work: string,
    keyring: string,
    sigFile: string,
    dataFile: string,
    pinned: string,
  ): Promise<PgpOutcome> {
    const r = await this.run(
      this.gpgv,
      ['--homedir', join(work, 'gnupg'), '--status-fd', '1', '--keyring', keyring, sigFile, dataFile],
      work,
    );
    return judgeStatus(r.stdout, r.code, pinned, r.stderr);
  }
}

/**
 * Whether a key file is ASCII-armoured (`-----BEGIN PGP PUBLIC KEY BLOCK-----` after optional whitespace), binary OpenPGP
 * (the first byte has the packet-tag bit 0x80 set) or neither. Exported for tests.
 */
export function keyFileForm(keyFile: string): 'armored' | 'binary' | 'other' {
  let head: Buffer;
  try {
    const fd = openSync(keyFile, 'r');
    try {
      head = Buffer.alloc(256);
      head = head.subarray(0, readSync(fd, head, 0, head.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return 'other';
  }
  if (head.length === 0) return 'other';
  if (head.toString('latin1').trimStart().startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----'))
    return 'armored';
  return (head[0] ?? 0) & 0x80 ? 'binary' : 'other';
}

const firstLine = (t: string): string =>
  (t.split('\n').find((l) => l.trim()) ?? 'no message').trim().slice(0, 200);

/** The decision from gpgv's `--status-fd` lines. Exported for tests. */
export function judgeStatus(status: string, code: number, pinned: string, stderr = ''): PgpOutcome {
  const lines = status
    .split('\n')
    .filter((l) => l.startsWith('[GNUPG:] '))
    .map((l) => l.slice(9).split(' '));
  const has = (k: string) => lines.some((f) => f[0] === k);
  const get = (k: string) => lines.find((f) => f[0] === k);
  if (has('BADSIG'))
    return { kind: 'bad', reason: 'the signature does not match the file (tampered or the wrong file)' };
  if (has('REVKEYSIG')) return { kind: 'bad', reason: 'the signing key has been revoked' };
  if (has('EXPKEYSIG') || has('EXPSIG'))
    return { kind: 'bad', reason: 'the signature or the signing key has expired' };
  const missing = get('NO_PUBKEY');
  const errsig = get('ERRSIG');
  if (missing || errsig) {
    const issuer =
      (errsig?.[7] && /^[0-9A-Fa-f]{16,}$/.test(errsig[7]) ? errsig[7] : undefined) ??
      errsig?.[1] ??
      missing?.[1];
    return {
      kind: 'other_key',
      ...(issuer ? { issuer: issuer.toUpperCase() } : {}),
      reason: `signed by ${issuer ?? 'another key'}, not by the pinned key ${pinned}`,
    };
  }
  const valid = get('VALIDSIG');
  if (code === 0 && has('GOODSIG') && valid) {
    const primary = (valid[valid.length - 1] ?? '').toUpperCase();
    if (primary === pinned.toUpperCase()) return { kind: 'good', fingerprint: primary };
    return {
      kind: 'other_key',
      issuer: primary,
      reason: `signed by ${primary}, not by the pinned key ${pinned}`,
    };
  }
  return {
    kind: 'bad',
    reason: `gpgv did not confirm the signature (${firstLine(stderr) || `exit ${code}`})`,
  };
}
