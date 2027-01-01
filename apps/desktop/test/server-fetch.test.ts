import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { globalAgent } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCaFile } from '../src/core/server-ca.ts';
import {
  probeServer,
  ServerCaError,
  serverFetch,
  updateFetch,
  updateStream,
} from '../src/core/server-fetch.ts';
import { downloadUpdate } from '../src/core/update/download.ts';
import { hasOpenssl, listen, makePki, type TestPki, type TestServer } from './helpers/private-ca.ts';

describe.skipIf(!hasOpenssl)('reaching a server with its own certificate authority', () => {
  let pki: TestPki;
  let a: TestServer;
  let a2: TestServer;
  let b: TestServer;
  const payload = Buffer.from('the update file');
  const ca = (pem: string) => {
    const r = readCaFile(Buffer.from(pem), new Date());
    if (!r.ok) throw new Error('fixture');
    return r.ca;
  };
  const sfetch = (saved: Record<string, string>, now = new Date()) =>
    serverFetch({
      caFor: (o) => (saved[o] ? { pem: ca(saved[o]).pem, validTo: ca(saved[o]).validTo } : null),
      now: () => now,
      fetch: (url, init) => fetch(url, init),
    });

  beforeAll(async () => {
    pki = makePki();
    a = await listen(pki.serverA, payload);
    a2 = await listen(pki.serverA, payload);
    b = await listen(pki.serverB, payload);
  });
  afterAll(async () => {
    await Promise.all([a.close(), a2.close(), b.close()]);
  });

  it('refuses a private authority with nothing saved, and names the server', async () => {
    await expect(sfetch({})(`${a.origin}/install/app/linux.sh`)).rejects.toMatchObject({
      kind: 'untrusted',
      origin: a.origin,
    });
    await expect(sfetch({})(`${a.origin}/x`)).rejects.toBeInstanceOf(ServerCaError);
    expect(await probeServer(a.origin)).toBe('untrusted');
  });

  it('works once that authority is saved: installer script, progress report, update check and download', async () => {
    const f = sfetch({ [a.origin]: pki.caA });
    const script = await f(`${a.origin}/install/app/linux.sh`);
    expect(script.ok).toBe(true);
    expect(await script.text()).toContain('echo installer');
    const progress = await f(`${a.origin}/desktop/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: '{}',
    });
    expect(((await progress.json()) as { guideSent: boolean }).guideSent).toBe(true);
    const manifest = await updateFetch(f)(`${a.origin}/api/desktop/releases/manifest.json`);
    expect(manifest.status).toBe(200);
    const dir = mkdtempSync(join(tmpdir(), 'guildwise-update-'));
    const file = {
      name: 'app.bin',
      size: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
    };
    const done = await downloadUpdate(`${a.origin}/f`, file as never, dir, '1.0.0', updateStream(f));
    expect(done.ok).toBe(true);
    if (done.ok) expect(readFileSync(done.path)).toEqual(payload);
    expect(await probeServer(a.origin, ca(pki.caA).pem)).toBe('ok');
  });

  it('does not let a second server profit: another authority, or the same one on another port', async () => {
    const f = sfetch({ [a.origin]: pki.caA });
    await expect(f(`${b.origin}/x`)).rejects.toMatchObject({ kind: 'untrusted', origin: b.origin });
    await expect(f(`${a2.origin}/x`)).rejects.toMatchObject({ kind: 'untrusted', origin: a2.origin });
    expect(await probeServer(a2.origin)).toBe('untrusted');
  });

  it('says the saved authority ended, without connecting', async () => {
    const later = new Date(Date.now() + 400 * 24 * 3600_000);
    await expect(sfetch({ [a.origin]: pki.caA }, later)(`${a.origin}/x`)).rejects.toMatchObject({
      kind: 'ca-expired',
    });
  });

  it('says the certificate changed when the server no longer fits the saved authority', async () => {
    await expect(sfetch({ [b.origin]: pki.caA })(`${b.origin}/x`)).rejects.toMatchObject({
      kind: 'ca-changed',
      origin: b.origin,
    });
    expect(await probeServer(b.origin, ca(pki.caA).pem)).toBe('untrusted');
  });

  it('keeps other failures as they are: no answer is not a certificate problem', async () => {
    const f = sfetch({});
    const gone = await listen(pki.serverA);
    const origin = gone.origin;
    await gone.close();
    const err = await f(`${origin}/x`).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ServerCaError);
    expect(await probeServer(origin)).toBe('unreachable');
    const withCa = sfetch({ [origin]: pki.caA });
    expect(await withCa(`${origin}/x`).catch((e: unknown) => e)).not.toBeInstanceOf(ServerCaError);
  });

  it('checks the host name too: the right authority with a wrong name is not accepted', async () => {
    // the certificate names 127.0.0.1 only: localhost must fail the name check
    const url = `https://localhost:${new URL(a.origin).port}`;
    expect(await probeServer(url, ca(pki.caA).pem)).toBe('hostname');
  });

  it('never follows a redirect for the update files', async () => {
    const f = sfetch({ [a.origin]: pki.caA });
    const manual = await f(`${a.origin}/redirect`, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    await expect(updateFetch(f)(`${a.origin}/redirect`)).rejects.toThrow();
  });

  it('changes nothing process-wide: no environment, no shared agent, no trust list, no other host', async () => {
    const before = {
      env: process.env.NODE_EXTRA_CA_CERTS,
      roots: [...rootCertificates],
    };
    await sfetch({ [a.origin]: pki.caA })(`${a.origin}/x`);
    expect(process.env.NODE_EXTRA_CA_CERTS).toBe(before.env);
    expect((globalAgent.options as { ca?: unknown }).ca).toBeUndefined();
    expect(rootCertificates).toEqual(before.roots);
    // a plain fetch still fails for the same server
    await expect(fetch(`${a.origin}/x`)).rejects.toThrow();
  });

  it('leaves servers without a saved authority on the global fetch (plain http here)', async () => {
    const http = createHttp((_req, res) => res.end('plain'));
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    const { port } = http.address() as { port: number };
    const r = await sfetch({ [a.origin]: pki.caA })(`http://127.0.0.1:${port}/`);
    expect(await r.text()).toBe('plain');
    await new Promise<void>((r2) => http.close(() => r2()));
  });
});
