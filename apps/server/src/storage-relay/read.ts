import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  STORAGE_READ_TIMEOUTS,
  STORAGE_WINDOW,
  type StorageKind,
  type StorageReadPurpose,
  type StorageWriteError,
  storageError,
} from '@aom/shared';

/** One stored file to read back through the runner that holds its connection. */
export interface StorageReadRequest {
  orgId: string;
  connectionId: string;
  path: string;
  providerId?: string;
  /** The recorded size and sha256: the runner refuses a file that no longer matches them. */
  size: number;
  sha256: string;
  maxBytes: number;
  purpose: StorageReadPurpose;
}

export interface StorageReadMeta {
  size: number;
  sha256: string;
  scan: 'clean' | 'not_scanned';
}

export type StorageReadOpen =
  | { ok: true; meta: StorageReadMeta; body: Readable }
  | { ok: false; error: StorageWriteError };

export interface StorageReadRelayDeps {
  lookup(
    orgId: string,
    connectionId: string,
  ): Promise<{ kind: StorageKind; workstationId: string } | undefined>;
  isOnline(workstationId: string): boolean;
  /** Whether the runner announced `storage-read:1`. */
  supportsRead(workstationId: string): Promise<boolean>;
  send(workstationId: string, type: string, payload: Record<string, unknown>): boolean;
  /** Connection, purpose, size, outcome and duration only: never a path, a name or content. */
  log(entry: {
    connectionId: string;
    purpose: string;
    sizeBytes: number;
    outcome: string;
    latencyMs: number;
  }): void;
  config?: { maxInFlight?: number; openMs?: number; idleMs?: number; totalMs?: number };
  now?: () => number;
}

interface Pending {
  workstationId: string;
  onMeta(m: StorageReadMeta): void;
  onChunk(seq: number, data: string): void;
  onEnd(m: { chunks: number; size: number; sha256: string }): void;
  onResult(e: StorageWriteError): void;
  onGone(): void;
}

export const RUNNER_OFFLINE_MESSAGE =
  "The computer that keeps this firm's files is off. The files can be opened when it is back on.";

/**
 * The read relay from a firm's storage (docs/investigations/APP-5 section 4.3), a mirror of the write relay. The runner
 * verifies the file before the first byte; the bytes then flow to the HTTP response as a stream whose reads grant the
 * runner credit, so memory holds at most one window per transfer. Nothing is written: no file, no row, no cache.
 */
export class StorageReadRelay {
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;

