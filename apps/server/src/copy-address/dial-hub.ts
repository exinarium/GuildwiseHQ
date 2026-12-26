import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { RUNNER_TOKEN_PREFIX } from '@aom/shared';
import { createWebSocketStream, type WebSocket } from 'ws';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { one } from '../db/sql.ts';

export type DialFailure = 'offline' | 'timeout' | 'busy' | 'not_live' | 'port_refused' | 'connect_failed';

export class DialError extends Error {
  constructor(readonly reason: DialFailure) {
    super(`copy dial: ${reason}`);
  }
}

interface Pending {
  workstationId: string;
  envId: string;
  addressId: string;
  resolve: (d: Duplex) => void;
  reject: (e: DialError) => void;
  timer: NodeJS.Timeout;
}

interface Pipe {
  stream: Duplex;
  addressId: string;
  workstationId: string;
}

/** Pipes allowed per address. */
export const MAX_PIPES_PER_ADDRESS = 32;
export const DIAL_TIMEOUT_MS = 10_000;

/**
 * Opens byte pipes to a copy on the owner's computer. The server asks the runner (`copy.dial`); the runner checks that the
 * environment is live and the port is its own, connects to `127.0.0.1:<port>` and dials back a WebSocket, which becomes
 * the socket of one proxied HTTP connection. Everything is in memory; no byte is read, logged or stored here.
 */
export class CopyDialHub {
  private pending = new Map<string, Pending>();
  private pipes = new Map<string, Set<Pipe>>(); // by env id
  private count = 0;

  constructor(private readonly ctx: Ctx) {}

  get open(): number {
    return this.count + this.pending.size;
  }

  private ofAddress(addressId: string): number {
    let n = 0;
    for (const set of this.pipes.values()) for (const p of set) if (p.addressId === addressId) n++;
    for (const p of this.pending.values()) if (p.addressId === addressId) n++;
    return n;
  }

  /** One pipe to `port` of the environment on that computer. Rejects with the reason; never waits past the timeout. */
  dial(t: { workstationId: string; envId: string; port: number; addressId: string }): Promise<Duplex> {
    if (this.open >= this.ctx.config.copy.maxPipes || this.ofAddress(t.addressId) >= MAX_PIPES_PER_ADDRESS)
      return Promise.reject(new DialError('busy'));
    return new Promise<Duplex>((resolve, reject) => {
      const dialId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(dialId);
        reject(new DialError('timeout'));
      }, DIAL_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(dialId, {
        workstationId: t.workstationId,
        envId: t.envId,
        addressId: t.addressId,
        resolve,
        reject,
        timer,
      });
      const sent = this.ctx.services.runners.send(
        t.workstationId,
        'copy.dial',
        { dialId, envId: t.envId, port: t.port },
        this.ctx.clock.now(),
      );
      if (!sent) this.settle(dialId)?.reject(new DialError('offline'));
    });
  }

  private settle(dialId: string): Pending | undefined {
    const p = this.pending.get(dialId);
    if (!p) return undefined;
    clearTimeout(p.timer);
    this.pending.delete(dialId);
    return p;
  }

  /** `copy.dial.failed` from the runner. */
  failed(
    workstationId: string,
    dialId: string,
    reason: 'not_live' | 'port_refused' | 'connect_failed',
  ): void {
    const p = this.pending.get(dialId);
    if (!p || p.workstationId !== workstationId) return;
    this.settle(dialId)?.reject(new DialError(reason));
  }

  /** The runner dialled back: it becomes the pipe, only when the dial is pending for that computer. */
  accept(dialId: string, workstationId: string, ws: WebSocket): boolean {
    const p = this.pending.get(dialId);
    if (!p || p.workstationId !== workstationId) return false;
    this.settle(dialId);
    const stream = createWebSocketStream(ws);
    const pipe: Pipe = { stream, addressId: p.addressId, workstationId };
    let set = this.pipes.get(p.envId);
    if (!set) {
      set = new Set();
      this.pipes.set(p.envId, set);
    }
    set.add(pipe);
    this.count++;
    const gone = () => {
      if (!set?.delete(pipe)) return;
      this.count--;
      if (set.size === 0 && this.pipes.get(p.envId) === set) this.pipes.delete(p.envId);
    };
    stream.once('close', gone);
    stream.once('error', gone);
    p.resolve(stream);
    return true;
  }

  /** A computer disconnected: its waiting dials fail and its pipes close. */
  disconnected(workstationId: string): void {
    for (const [id, p] of [...this.pending])
      if (p.workstationId === workstationId) this.settle(id)?.reject(new DialError('offline'));
    for (const set of this.pipes.values())
      for (const p of [...set]) if (p.workstationId === workstationId) p.stream.destroy();
  }

  /** The environment no longer serves: every pipe of it is closed at once. */
  async envChanged(envId: string, addresses: { isServing(envId: string): Promise<boolean> }): Promise<void> {
    if (!this.pipes.has(envId)) return;
    if (await addresses.isServing(envId).catch(() => true)) return;
    this.closeEnv(envId);
  }

  closeEnv(envId: string): void {
    for (const p of [...(this.pipes.get(envId) ?? [])]) p.stream.destroy();
  }

  /** The runner's own door: `GET /api/runner/copy-dial/:dialId` with its token. Any other socket is closed with 4404. */
  async onSocket(ws: WebSocket, dialId: string, authorization: string | undefined): Promise<void> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
    let accepted = false;
    if (token?.startsWith(RUNNER_TOKEN_PREFIX)) {
      const w = await one(
        this.ctx.pool,
        `SELECT id FROM workstations WHERE token_hash=$1 AND status='active'`,
        [sha256Hex(token)],
      );
      if (w) accepted = this.accept(dialId, w.id as string, ws);
    }
    if (!accepted) ws.close(4404, 'not found');
  }
}
