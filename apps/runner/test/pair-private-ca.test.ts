import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { makeEnvelope } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RunnerClient } from '../src/connection/client.ts';
import { Outbox } from '../src/connection/outbox.ts';
import { requestRotatedToken, rotateTokenByHand } from '../src/connection/rotate.ts';
import type { InstanceCa } from '../src/health/instance-ca.ts';
import { pairWithServer, ServerUnreachableError } from '../src/pair-request.ts';
import { loadIndex } from '../src/pairings.ts';
import { preparePairing } from '../src/up.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';
import { hasOpenssl, pki } from './private-ca.ts';

cleanupTmp();

const WS_ID = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const TOKEN = `aomr_${'x'.repeat(43)}`;
const CODE = 'ABCD-EFGH';
/** A safe instance CA file as loadInstanceCa reports it (its own checks are covered by doctor-instance-ca). */
const okCa = (path: string): InstanceCa => ({ kind: 'ok', path, pem: readFileSync(path, 'utf8') });
const MISSING: InstanceCa = { kind: 'missing', path: '/etc/guildwise-runner-uat/ca.pem' };

let open: Server | undefined;
afterEach(() => {
  open?.closeAllConnections();
  open?.close();
  open = undefined;
});

/**
 * An https server with a certificate signed by a private CA: it answers the pair and enroll requests, gives a new token
 * on the rotate socket, and counts the sockets that opened.
 */
async function privateServer(p: {
  key: string;
  cert: string;
}): Promise<{ origin: string; sockets: () => number }> {
  let sockets = 0;
  const wss = new WebSocketServer({ noServer: true });
  const s = createServer({ key: readFileSync(p.key), cert: readFileSync(p.cert) }, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ workstationId: WS_ID, runnerToken: TOKEN }));
    });
  });
  s.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets++;
      ws.on('message', (d) => {
        if (JSON.parse(d.toString()).type === 'token.rotate')
          ws.send(JSON.stringify(makeEnvelope('token.rotated', { token: TOKEN })));
      });
    });
  });
  open = s;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { origin: `https://127.0.0.1:${(s.address() as AddressInfo).port}`, sockets: () => sockets };
}

const DISPATCHER = Symbol.for('undici.globalDispatcher.1');
/** What a command may never change: the CA and TLS variables of the process and the global fetch dispatcher. */
const processTrust = () => ({
  extra: process.env.NODE_EXTRA_CA_CERTS,
  reject: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
  dispatcher: (globalThis as Record<symbol, unknown>)[DISPATCHER],
});

const body = (server: string) => ({
  code: CODE,
  name: 'vm',
  platform: 'linux',
  hostname: 'vm',
  runnerVersion: 't',
  server,
});

