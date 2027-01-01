import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { type FileHandle, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ServerToRunner,
  STORAGE_CHUNK_BYTES,
  STORAGE_READ_TIMEOUTS,
  type StorageWriteError,
  storageError,
} from '@aom/shared';
import { fromNodeError } from './errors.ts';
import type { ClamdClient, QuarantineMeta, ScanVerdict } from './scan.ts';
import { type StorageConnector, StorageError } from './types.ts';

type ReadOpen = Extract<ServerToRunner, { type: 'storage.read.open' }>;

export interface StorageReaderDeps {
  spoolDir: string;
  /** The connector of a connection held here; undefined when it is not set up (or needs a new sign-in). */
  connectorOf: (connectionId: string) => StorageConnector | { error: StorageWriteError };
  send: (
    type: 'storage.read.meta' | 'storage.read.chunk' | 'storage.read.end' | 'storage.read.result',
    payload: Record<string, unknown>,
  ) => void;
  /** The scanner when the upload scan is on, with the quarantine folder; undefined when it is off. */
  scan?: () =>
    | { scanner: ClamdClient; timeoutMs: number; quarantineDir: string; unusable?: string }
    | undefined;
  quarantine?: (file: string, dir: string, meta: QuarantineMeta, now: Date) => Promise<{ base: string }>;
  now?: () => number;
  log?: (line: string) => void;
}

interface ReadTransfer {
  id: string;
  connectionId: string;
  file: string;
  controller: AbortController;
  startedAt: number;
  /** Chunks the server allows: `seq < upTo`. */
  upTo: number;
  sent: number;
  size: number;
  sha256: string;
  handle?: FileHandle;
  wake?: () => void;
  done: boolean;
}

const abortAfter = (ms: number, parent: AbortSignal) =>
  AbortSignal.any([parent, AbortSignal.timeout(Math.max(1, ms))]);

/**
 * The runner side of `storage.read.*`: reads one stored file into a private spool on this computer, checks its size and
 * sha256 against the record (and scans it when the scanner is on) before the first byte is sent, then sends it in
 * chunks only as far as the server's credit allows. The spool is always deleted. Log lines carry ids, sizes and
 * outcomes only: never a path or a file name.
 */
export class StorageReader {
  private readonly transfers = new Map<string, ReadTransfer>();
  private readonly now: () => number;
  /** Settles when a transfer has finished (tests). */
  readonly settled = new Map<string, Promise<void>>();

  constructor(private readonly deps: StorageReaderDeps) {
    this.now = deps.now ?? Date.now;
  }

  onMessage(msg: ServerToRunner): void {
    switch (msg.type) {
      case 'storage.read.open':
        this.settled.set(msg.transferId, this.open(msg));
        break;
      case 'storage.read.credit': {
        const t = this.transfers.get(msg.transferId);
        if (t && msg.upTo > t.upTo) {
          t.upTo = msg.upTo;
          t.wake?.();
        }
        break;
      }
      case 'storage.read.abort': {
        const t = this.transfers.get(msg.transferId);
        if (t) {
          t.controller.abort();
          t.wake?.();
        }
        break;
      }
      default:
        break;
    }
  }

  /** Stops every read (shutdown). */
  abortAll(): void {
    for (const t of this.transfers.values()) {
      t.controller.abort();
      t.wake?.();
    }
  }

  private log(
    t: { id: string; connectionId: string; startedAt: number },
    size: number,
    outcome: string,
  ): void {
    this.deps.log?.(
      `storage.read conn=${t.connectionId} transfer=${t.id} size=${size} ${outcome} ${this.now() - t.startedAt}ms`,
    );
  }

  private fail(t: ReadTransfer, e: StorageWriteError, size: number): void {
    if (t.done) return;
    t.done = true;
    this.deps.send('storage.read.result', { transferId: t.id, ok: false, error: e });
    this.log(t, size, e.code);
  }

