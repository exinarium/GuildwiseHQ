import pg from 'pg';
import type { PgEventStore } from './pg-event-store.ts';

/**
 * One dedicated connection with LISTEN aom_events plus a 5 s safety poll. Reads `seq > lastSeq` in batches and
 * fans out to in-process subscribers in order. The global append lock makes commit order equal seq order,
 * so a cursor on seq can never skip a late commit (docs/ARCHITECTURE.md section 3.4).
 */
export interface NotifierOptions {
  /** First retry delay after the LISTEN connection is lost (default 250 ms). */
  reconnectMinMs?: number;
  /** Upper bound of the retry delay (default 5000 ms). */
  reconnectMaxMs?: number;
  /** Called once per loss ('lost') and once per successful reconnect ('reconnected'). */
  onStatus?: (status: 'lost' | 'reconnected') => void;
}

/** How long stop() waits for a reconnect attempt that is still in flight before it destroys that connection. */
export const STOP_ATTEMPT_TIMEOUT_MS = 2000;

export class Notifier {
  private client: pg.Client | null = null;
  private pending: pg.Client | null = null;
  private attempt: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private pid: number | null = null;
  private lastSeq = 0n;
  private running = false;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private idle: Promise<void> = Promise.resolve();
  private readonly minMs: number;
  private readonly maxMs: number;
  private readonly onStatus: (status: 'lost' | 'reconnected') => void;

  constructor(
    private readonly connectionString: string,
    private readonly store: PgEventStore,
    private readonly onError: (err: unknown) => void = () => {},
    private readonly pollMs = 5000,
    options: NotifierOptions = {},
  ) {
    this.minMs = options.reconnectMinMs ?? 250;
    this.maxMs = Math.max(this.minMs, options.reconnectMaxMs ?? 5000);
    this.onStatus = options.onStatus ?? (() => {});
  }

  get cursor(): bigint {
    return this.lastSeq;
  }

  /** Backend pid of the current LISTEN connection (tests), or null while disconnected. */
  get listenPid(): number | null {
    return this.client ? this.pid : null;
  }

  async start(): Promise<void> {
    this.lastSeq = await this.store.maxSeq();
    await this.listen();
    this.timer = setInterval(() => this.kick(), this.pollMs);
    this.timer.unref();
  }

  /** Opens a fresh connection and LISTENs; it becomes current only on success and only if not stopped. */
  private async listen(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.connectionString,
      keepAlive: true,
      connectionTimeoutMillis: 10000,
    });
    client.on('error', (e) => {
      if (this.client === client) this.lost(client, e);
    });
    client.on('end', () => {
      if (this.client === client) this.lost(client);
    });
    client.on('notification', () => this.kick());
    this.pending = client;
    try {
      await client.connect();
      if (this.stopped) {
        client.end().catch(() => {});
        return;
      }
      await client.query('LISTEN aom_events');
      const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      if (this.stopped || this.pending !== client) {
        client.end().catch(() => {});
        return;
      }
      this.pid = res.rows[0]?.pid ?? null;
      this.client = client;
    } catch (err) {
      client.end().catch(() => {});
      throw err;
    } finally {
      if (this.pending === client) this.pending = null;
    }
  }

  private lost(client: pg.Client, err?: unknown): void {
    if (this.client !== client) return;
    this.client = null;
    this.pid = null;
    client.end().catch(() => {});
    if (this.stopped) return;
    if (err !== undefined) this.onError(err);
    this.onStatus('lost');
    this.attempts = 0;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(this.maxMs, this.minMs * 2 ** Math.min(this.attempts, 20));
    this.attempts++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      this.attempt = this.listen()
        .then(() => {
          if (this.stopped) return;
          if (!this.client) {
            // lost again before we could report: keep backing off, no status
            this.schedule();
            return;
          }
          this.attempts = 0;
          this.onStatus('reconnected');
          this.kick();
        })
        .catch(() => {
          this.schedule();
        })
        .finally(() => {
          this.attempt = null;
        });
    }, delay);
    this.retryTimer.unref();
  }

  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.idle = this.drain().finally(() => {
      this.running = false;
      if (this.again && !this.stopped) {
        this.again = false;
        this.kick();
      }
    });
  }

  /** Resolves when all events committed so far have been delivered (tests). */
  async flush(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const max = await this.store.maxSeq();
      if (this.lastSeq >= max && !this.running) return;
      this.kick();
      await this.idle;
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        const batch = await this.store.readAll(this.lastSeq, 500);
        if (batch.length === 0) return;
        for (const e of batch) {
          await this.store.dispatch(e, this.onError);
          this.lastSeq = e.seq;
        }
        if (batch.length < 500) return;
      }
    } catch (err) {
      this.onError(err);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const pending = this.pending;
    if (pending) pending.end().catch(() => {});
    const attempt = this.attempt;
    if (attempt) {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        attempt.then(
          () => false,
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), STOP_ATTEMPT_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        // pg 8.23 never settles connect() after end() mid-handshake; only a stream error does.
        const stuck = this.pending ?? pending;
        (
          stuck as unknown as { connection?: { stream?: { destroy(err?: Error): void } } } | null
        )?.connection?.stream?.destroy(new Error('notifier stopped'));
        this.pending = null;
        this.attempt = null;
      }
    }
    await this.idle.catch(() => {});
    const client = this.client;
    this.client = null;
    this.pid = null;
    if (client) {
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
  }
}