  constructor(private readonly deps: StorageReadRelayDeps) {
    this.now = deps.now ?? Date.now;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  async read(req: StorageReadRequest): Promise<StorageReadOpen> {
    const started = this.now();
    const cfg = {
      maxInFlight: this.deps.config?.maxInFlight ?? 8,
      openMs: this.deps.config?.openMs ?? STORAGE_READ_TIMEOUTS.openMs,
      idleMs: this.deps.config?.idleMs ?? STORAGE_READ_TIMEOUTS.idleMs,
      totalMs: this.deps.config?.totalMs ?? STORAGE_READ_TIMEOUTS.totalMs,
    };
    const log = (outcome: string, size = 0) =>
      this.deps.log({
        connectionId: req.connectionId,
        purpose: req.purpose,
        sizeBytes: size,
        outcome,
        latencyMs: this.now() - started,
      });
    const refuse = (e: StorageWriteError): StorageReadOpen => {
      log(e.code);
      return { ok: false, error: e };
    };
    const conn = await this.deps.lookup(req.orgId, req.connectionId);
    if (!conn) return refuse(storageError('not_found', 'This storage is not set up.'));
    if (!this.deps.isOnline(conn.workstationId))
      return refuse(storageError('runner_offline', RUNNER_OFFLINE_MESSAGE));
    if (!(await this.deps.supportsRead(conn.workstationId)))
      return refuse(
        storageError(
          'unavailable',
          'The Guildwise app on that computer is too old to open files: update it.',
        ),
      );
    if (this.pending.size >= cfg.maxInFlight)
      return refuse(storageError('unavailable', 'Too many files are being opened right now: try again.'));
    if (req.size > req.maxBytes) return refuse(storageError('too_large', 'The file is too large.'));

    const ws = conn.workstationId;
    const transferId = randomUUID();
    return new Promise<StorageReadOpen>((resolve) => {
      let meta: StorageReadMeta | undefined;
      let body: Readable | undefined;
      let received = 0;
      let bytes = 0;
      let finished = false;
      const hash = createHash('sha256');
      let idleTimer: NodeJS.Timeout | undefined;
      const openTimer = setTimeout(
        () => fail(storageError('timeout', 'The computer did not answer in time.'), 'timeout'),
        cfg.openMs,
      );
      const totalTimer = setTimeout(
        () => fail(storageError('timeout', 'The file took too long.'), 'timeout'),
        cfg.totalMs,
      );
      const clear = () => {
        clearTimeout(openTimer);
        clearTimeout(totalTimer);
        if (idleTimer) clearTimeout(idleTimer);
        this.pending.delete(transferId);
      };
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => fail(storageError('timeout', 'The file stopped arriving.'), 'timeout'),
          cfg.idleMs,
        );
      };
      /** Ends the transfer with an error: before the meta the caller gets it, after it the body is destroyed. */
      const fail = (
        e: StorageWriteError,
        abortReason?: 'client_gone' | 'timeout' | 'changed' | 'shutdown',
      ) => {
        if (finished) return;
        finished = true;
        clear();
        if (abortReason) this.deps.send(ws, 'storage.read.abort', { transferId, reason: abortReason });
        log(e.code, bytes);
        if (!body) resolve({ ok: false, error: e });
        else body.destroy(new Error(e.code));
      };
      const grant = () => {
        if (!finished)
          this.deps.send(ws, 'storage.read.credit', { transferId, upTo: received + STORAGE_WINDOW });
      };
      this.pending.set(transferId, {
        workstationId: ws,
        onMeta: (m) => {
          if (meta || finished) return;
          if (m.size !== req.size || m.sha256 !== req.sha256)
            return fail(
              storageError('changed', 'The file was changed in the storage after it was sent.'),
              'changed',
            );
          meta = m;
          clearTimeout(openTimer);
          armIdle();
          body = new Readable({
            highWaterMark: 0,
            read: () => grant(),
            destroy: (err, cb) => {
              if (!finished) fail(storageError('timeout', 'The reader went away.'), 'client_gone');
              cb(err);
            },
          });
          resolve({ ok: true, meta: m, body });
        },
        onChunk: (seq, data) => {
          if (!body || finished) return;
          if (seq !== received)
            return fail(storageError('invalid', 'The file arrived out of order.'), 'changed');
          const buf = Buffer.from(data, 'base64');
          bytes += buf.length;
          if (bytes > req.size)
            return fail(storageError('changed', 'More data arrived than recorded.'), 'changed');
          received++;
          hash.update(buf);
          armIdle();
          body.push(buf);
        },
        onEnd: (m) => {
          if (!body || finished) return;
          const sha = hash.digest('hex');
          if (m.chunks !== received || m.size !== bytes || bytes !== req.size || sha !== req.sha256)
            return fail(storageError('changed', 'The file did not arrive as recorded.'));
          finished = true;
          clear();
          log('ok', bytes);
          body.push(null);
        },
        onResult: (e) => fail(e),
        onGone: () => fail(storageError('runner_offline', RUNNER_OFFLINE_MESSAGE)),
      });
      const sent = this.deps.send(ws, 'storage.read.open', {
        transferId,
        connectionId: req.connectionId,
        path: req.path,
        ...(req.providerId ? { providerId: req.providerId } : {}),
        size: req.size,
        sha256: req.sha256,
        maxBytes: req.maxBytes,
        purpose: req.purpose,
        deadlineMs: cfg.totalMs,
      });
      if (!sent) fail(storageError('runner_offline', RUNNER_OFFLINE_MESSAGE));
    });
  }

  private of(workstationId: string, transferId: string): Pending | undefined {
    const p = this.pending.get(transferId);
    return p && p.workstationId === workstationId ? p : undefined;
  }

  onMeta(workstationId: string, transferId: string, m: StorageReadMeta): void {
    this.of(workstationId, transferId)?.onMeta(m);
  }

  onChunk(workstationId: string, transferId: string, seq: number, data: string): void {
    this.of(workstationId, transferId)?.onChunk(seq, data);
  }

  onEnd(
    workstationId: string,
    transferId: string,
    m: { chunks: number; size: number; sha256: string },
  ): void {
    this.of(workstationId, transferId)?.onEnd(m);
  }

  onResult(workstationId: string, transferId: string, error: StorageWriteError): void {
    this.of(workstationId, transferId)?.onResult(error);
  }

  onDisconnect(workstationId: string): void {
    for (const p of [...this.pending.values()]) if (p.workstationId === workstationId) p.onGone();
  }
}