  private async open(m: ReadOpen): Promise<void> {
    const t: ReadTransfer = {
      id: m.transferId,
      connectionId: m.connectionId,
      file: join(this.deps.spoolDir, `${m.transferId}.read`),
      controller: new AbortController(),
      startedAt: this.now(),
      upTo: 0,
      sent: 0,
      size: m.size,
      sha256: m.sha256,
      done: false,
    };
    if (this.transfers.has(t.id)) return;
    this.transfers.set(t.id, t);
    const signal = abortAfter(Math.min(m.deadlineMs, STORAGE_READ_TIMEOUTS.totalMs), t.controller.signal);
    try {
      const c = this.deps.connectorOf(m.connectionId);
      if ('error' in c) return this.fail(t, c.error, 0);
      const limit = Math.min(m.size, m.maxBytes);
      if (m.size > m.maxBytes)
        return this.fail(t, storageError('too_large', 'The file is too large.'), m.size);
      const h = await c.openRead(
        { path: m.path, ...(m.providerId ? { providerId: m.providerId } : {}) },
        signal,
      );
      if (h === 'not_found')
        return this.fail(t, storageError('not_found', 'The file is not in the storage.'), 0);
      // Spool on this computer, counting and hashing: never more than declared.
      mkdirSync(this.deps.spoolDir, { recursive: true, mode: 0o700 });
      const out = await open(t.file, 'wx', 0o600);
      const hash = createHash('sha256');
      let bytes = 0;
      try {
        const reader = h.stream.getReader();
        try {
          for (;;) {
            if (signal.aborted) throw new Error('aborted');
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > limit) {
              await reader.cancel().catch(() => undefined);
              return this.fail(t, storageError('too_large', 'The file is larger than recorded.'), bytes);
            }
            hash.update(value);
            await out.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      } finally {
        await out.close();
      }
      if (bytes !== m.size || hash.digest('hex') !== m.sha256)
        return this.fail(
          t,
          storageError('changed', 'The file was changed in the storage after it was sent.'),
          bytes,
        );
      let scan: 'clean' | 'not_scanned' = 'not_scanned';
      const sc = this.deps.scan?.();
      if (sc) {
        const v: ScanVerdict = sc.unusable
          ? { kind: 'failed', reason: sc.unusable }
          : await sc.scanner.scanFile(t.file, abortAfter(sc.timeoutMs, signal));
        if (v.kind === 'infected') {
          // The spooled copy is quarantined, never the firm's original.
          await this.deps
            .quarantine?.(
              t.file,
              sc.quarantineDir,
              {
                originalName: '',
                size: bytes,
                sha256: m.sha256,
                signature: v.signature,
                formId: '',
                submissionId: '',
                transferId: t.id,
                orgId: '',
                field: '',
                kind: 'read',
              },
              new Date(this.now()),
            )
            .catch(() => undefined);
          return this.fail(t, storageError('malware_detected', 'The file failed the security check.'), bytes);
        }
        if (v.kind === 'failed')
          return this.fail(t, storageError('scan_unavailable', 'The file could not be scanned.'), bytes);
        scan = 'clean';
      }
      if (signal.aborted) return this.fail(t, storageError('timeout', 'The read was stopped.'), bytes);
      this.deps.send('storage.read.meta', { transferId: t.id, size: bytes, sha256: m.sha256, scan });
      await this.stream(t, signal);
    } catch (err) {
      const e =
        signal.aborted && !t.controller.signal.aborted
          ? storageError('timeout', 'The storage did not answer in time.')
          : t.controller.signal.aborted
            ? storageError('timeout', 'The read was stopped.')
            : typedError(err);
      this.fail(t, e, 0);
    } finally {
      await t.handle?.close().catch(() => undefined);
      await rm(t.file, { force: true }).catch(() => undefined);
      this.transfers.delete(t.id);
    }
  }

  /** Sends the spooled file in chunks, never beyond the credit. */
  private async stream(t: ReadTransfer, signal: AbortSignal): Promise<void> {
    t.handle = await open(t.file, 'r');
    const buf = Buffer.alloc(STORAGE_CHUNK_BYTES);
    let pos = 0;
    let seq = 0;
    for (;;) {
      while (seq >= t.upTo && !signal.aborted) {
        const idle = new Promise<void>((resolve) => {
          t.wake = resolve;
          const timer = setTimeout(resolve, STORAGE_READ_TIMEOUTS.idleMs);
          signal.addEventListener('abort', () => resolve(), { once: true });
          timer.unref?.();
        });
        const before = t.upTo;
        await idle;
        t.wake = undefined;
        if (t.upTo === before && !signal.aborted && seq >= t.upTo)
          return this.fail(t, storageError('timeout', 'The server stopped reading.'), pos);
      }
      if (signal.aborted) return this.fail(t, storageError('timeout', 'The read was stopped.'), pos);
      const { bytesRead } = await t.handle.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      this.deps.send('storage.read.chunk', {
        transferId: t.id,
        seq,
        data: buf.subarray(0, bytesRead).toString('base64'),
      });
      pos += bytesRead;
      seq++;
    }
    t.done = true;
    this.deps.send('storage.read.end', { transferId: t.id, chunks: seq, size: pos, sha256: t.sha256 });
    this.log(t, pos, 'ok');
  }
}

function typedError(err: unknown): StorageWriteError {
  const e = err instanceof StorageError ? err : fromNodeError(err);
  return storageError(e.code, e.message);
}
