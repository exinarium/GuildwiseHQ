import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORAGE_CHUNK_BYTES } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { GDriveConnector } from '../src/storage/gdrive.ts';
import { LocalConnector } from '../src/storage/local.ts';
import { OneDriveConnector } from '../src/storage/onedrive.ts';
import { StorageReader } from '../src/storage/read.ts';
import { S3Connector } from '../src/storage/s3.ts';
import type { ClamdClient } from '../src/storage/scan.ts';
import type { ReadHandle, StorageConnector } from '../src/storage/types.ts';
import { VaultConnector } from '../src/storage/vault.ts';

const sig = new AbortController().signal;
const token = async () => 'tok';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const OUTSIDE = ['../x.pdf', '/etc/passwd', 'C:\\x\\y.pdf', 'a/../../x.pdf', 'a\\b.pdf'];
const tmp = () => mkdtempSync(join(tmpdir(), 'gw-read-'));
const text = async (h: ReadHandle | 'not_found') =>
  h === 'not_found' ? 'not_found' : Buffer.from(await new Response(h.stream).arrayBuffer()).toString();
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('Local openRead', () => {
  it('reads a stored file, and not_found when it is gone', async () => {
    const root = tmp();
    mkdirSync(join(root, 'Forms'));
    writeFileSync(join(root, 'Forms', 'a.pdf'), 'hello');
    const c = new LocalConnector(root);
    const h = await c.openRead({ path: 'Forms/a.pdf' });
    expect(h !== 'not_found' && h.size).toBe(5);
    expect(await text(h)).toBe('hello');
    await expect(c.openRead({ path: 'Forms/b.pdf' })).resolves.toBe('not_found');
  });
  it.each(OUTSIDE)('refuses %j', async (p) => {
    await expect(new LocalConnector(tmp()).openRead({ path: p })).rejects.toMatchObject({ code: 'invalid' });
  });
  it('never reads a folder', async () => {
    const root = tmp();
    mkdirSync(join(root, 'Forms'));
    await expect(new LocalConnector(root).openRead({ path: 'Forms' })).rejects.toMatchObject({
      code: 'invalid',
    });
  });
  it('refuses a file reached through a link', async () => {
    const root = tmp();
    const other = tmp();
    writeFileSync(join(other, 'a.pdf'), 'secret');
    symlinkSync(other, join(root, 'Forms'));
    await expect(new LocalConnector(root).openRead({ path: 'Forms/a.pdf' })).rejects.toMatchObject({
      code: expect.stringMatching(/permission|invalid/),
    });
    symlinkSync(join(other, 'a.pdf'), join(root, 'b.pdf'));
    await expect(new LocalConnector(root).openRead({ path: 'b.pdf' })).rejects.toMatchObject({
      code: expect.stringMatching(/permission|invalid/),
    });
  });
});

