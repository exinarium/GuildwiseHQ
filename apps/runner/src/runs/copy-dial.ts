import net from 'node:net';
import { RESERVED_RUN_PORTS } from '@aom/shared';
import WebSocket, { createWebSocketStream } from 'ws';
import { serverCaOptions } from '../health/instance-ca.ts';

export type CopyDialReason = 'not_live' | 'port_refused' | 'connect_failed';

export interface CopyDialDeps {
  /** The ports of an environment that is up (empty when it is not live or is stopping): the runner's own record. */
  ports: (envId: string) => ReadonlySet<number>;
  /** Every environment the runner tracks right now that has pipes open is looked at again with this. */
  serverUrl: () => string;
  token: () => string;
  /** Ports that are never piped: the runner's own local web page and its proxy. */
  neverPorts?: () => readonly number[];
  failed: (dialId: string, reason: CopyDialReason) => void;
  log: { info(m: string): void; warn(m: string): void };
  /** How often pipes of an environment that stopped are closed (ms). */
  sweepMs?: number;
  /** The instance CA (PEM) of a hand run: added to the system roots for this socket only. */
  ca?: string;
}

interface Pipe {
  envId: string;
  tcp: net.Socket;
  ws: WebSocket;
}

/**
 * The runner's half of an owner-only address. The server asks for one pipe to a copy's port; the runner checks, against
 * its own record, that the environment is live and the port belongs to it (the server's word is never enough), connects
 * to `127.0.0.1:<port>` and dials back a WebSocket that the server uses as one HTTP connection. Nothing of the traffic
 * is read or logged here, only counts. When an environment stops, its pipes are destroyed.
 */
export class CopyDialer {
  private pipes = new Set<Pipe>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: CopyDialDeps) {
    this.timer = setInterval(() => this.sweep(), deps.sweepMs ?? 2000);
    this.timer.unref?.();
  }

  get open(): number {
    return this.pipes.size;
  }

  handle(m: { dialId: string; envId: string; port: number }): void {
    const { deps } = this;
    if (RESERVED_RUN_PORTS.includes(m.port) || (deps.neverPorts?.() ?? []).includes(m.port))
      return void deps.failed(m.dialId, 'port_refused');
    const live = deps.ports(m.envId);
    if (live.size === 0) return void deps.failed(m.dialId, 'not_live');
    if (!live.has(m.port)) return void deps.failed(m.dialId, 'port_refused');
    const tcp = net.connect({ host: '127.0.0.1', port: m.port });
    let settled = false;
    tcp.once('error', () => {
      if (!settled) {
        settled = true;
        deps.failed(m.dialId, 'connect_failed');
      }
      tcp.destroy();
    });
    tcp.once('connect', () => {
      // the environment may have stopped while connecting
      if (!deps.ports(m.envId).has(m.port)) {
        settled = true;
        tcp.destroy();
        return deps.failed(m.dialId, 'not_live');
      }
      const url = new URL(`/api/runner/copy-dial/${m.dialId}`, deps.serverUrl());
      url.protocol = url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
      const ws = new WebSocket(url.toString(), {
        headers: { Authorization: `Bearer ${deps.token()}` },
        handshakeTimeout: 10_000,
        ...serverCaOptions(deps.ca),
      });
      const pipe: Pipe = { envId: m.envId, tcp, ws };
      const gone = () => {
        this.pipes.delete(pipe);
        tcp.destroy();
        ws.terminate();
      };
      ws.once('open', () => {
        settled = true;
        this.pipes.add(pipe);
        const stream = createWebSocketStream(ws);
        stream.on('error', gone);
        tcp.on('error', gone);
        tcp.pipe(stream);
        stream.pipe(tcp);
        tcp.once('close', gone);
        ws.once('close', gone);
      });
      ws.once('error', () => {
        if (!settled) {
          settled = true;
          deps.failed(m.dialId, 'connect_failed');
        }
        gone();
      });
      ws.once('unexpected-response', () => {
        if (!settled) {
          settled = true;
          deps.failed(m.dialId, 'connect_failed');
        }
        gone();
      });
    });
  }

  /** Destroys the pipes of an environment (it stopped, or is stopping). */
  closeEnv(envId: string): number {
    let n = 0;
    for (const p of [...this.pipes])
      if (p.envId === envId) {
        p.tcp.destroy();
        p.ws.terminate();
        this.pipes.delete(p);
        n++;
      }
    return n;
  }

  /** Closes the pipes of every environment that is no longer live. */
  sweep(): void {
    const seen = new Set<string>();
    for (const p of this.pipes) seen.add(p.envId);
    for (const envId of seen)
      if (this.deps.ports(envId).size === 0 && this.closeEnv(envId) > 0)
        this.deps.log.info(`copy address: closed the pipes of ${envId} (it stopped)`);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const p of [...this.pipes]) {
      p.tcp.destroy();
      p.ws.terminate();
    }
    this.pipes.clear();
  }
}
