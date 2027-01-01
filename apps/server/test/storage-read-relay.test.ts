import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { STORAGE_CHUNK_BYTES, STORAGE_WINDOW } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageReadRelay, type StorageReadRelayDeps } from '../src/storage-relay/read.ts';

const CONN = '0b3e7c64-5d0a-4a52-9f43-1f0f6a1d2b11';
const ORG = '1c3e7c64-5d0a-4a52-9f43-1f0f6a1d2b11';
const WS = 'ws-1';
type Frame = { type: string; payload: Record<string, any> };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * A fake runner: answers `open` with a meta (or the given error) and sends chunks only as far as the credit allows.
 */
function make(
  file: Buffer,
  opts: {
    meta?: 'ok' | 'silent' | { code: string };
    served?: Buffer;
    online?: boolean;
    supports?: boolean;
    config?: StorageReadRelayDeps['config'];
  } = {},
) {
  const frames: Frame[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const served = opts.served ?? file;
  let relay: StorageReadRelay;
  let sentSeq = 0;
  let tid = '';
  const pump = (upTo: number) => {
    const total = Math.ceil(served.length / STORAGE_CHUNK_BYTES);
    while (sentSeq < upTo && sentSeq < total) {
      const part = served.subarray(sentSeq * STORAGE_CHUNK_BYTES, (sentSeq + 1) * STORAGE_CHUNK_BYTES);
      relay.onChunk(WS, tid, sentSeq, part.toString('base64'));
      sentSeq++;
    }
    if (sentSeq === total) relay.onEnd(WS, tid, { chunks: total, size: served.length, sha256: sha(served) });
  };
  const deps: StorageReadRelayDeps = {
    lookup: async (_o, id) => (id === CONN ? { kind: 'local', workstationId: WS } : undefined),
    isOnline: () => opts.online ?? true,
    supportsRead: async () => opts.supports ?? true,
    send: (_ws, type, payload) => {
      frames.push({ type, payload: payload as Record<string, any> });
      if (type === 'storage.read.open') {
        tid = payload.transferId as string;
        const m = opts.meta ?? 'ok';
        if (m === 'silent') return true;
        queueMicrotask(() => {
          if (m === 'ok') relay.onMeta(WS, tid, { size: served.length, sha256: sha(served), scan: 'clean' });
          else relay.onResult(WS, tid, { code: m.code as never, message: 'x', retryable: false });
        });
      }
      if (type === 'storage.read.credit') queueMicrotask(() => pump(payload.upTo as number));
      return true;
    },
    log: (e) => logs.push(e),
    ...(opts.config ? { config: opts.config } : {}),
  };
  relay = new StorageReadRelay(deps);
  const req = {
    orgId: ORG,
    connectionId: CONN,
    path: 'Forms/Candidate Name.pdf',
    size: file.length,
    sha256: sha(file),
    maxBytes: 50 * 1024 * 1024,
    purpose: 'view' as const,
  };
  return { relay, frames, logs, req };
}

async function drain(body: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of body) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

afterEach(() => vi.restoreAllMocks());

describe('StorageReadRelay', () => {
  it('streams the verified file and writes nothing to disk', async () => {
    const writes = [
      vi.spyOn(fs, 'writeFileSync'),
      vi.spyOn(fs, 'createWriteStream'),
      vi.spyOn(fsp, 'writeFile'),
      vi.spyOn(fsp, 'mkdtemp'),
    ];
    const file = Buffer.alloc(STORAGE_CHUNK_BYTES * 3 + 5, 9);
    const t = make(file);
    const r = await t.relay.read(t.req);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.meta).toMatchObject({ size: file.length, scan: 'clean' });
    expect((await drain(r.body)).equals(file)).toBe(true);
    for (const w of writes) expect(w).not.toHaveBeenCalled();
    expect(t.relay.inFlight).toBe(0);
    expect(JSON.stringify(t.logs)).not.toContain('Candidate Name');
  });

  it('grants credit only as the reader drains: a slow reader holds at most one window', async () => {
    const file = Buffer.alloc(STORAGE_CHUNK_BYTES * (STORAGE_WINDOW * 3), 1);
    const t = make(file);
    const r = await t.relay.read(t.req);
    if (!r.ok) throw new Error('not ok');
    await new Promise((res) => setTimeout(res, 20));
    const credits = t.frames.filter((f) => f.type === 'storage.read.credit').map((f) => f.payload.upTo);
    expect(Math.max(0, ...credits)).toBeLessThanOrEqual(STORAGE_WINDOW + 1);
    expect((await drain(r.body)).length).toBe(file.length);
  });

  it('refuses when the runner is offline, too old, or the connection is unknown, without an open frame', async () => {
    const f = Buffer.from('x');
    const off = make(f, { online: false });
    expect(await off.relay.read(off.req)).toMatchObject({ ok: false, error: { code: 'runner_offline' } });
    const old = make(f, { supports: false });
    expect(await old.relay.read(old.req)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    const unknown = make(f);
    expect(await unknown.relay.read({ ...unknown.req, connectionId: ORG })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    for (const t of [off, old, unknown]) expect(t.frames).toEqual([]);
  });

  it('refuses a recorded size above the limit before any read', async () => {
    const t = make(Buffer.alloc(100));
    expect(await t.relay.read({ ...t.req, maxBytes: 10 })).toMatchObject({
      ok: false,
      error: { code: 'too_large' },
    });
    expect(t.frames).toEqual([]);
  });

  it('passes the runner refusal through (changed, infected)', async () => {
    const t = make(Buffer.from('x'), { meta: { code: 'changed' } });
    expect(await t.relay.read(t.req)).toMatchObject({ ok: false, error: { code: 'changed' } });
    const i = make(Buffer.from('x'), { meta: { code: 'malware_detected' } });
    expect(await i.relay.read(i.req)).toMatchObject({ ok: false, error: { code: 'malware_detected' } });
  });

  it('times out when no meta arrives, and aborts the runner', async () => {
    const t = make(Buffer.from('x'), { meta: 'silent', config: { openMs: 20 } });
    expect(await t.relay.read(t.req)).toMatchObject({ ok: false, error: { code: 'timeout' } });
    expect(t.frames.map((f) => f.type)).toEqual(['storage.read.open', 'storage.read.abort']);
  });

  it('destroys the body when the streamed bytes do not match the recorded hash', async () => {
    const file = Buffer.from('original-bytes');
    const t = make(file, { served: Buffer.from('tampered-bytes') });
    // The meta claims the recorded hash; the bytes differ.
    t.relay.onMeta = ((orig) =>
      function (this: StorageReadRelay, ws: string, id: string) {
        orig.call(this, ws, id, { size: file.length, sha256: sha(file), scan: 'clean' });
      })(t.relay.onMeta);
    const r = await t.relay.read(t.req);
    if (!r.ok) throw new Error('not ok');
    await expect(drain(r.body)).rejects.toThrow(/changed/);
  });

  it('a meta that does not match the record is refused as changed', async () => {
    const file = Buffer.from('original-bytes');
    const t = make(file, { served: Buffer.from('other') });
    expect(await t.relay.read(t.req)).toMatchObject({ ok: false, error: { code: 'changed' } });
  });

  it('a disconnect of the runner fails the open transfer; frames from another workstation are ignored', async () => {
    const t = make(Buffer.from('x'), { meta: 'silent' });
    const p = t.relay.read(t.req);
    await new Promise((res) => setTimeout(res, 5));
    const tid = t.frames[0]?.payload.transferId as string;
    t.relay.onMeta('ws-other', tid, { size: 1, sha256: sha(Buffer.from('x')), scan: 'clean' });
    t.relay.onDisconnect(WS);
    expect(await p).toMatchObject({ ok: false, error: { code: 'runner_offline' } });
  });

  it('the reader going away aborts the runner transfer', async () => {
    const file = Buffer.alloc(STORAGE_CHUNK_BYTES * 20, 2);
    const t = make(file);
    const r = await t.relay.read(t.req);
    if (!r.ok) throw new Error('not ok');
    r.body.destroy();
    await new Promise((res) => setTimeout(res, 5));
    expect(t.frames.some((f) => f.type === 'storage.read.abort' && f.payload.reason === 'client_gone')).toBe(
      true,
    );
    expect(t.relay.inFlight).toBe(0);
  });
});