describe('Vault openRead', () => {
  const access = (dir: string) => ({
    exclusive: async <T>(_id: string, fn: (d: string) => Promise<T>) => fn(dir),
    isLocal: () => true,
  });
  it('reads below the vault folder only', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'Intake', 'Smith'), { recursive: true });
    writeFileSync(join(dir, 'Intake', 'Smith', 'doc.txt'), 'vault');
    writeFileSync(join(dir, 'Other.txt'), 'no');
    const c = new VaultConnector(access(dir), 'v1', 'Intake');
    expect(await text(await c.openRead({ path: 'Intake/Smith/doc.txt' }))).toBe('vault');
    await expect(c.openRead({ path: 'Intake/none.txt' })).resolves.toBe('not_found');
    await expect(c.openRead({ path: 'Other.txt' })).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('S3 openRead', () => {
  const mk = (fetchFn: (url: string, init?: RequestInit) => Promise<Response>) =>
    new S3Connector(
      { endpoint: 'https://s3.example.com', region: 'r', bucket: 'b', prefix: 'intake', pathStyle: true },
      { accessKeyId: 'A', secretAccessKey: 'S' },
      fetchFn,
    );
  it('GETs the signed key and returns the bytes and size', async () => {
    const calls: string[] = [];
    const c = mk(async (url, init) => {
      calls.push(`${init?.method} ${url} ${new Headers(init?.headers).has('authorization')}`);
      return new Response('s3bytes', { status: 200, headers: { 'content-length': '7' } });
    });
    const h = await c.openRead({ path: 'intake/Forms/a.pdf' }, sig);
    expect(h !== 'not_found' && h.size).toBe(7);
    expect(await text(h)).toBe('s3bytes');
    expect(calls).toEqual(['GET https://s3.example.com/b/intake/Forms/a.pdf true']);
  });
  it('404 is not_found, 403 is permission, outside paths are refused before a call', async () => {
    await expect(
      mk(async () => new Response('', { status: 404 })).openRead({ path: 'intake/a' }, sig),
    ).resolves.toBe('not_found');
    await expect(
      mk(async () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })).openRead(
        { path: 'intake/a' },
        sig,
      ),
    ).rejects.toMatchObject({ code: 'permission' });
    const f = vi.fn(async () => new Response('x'));
    await expect(mk(f).openRead({ path: 'other/a.pdf' }, sig)).rejects.toMatchObject({ code: 'invalid' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('OneDrive openRead', () => {
  const cfg = { driveId: 'd1', baseFolder: 'Forms', baseItemId: 'base1' };
  it('reads by path under the base folder', async () => {
    const calls: string[] = [];
    const c = new OneDriveConnector(cfg, token, async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      return new Response('od', { status: 200 });
    });
    expect(await text(await c.openRead({ path: 'Acme/a b.pdf' }, sig))).toBe('od');
    expect(calls).toEqual([
      'GET https://graph.microsoft.com/v1.0/drives/d1/items/base1:/Acme/a%20b.pdf:/content',
    ]);
  });
  it('404 is not_found, 401 is auth_expired, outside paths are refused', async () => {
    await expect(
      new OneDriveConnector(cfg, token, async () => json(404, {})).openRead({ path: 'a' }, sig),
    ).resolves.toBe('not_found');
    await expect(
      new OneDriveConnector(cfg, token, async () => json(401, {})).openRead({ path: 'a' }, sig),
    ).rejects.toMatchObject({ code: 'auth_expired' });
    const f = vi.fn(async () => new Response('x'));
    await expect(new OneDriveConnector(cfg, token, f).openRead({ path: '../a' }, sig)).rejects.toMatchObject({
      code: 'invalid',
    });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('Google Drive openRead', () => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const files: Record<string, { name: string; parents: string[]; mimeType?: string }> = {
    acme: { name: 'Acme', parents: ['base'], mimeType: FOLDER },
    f1: { name: 'a.pdf', parents: ['acme'] },
    stray: { name: 'a.pdf', parents: ['elsewhere'] },
  };
  const fetchFn = async (url: string) => {
    const id = decodeURIComponent(/files\/([^?]+)/.exec(url)?.[1] ?? '');
    const f = files[id];
    if (!f) return json(404, {});
    if (url.includes('alt=media')) return new Response('gd', { status: 200 });
    return json(200, { id, ...f });
  };
  const c = new GDriveConnector({ baseFolder: 'Forms', baseFolderId: 'base' }, token, fetchFn);
  it('reads a file whose parent chain reaches the base folder', async () => {
    expect(await text(await c.openRead({ path: 'Acme/a.pdf', providerId: 'f1' }, sig))).toBe('gd');
  });
  it('refuses a file outside the base, not_found for a missing one', async () => {
    await expect(c.openRead({ path: 'Acme/a.pdf', providerId: 'stray' }, sig)).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(c.openRead({ path: 'a.pdf', providerId: 'nope' }, sig)).resolves.toBe('not_found');
  });
});

// ------------------------------------------------------------------------------------------------ the reader

function connectorWith(bytes: Buffer | 'not_found' | Error): StorageConnector {
  return {
    openRead: async () => {
      if (bytes instanceof Error) throw bytes;
      if (bytes === 'not_found') return 'not_found';
      return { size: bytes.length, stream: new Response(bytes).body as ReadableStream<Uint8Array> };
    },
  } as unknown as StorageConnector;
}

function setup(opts: { bytes: Buffer | 'not_found' | Error; scanner?: ClamdClient; quarantineDir?: string }) {
  const spoolDir = join(tmp(), 'spool');
  const sent: Array<{ type: string; p: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const quarantine = vi.fn(async () => ({ base: 'q' }));
  const r = new StorageReader({
    spoolDir,
    connectorOf: () => connectorWith(opts.bytes),
    send: (type, p) => sent.push({ type, p }),
    ...(opts.scanner
      ? {
          scan: () => ({
            scanner: opts.scanner as ClamdClient,
            timeoutMs: 1000,
            quarantineDir: opts.quarantineDir ?? tmp(),
          }),
        }
      : {}),
    quarantine,
    log: (l) => logs.push(l),
  });
  return { r, sent, logs, spoolDir, quarantine };
}

const TID = '11111111-1111-4111-8111-111111111111';
const CID = '22222222-2222-4222-8222-222222222222';
const openMsg = (body: Buffer, over: Record<string, unknown> = {}) =>
  ({
    type: 'storage.read.open',
    transferId: TID,
    connectionId: CID,
    path: 'Forms/Secret Name.pdf',
    size: body.length,
    sha256: sha(body),
    maxBytes: 10 * 1024 * 1024,
    purpose: 'view',
    deadlineMs: 30_000,
    ...over,
  }) as never;

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe('StorageReader', () => {
  it('sends the verified meta, then chunks only within credit, then end with the sha', async () => {
    const body = Buffer.alloc(STORAGE_CHUNK_BYTES * 3 + 10, 7);
    const s = setup({ bytes: body });
    s.r.onMessage(openMsg(body));
    await until(() => s.sent.some((m) => m.type === 'storage.read.meta'));
    expect(s.sent[0]).toMatchObject({
      type: 'storage.read.meta',
      p: { size: body.length, sha256: sha(body), scan: 'not_scanned' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.sent.filter((m) => m.type === 'storage.read.chunk')).toHaveLength(0);
    s.r.onMessage({ type: 'storage.read.credit', transferId: TID, upTo: 2 } as never);
    await until(() => s.sent.filter((m) => m.type === 'storage.read.chunk').length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.sent.filter((m) => m.type === 'storage.read.chunk')).toHaveLength(2);
    s.r.onMessage({ type: 'storage.read.credit', transferId: TID, upTo: 10 } as never);
    await s.r.settled.get(TID);
    const chunks = s.sent.filter((m) => m.type === 'storage.read.chunk');
    expect(chunks.map((c) => c.p.seq)).toEqual([0, 1, 2, 3]);
    const got = Buffer.concat(chunks.map((c) => Buffer.from(c.p.data as string, 'base64')));
    expect(got.equals(body)).toBe(true);
    expect(s.sent.at(-1)).toMatchObject({
      type: 'storage.read.end',
      p: { chunks: 4, size: body.length, sha256: sha(body) },
    });
    expect(readdirSync(s.spoolDir)).toEqual([]);
  });

  it('refuses a changed file before sending any byte', async () => {
    const body = Buffer.from('original');
    const s = setup({ bytes: Buffer.from('tampered') });
    s.r.onMessage(openMsg(body));
    await s.r.settled.get(TID);
    expect(s.sent.map((m) => m.type)).toEqual(['storage.read.result']);
    expect(s.sent[0]?.p.error).toMatchObject({ code: 'changed' });
    expect(readdirSync(s.spoolDir)).toEqual([]);
  });

  it('aborts with too_large when more bytes arrive than recorded, and deletes the spool', async () => {
    const s = setup({ bytes: Buffer.alloc(100, 1) });
    s.r.onMessage(openMsg(Buffer.alloc(10, 1)));
    await s.r.settled.get(TID);
    expect(s.sent[0]?.p.error).toMatchObject({ code: 'too_large' });
    expect(readdirSync(s.spoolDir)).toEqual([]);
  });

  it('refuses a recorded size above the limit without opening the file', async () => {
    const s = setup({ bytes: Buffer.alloc(100, 1) });
    s.r.onMessage(openMsg(Buffer.alloc(100, 1), { maxBytes: 50 }));
    await s.r.settled.get(TID);
    expect(s.sent[0]?.p.error).toMatchObject({ code: 'too_large' });
  });

  it('reports a missing file and a read error cleanly', async () => {
    const a = setup({ bytes: 'not_found' });
    a.r.onMessage(openMsg(Buffer.from('x')));
    await a.r.settled.get(TID);
    expect(a.sent[0]?.p.error).toMatchObject({ code: 'not_found' });
    const b = setup({ bytes: Object.assign(new Error('EACCES'), { code: 'EACCES' }) });
    b.r.onMessage(openMsg(Buffer.from('x')));
    await b.r.settled.get(TID);
    expect(b.sent[0]?.type).toBe('storage.read.result');
  });

  it('deletes the spool when the server aborts mid-stream', async () => {
    const body = Buffer.alloc(STORAGE_CHUNK_BYTES * 2, 3);
    const s = setup({ bytes: body });
    s.r.onMessage(openMsg(body));
    await until(() => s.sent.length > 0);
    s.r.onMessage({ type: 'storage.read.abort', transferId: TID, reason: 'client_gone' } as never);
    await s.r.settled.get(TID);
    expect(s.sent.some((m) => m.type === 'storage.read.end')).toBe(false);
    expect(readdirSync(s.spoolDir)).toEqual([]);
  });

  it('scanner on: clean is reported as clean', async () => {
    const body = Buffer.from('%PDF-1.7');
    const scanner: ClamdClient = { scanFile: async () => ({ kind: 'clean' }), ping: async () => true };
    const s = setup({ bytes: body, scanner });
    s.r.onMessage(openMsg(body));
    s.r.onMessage({ type: 'storage.read.credit', transferId: TID, upTo: 8 } as never);
    await s.r.settled.get(TID);
    expect(s.sent[0]).toMatchObject({ type: 'storage.read.meta', p: { scan: 'clean' } });
  });

  it('scanner on: infected quarantines the copy and sends no chunk; failed is scan_unavailable', async () => {
    const body = Buffer.from('EICAR');
    const inf: ClamdClient = {
      scanFile: async () => ({ kind: 'infected', signature: 'Eicar' }),
      ping: async () => true,
    };
    const s = setup({ bytes: body, scanner: inf });
    s.r.onMessage(openMsg(body));
    await s.r.settled.get(TID);
    expect(s.sent.map((m) => m.type)).toEqual(['storage.read.result']);
    expect(s.sent[0]?.p.error).toMatchObject({ code: 'malware_detected' });
    expect(s.quarantine).toHaveBeenCalledWith(
      expect.stringContaining(TID),
      expect.any(String),
      expect.objectContaining({ kind: 'read', originalName: '' }),
      expect.any(Date),
    );
    const failed: ClamdClient = {
      scanFile: async () => ({ kind: 'failed', reason: 'down' }),
      ping: async () => false,
    };
    const f = setup({ bytes: body, scanner: failed });
    f.r.onMessage(openMsg(body));
    await f.r.settled.get(TID);
    expect(f.sent[0]?.p.error).toMatchObject({ code: 'scan_unavailable' });
  });

  it('never logs the stored path or file name', async () => {
    const body = Buffer.from('x');
    const s = setup({ bytes: body });
    s.r.onMessage(openMsg(body));
    s.r.onMessage({ type: 'storage.read.credit', transferId: TID, upTo: 8 } as never);
    await s.r.settled.get(TID);
    expect(s.logs.length).toBeGreaterThan(0);
    expect(s.logs.join('\n')).not.toMatch(/Secret Name|Forms/);
    expect(existsSync(s.spoolDir)).toBe(true);
  });
});
