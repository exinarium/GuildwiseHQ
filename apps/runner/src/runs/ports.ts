import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { RESERVED_RUN_PORTS } from '@aom/shared';

/** Error codes of an address family the machine does not have (no IPv6): the port counts as free for that family. */
const NO_FAMILY = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

/** Binds the port on one host and closes it again: true when that worked. Never connects to anything. */
function canBind(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once('error', (err: NodeJS.ErrnoException) =>
      resolve(host.includes(':') && NO_FAMILY.has(err.code ?? '')),
    );
    s.listen({ port, host, exclusive: true, ...(host === '::' ? { ipv6Only: true } : {}) }, () =>
      s.close(() => resolve(true)),
    );
  });
}

/**
 * Can this machine listen on the port right now? Loopback and all interfaces, IPv4 and IPv6 (vite and Node bind
 * `localhost`, which often resolves to ::1). Only binds and closes: read-only towards whatever holds the port.
 */
export async function isPortFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) if (!(await canBind(port, host))) return false;
  return true;
}

/** Who listens on a port (when that can be found out). */
export interface PortHolder {
  pid?: number;
  command?: string;
}

/** A port that was still held after an environment stopped. */
export interface PortHeld extends PortHolder {
  port: number;
}

/** The inodes of the sockets listening on `port`, from /proc/net/tcp and tcp6 (state 0A = LISTEN). */
function listenInodes(port: number): Set<string> {
  const out = new Set<string>();
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const local = cols[1] ?? '';
      if (local.slice(local.lastIndexOf(':') + 1) === hex && cols[3] === '0A' && cols[9] && cols[9] !== '0')
        out.add(cols[9]);
    }
  }
  return out;
}

function holderFromProc(port: number): PortHolder | null {
  const inodes = listenInodes(port);
  if (inodes.size === 0) return null;
  let pids: string[] = [];
  try {
    pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return {};
  }
  for (const pid of pids) {
    let fds: string[] = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link = '';
      try {
        link = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m?.[1] && inodes.has(m[1])) {
        let command: string | undefined;
        try {
          command = readFileSync(`/proc/${pid}/comm`, 'utf8').trim().slice(0, 200);
        } catch {
          // gone
        }
        return { pid: Number(pid), ...(command ? { command } : {}) };
      }
    }
  }
  return {};
}

function holderFromLsof(port: number): Promise<PortHolder | null> {
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeout: 3000 }, (err, stdout) => {
      if (err && !stdout) return resolve(null);
      let pid: number | undefined;
      let command: string | undefined;
      for (const line of String(stdout).split('\n')) {
        if (line.startsWith('p') && pid === undefined) pid = Number(line.slice(1)) || undefined;
        else if (line.startsWith('c') && command === undefined) command = line.slice(1).slice(0, 200);
      }
      resolve(pid || command ? { ...(pid ? { pid } : {}), ...(command ? { command } : {}) } : null);
    });
  });
}

/**
 * Who holds a port, read-only (/proc on Linux, else lsof with a short timeout). Null when nothing could be found out
 * (the holder is "unknown"); it never signals or connects to anything.
 */
export async function portHolder(port: number): Promise<PortHolder | null> {
  if (process.platform === 'linux') {
    const h = holderFromProc(port);
    if (h && (h.pid || h.command)) return h;
  }
  return holderFromLsof(port).catch(() => null);
}

export interface CheckPortsOpts {
  attempts?: number;
  delayMs?: number;
  isFree?: (port: number) => Promise<boolean>;
  holder?: (port: number) => Promise<PortHolder | null>;
}

/**
 * The ports of `ports` that are still held. Retries briefly (a socket close can lag the process exit), then names the
 * holder of each port that is still taken. Only reads port state: it never kills what holds a port.
 */
export async function checkPortsFree(
  ports: readonly number[],
  opts: CheckPortsOpts = {},
): Promise<PortHeld[]> {
  const attempts = Math.max(1, opts.attempts ?? 5);
  const delay = opts.delayMs ?? 500;
  const isFree = opts.isFree ?? isPortFree;
  const holder = opts.holder ?? portHolder;
  let pending = [...new Set(ports)].filter((p) => Number.isInteger(p) && p > 0);
  for (let i = 0; i < attempts && pending.length > 0; i++) {
    if (i > 0) await new Promise<void>((r) => setTimeout(r, delay));
    const still: number[] = [];
    for (const p of pending) if (!(await isFree(p))) still.push(p);
    pending = still;
  }
  const out: PortHeld[] = [];
  for (const port of pending) {
    const h = await holder(port).catch(() => null);
    out.push({ port, ...(h?.pid ? { pid: h.pid } : {}), ...(h?.command ? { command: h.command } : {}) });
  }
  return out;
}

/** "port 5173 is still held by node (pid 1234)" for each held port. */
export function heldPortsText(held: readonly PortHeld[]): string {
  return held
    .map((h) => {
      const who =
        h.command && h.pid
          ? `${h.command} (pid ${h.pid})`
          : h.command
            ? h.command
            : h.pid
              ? `pid ${h.pid}`
              : '';
      return `port ${h.port} is still held${who ? ` by ${who}` : ''}`;
    })
    .join('; ');
}

export interface PortRange {
  from: number;
  to: number;
}

/**
 * Ports of environments (design D5): the default is used when it is free and nobody else on this runner holds it;
 * otherwise one is allocated from the range. `held` is what the other environments of this runner already use.
 */
export class PortAllocator {
  private cursor: number;

  constructor(
    private readonly range: PortRange,
    private readonly free: (port: number) => Promise<boolean> = isPortFree,
  ) {
    this.cursor = range.from + Math.floor(Math.random() * Math.max(1, range.to - range.from));
  }

  /** The default when usable, else a free port from the range; null when the range is exhausted. */
  async pick(
    wanted: number,
    held: ReadonlySet<number>,
    canMove: boolean,
    /** Ports not to use (the one an app just found taken). */
    exclude?: ReadonlySet<number>,
  ): Promise<{ port: number; moved: boolean } | null> {
    const usable = (p: number) => !held.has(p) && !exclude?.has(p) && !RESERVED_RUN_PORTS.includes(p);
    if (usable(wanted) && (await this.free(wanted))) return { port: wanted, moved: false };
    if (!canMove) return null;
    const size = this.range.to - this.range.from + 1;
    for (let i = 0; i < size; i++) {
      const p = this.range.from + ((this.cursor - this.range.from + i) % size);
      if (usable(p) && (await this.free(p))) {
        this.cursor = p + 1;
        return { port: p, moved: true };
      }
    }
    return null;
  }
}
