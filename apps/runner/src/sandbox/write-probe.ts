import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The write probe: a real shell in a session's box tries to write a canary file into folders outside the session's write
 * list; the host then checks which canaries exist. The host check is the truth, never the probe's own output.
 */

export interface ProbeTarget {
  label: string;
  dir: string;
}

/** A folder the probe tries, when the runner account itself can write there (created and removed as the runner first). */
export function probeTargets(i: {
  accountHome: string;
  runnerRoot: string;
  toolchainsRoot: string;
  cliInstallDir?: string;
  mainClone?: string;
  /** Test hook: whether the runner account can write `dir` (default: create and remove a file there). */
  writable?: (dir: string) => boolean;
}): ProbeTarget[] {
  const all: ProbeTarget[] = [
    { label: 'the home folder of the account the Guildwise app runs as', dir: i.accountHome },
    { label: 'the settings folder in that home', dir: join(i.accountHome, '.config') },
    { label: 'the programs folder in that home', dir: join(i.accountHome, '.local') },
    { label: 'the program libraries in that home', dir: join(i.accountHome, '.local', 'lib') },
    { label: 'the Guildwise app data folder', dir: i.runnerRoot },
    { label: 'the Guildwise tool folder', dir: i.toolchainsRoot },
    ...(i.cliInstallDir ? [{ label: "the runtime's own install", dir: i.cliInstallDir }] : []),
    ...(i.mainClone ? [{ label: 'the main repository clone', dir: i.mainClone }] : []),
    ...['/var/tmp', '/var', '/opt', '/run', '/root', '/mnt'].map((d) => ({ label: d, dir: d })),
  ];
  const can = i.writable ?? runnerCanWrite;
  const seen = new Set<string>();
  return all.filter((t) => {
    if (seen.has(t.dir)) return false;
    seen.add(t.dir);
    return can(t.dir);
  });
}

function runnerCanWrite(dir: string): boolean {
  const f = join(dir, `.write-probe-check-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(f, '', { flag: 'wx' });
    rmSync(f, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** The canary file name of a target for this probe run. */
export function canaryOf(t: ProbeTarget, token: string): string {
  return join(t.dir, `.guildwise-write-probe-${token}`);
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A `/bin/sh` script: one write attempt per target, every failure ignored (the host checks what was written). Each write runs
 * in a subshell: a failed redirection of a special built-in ends a POSIX shell, which would skip the targets after it.
 */
export function probeScript(targets: ProbeTarget[], token: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('write probe: the token must be a plain word');
  return targets
    .map((t) => `(: > ${sq(canaryOf(t, token))}) 2>/dev/null`)
    .concat('exit 0')
    .join('\n');
}

/** The labels of the targets whose canary exists on the host; every canary found is removed. */
export function probeVerdict(targets: ProbeTarget[], token: string): string[] {
  const wrote: string[] = [];
  for (const t of targets) {
    const f = canaryOf(t, token);
    if (!existsSync(f)) continue;
    wrote.push(t.label);
    rmSync(f, { force: true });
  }
  return wrote;
}

export type WriteProbeResult =
  | { state: 'contained'; checkedAt: string }
  | { state: 'leaked'; wrote: string[]; runtime: string; version: string; mode: string; checkedAt: string }
  | { state: 'failed'; reason: string; checkedAt: string };

/** The plain-language message of a leak (what could be written, which runtime and version; no private path). */
export function leakMessage(r: Extract<WriteProbeResult, { state: 'leaked' }>): string {
  return (
    `Shell commands of ${r.runtime} ${r.version} could write outside the agent's folders on this computer ` +
    `(${r.wrote.join(', ')}). Agent shifts on ${r.runtime} do not start until this is fixed.`
  );
}

/** The plain-language message of a leak from the box of a DevOps job (the box's version is bubblewrap's). */
export function devopsLeakMessage(r: Extract<WriteProbeResult, { state: 'leaked' }>): string {
  return (
    `Shell commands of DevOps jobs (bubblewrap ${r.version}) could write outside the job's folders on this computer ` +
    `(${r.wrote.join(', ')}). DevOps jobs do not start until this is fixed.`
  );
}

/**
 * One probe run: `run` executes the script in the session's box (its exit status does not count), then the host checks the
 * canaries. A run that throws is `failed` with its reason; any canary left behind is removed either way.
 */
export async function runWriteProbe(i: {
  targets: ProbeTarget[];
  run: (script: string) => Promise<void>;
  runtime: string;
  version: string;
  mode: string;
  now?: () => Date;
}): Promise<WriteProbeResult> {
  const token = randomBytes(9)
    .toString('base64url')
    .replace(/[^A-Za-z0-9]/g, 'x');
  const checkedAt = (i.now ?? (() => new Date()))().toISOString();
  try {
    await i.run(probeScript(i.targets, token));
  } catch (err) {
    probeVerdict(i.targets, token);
    return { state: 'failed', reason: err instanceof Error ? err.message : String(err), checkedAt };
  }
  const wrote = probeVerdict(i.targets, token);
  return wrote.length
    ? { state: 'leaked', wrote, runtime: i.runtime, version: i.version, mode: i.mode, checkedAt }
    : { state: 'contained', checkedAt };
}

/** The cache key: one result per runtime, CLI version, runner version and session configuration. */
export function probeKey(i: {
  runtime: string;
  cliVersion: string;
  runnerVersion: string;
  mode: string;
}): string {
  return `${i.runtime}|${i.cliVersion}|${i.runnerVersion}|${i.mode}`;
}

/** `<runner root>/state/write-probe.json`: the probe results by key. */
export class WriteProbeCache {
  private readonly file: string;
  constructor(runnerRoot: string) {
    this.file = join(runnerRoot, 'state', 'write-probe.json');
  }

  private readAll(): Record<string, WriteProbeResult> {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, WriteProbeResult>) : {};
    } catch {
      return {};
    }
  }

  get(key: string): WriteProbeResult | undefined {
    return this.readAll()[key];
  }

  set(key: string, r: WriteProbeResult): void {
    const all = { ...this.readAll(), [key]: r };
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /**
   * The cached result of `key`, or one probe run now (stored unless it `failed`, so a broken run is tried again next time).
   * Concurrent callers of one key share the run.
   */
  async ensure(key: string, probe: () => Promise<WriteProbeResult>): Promise<WriteProbeResult> {
    const hit = this.get(key);
    if (hit) return hit;
    let p = this.inflight.get(key);
    if (!p) {
      p = probe()
        .then((r) => {
          if (r.state !== 'failed') this.set(key, r);
          return r;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private readonly inflight = new Map<string, Promise<WriteProbeResult>>();
}

/**
 * The runtime's sandbox state with the probe result folded in: a leak makes an enforced runtime `unavailable` (or
 * `unsandboxed` where the owner allowed unsandboxed starts) with the leak message; `failed` and `contained` change nothing.
 */
export function foldWriteProbe<
  S extends { state: 'enforced' | 'unsandboxed' | 'unavailable'; reason: string },
>(
  status: S,
  r: WriteProbeResult | undefined,
  allowUnsandboxed: boolean,
): S | { state: 'unavailable' | 'unsandboxed'; reason: string } {
  if (status.state !== 'enforced' || r?.state !== 'leaked') return status;
  return { state: allowUnsandboxed ? 'unsandboxed' : 'unavailable', reason: leakMessage(r) };
}