describe('pair against a server with its own certificate authority', () => {
  it.skipIf(!hasOpenssl)('pairs with the instance CA file, and is refused without it', async () => {
    const p = pki();
    const { origin } = await privateServer(p);
    const before = processTrust();
    const instanceCa = () => okCa(p.ca);

    const root = tmp();
    const out = await pairWithServer({
      root,
      server: origin,
      code: CODE,
      name: 'vm',
      body: body(origin),
      instanceCa,
    });
    expect(out.paired.workstationId).toBe(WS_ID);
    expect(loadIndex(root).pairings).toHaveLength(1);
    expect(processTrust()).toEqual(before);

    const bare = tmp();
    const err = await pairWithServer({
      root: bare,
      server: origin,
      code: CODE,
      name: 'vm',
      body: body(origin),
      instanceCa: () => MISSING,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    const e = err as ServerUnreachableError;
    expect(e.reason).toBe('certificate');
    expect(e.message).toBe(
      `Could not reach ${origin}: its certificate is not trusted (no usable certificate authority file at ${MISSING.path}). Nothing was changed on this computer, and the pairing code can still be used.`,
    );
    expect(e.message).not.toContain(CODE);
    expect(loadIndex(bare).pairings).toHaveLength(0);
    expect(processTrust()).toEqual(before);
  });
});

describe('up against a server with its own certificate authority', () => {
  it.skipIf(!hasOpenssl)('pairs with the instance CA file, and is refused without it', async () => {
    const p = pki();
    const { origin } = await privateServer(p);
    const before = processTrust();
    const env = { GUILDWISE_SERVER: origin, GUILDWISE_PAIR_CODE: CODE, GUILDWISE_NAME: 'vm' };
    const ok = await preparePairing({
      dataDir: tmp(),
      env,
      instanceCa: () => okCa(p.ca),
      releaseProof: () => null,
    });
    expect(ok).toMatchObject({ paired: 'code', workstationId: WS_ID });
    expect(processTrust()).toEqual(before);

    const bare = tmp();
    const err = await preparePairing({
      dataDir: bare,
      env,
      instanceCa: () => MISSING,
      releaseProof: () => null,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    expect((err as Error).message).toContain(`Could not reach ${origin}: its certificate is not trusted`);
    expect((err as Error).message).not.toContain(CODE);
    expect(loadIndex(bare).pairings).toHaveLength(0);
    expect(processTrust()).toEqual(before);
  });

  it.skipIf(!hasOpenssl)('the runner it starts connects with the CA, and not without it', async () => {
    const p = pki();
    const srv = await privateServer(p);
    const before = processTrust();
    const client = (ca?: string) =>
      new RunnerClient({
        url: `${srv.origin.replace('https:', 'wss:')}/api/runner/ws`,
        token: TOKEN,
        outbox: new Outbox(join(tmp(), 'outbox')),
        backoff: { baseMs: 20, capMs: 100, resetAfterMs: 60_000 },
        buildHello: async () => ({}),
        buildHeartbeat: () => ({ activeShifts: [], load: { runningShifts: 0 } }),
        ...(ca ? { ca } : {}),
      });
    const bad = client();
    const errors: string[] = [];
    bad.on('retry', (s) => errors.push(s.lastError ?? ''));
    bad.start();
    await waitUntil(() => errors.length > 0);
    await bad.stop();
    expect(errors[0]).toMatch(/certificate|issuer/i);
    expect(srv.sockets()).toBe(0);

    const good = client(readFileSync(p.ca, 'utf8'));
    good.start();
    await waitUntil(() => srv.sockets() > 0);
    await good.stop();
    expect(processTrust()).toEqual(before);
  });
});

describe('rotate-token against a server with its own certificate authority', () => {
  it.skipIf(!hasOpenssl)('gets a token with the CA, and is refused without it', async () => {
    const p = pki();
    const { origin } = await privateServer(p);
    const url = `${origin.replace('https:', 'wss:')}/api/runner/ws`;
    const before = processTrust();
    expect(
      await requestRotatedToken({ url, token: 'aomr_old', timeoutMs: 5000, ca: readFileSync(p.ca, 'utf8') }),
    ).toBe(TOKEN);
    expect(
      await rotateTokenByHand({
        serverUrl: origin,
        url,
        token: 'aomr_old',
        timeoutMs: 5000,
        instanceCa: () => okCa(p.ca),
      }),
    ).toBe(TOKEN);
    expect(processTrust()).toEqual(before);

    const err = await rotateTokenByHand({
      serverUrl: origin,
      url,
      token: 'aomr_old',
      timeoutMs: 5000,
      instanceCa: () => MISSING,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    expect((err as Error).message).toBe(
      `Could not reach ${origin}: its certificate is not trusted (no usable certificate authority file at ${MISSING.path}). Nothing was changed on this computer.`,
    );
    expect((err as Error).message).not.toContain('aomr_');
    expect(processTrust()).toEqual(before);
  });
});

describe('pair when the server cannot be reached', () => {
  it('names the server and says the connection was refused, nothing changed, the code still usable', async () => {
    // a port nothing listens on
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    const server = `http://127.0.0.1:${port}`;
    const root = tmp();
    const err = await pairWithServer({
      root,
      server,
      code: CODE,
      name: 'vm',
      body: body(server),
      instanceCa: () => MISSING,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    const m = (err as Error).message;
    expect(m).toBe(
      `Could not reach ${server}: the connection was refused. Nothing was changed on this computer, and the pairing code can still be used.`,
    );
    expect(m).not.toBe('fetch failed');
    expect(m).not.toContain(CODE);
    expect(loadIndex(root).pairings).toHaveLength(0);
  });

  it('says the download link can still be used when paired by a link', async () => {
    const fail = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
    }) as unknown as typeof fetch;
    const root = tmp();
    const err = await pairWithServer({
      root,
      server: 'https://gw.example.com/',
      name: 'vm',
      body: { linkToken: 'gwpl_secret', name: 'vm' },
      fetch: fail,
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'Could not reach https://gw.example.com: the name was not found. Nothing was changed on this computer, and the download link can still be used.',
    );
    expect((err as Error).message).not.toContain('gwpl_');
    expect(loadIndex(root).pairings).toHaveLength(0);
  });

  it('keeps the plain HTTP refusal of a server that answered', async () => {
    const answer = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const err = await pairWithServer({
      root: tmp(),
      server: 'https://gw.example.com',
      code: CODE,
      name: 'vm',
      body: { code: CODE },
      fetch: answer,
    }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ServerUnreachableError);
    expect((err as Error).message).toBe('pairing failed (HTTP 500): nope');
  });
});
