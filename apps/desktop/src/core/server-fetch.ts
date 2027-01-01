import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { connect } from 'node:tls';
import { httpsOrigin, isExpired, type TlsFailure, tlsFailure } from './server-ca.ts';
import type { Fetch } from './update/check.ts';
import type { FetchStream } from './update/download.ts';

export interface ServerResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
  chunks(): AsyncIterable<Uint8Array>;
}

export interface ServerInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'error' | 'manual';
}

export type ServerFetch = (url: string, init?: ServerInit) => Promise<ServerResponse>;

/** Why a server with its own certificate authority was refused: nothing saved, the saved one ended, or it no longer fits. */
export class ServerCaError extends Error {
  constructor(
    readonly kind: 'untrusted' | 'ca-expired' | 'ca-changed',
    readonly origin: string,
  ) {
    super(kind);
  }
}

const SOCKET_TIMEOUT_MS = 30_000;

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of chunks) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

function wrap(
  status: number,
  headers: { get(name: string): string | null },
  body: () => AsyncIterable<Uint8Array>,
): ServerResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    chunks: body,
    text: async () => (await collect(body())).toString('utf8'),
    json: async () => JSON.parse((await collect(body())).toString('utf8')) as unknown,
    arrayBuffer: async () => {
      const b = await collect(body());
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}

/**
 * One request with `ca: [pem]` for this connection only: `agent: false` keeps it off the shared agent, and
 * the certificate checks stay at their defaults, so the chain and the host name are checked against this authority alone.
 * Redirects are never followed.
 */
export function httpsWithCa(url: string, init: ServerInit, pem: string): Promise<ServerResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        ca: [pem],
        agent: false,
        timeout: SOCKET_TIMEOUT_MS,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && init.redirect === 'error') {
          res.resume();
          return reject(new Error('redirect'));
        }
        const headers = {
          get: (name: string): string | null => {
            const v = res.headers[name.toLowerCase()];
            return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
          },
        };
        resolve(wrap(status, headers, () => res));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(init.body);
  });
}

export interface ServerFetchDeps {
  caFor(origin: string): { pem: string; validTo: string } | null;
  now(): Date;
  fetch: typeof fetch;
}

/**
 * The one fetch the main process uses for the server. An https server with a saved authority is reached with that
 * authority for this request only; every other server goes through the global fetch as before. Only certificate
 * trouble is turned into a `ServerCaError`; any other failure is rethrown unchanged.
 */
export function serverFetch(d: ServerFetchDeps): ServerFetch {
  return async (url, init = {}) => {
    const origin = httpsOrigin(url);
    const saved = origin ? d.caFor(origin) : null;
    if (origin && saved) {
      if (isExpired(saved, d.now())) throw new ServerCaError('ca-expired', origin);
      try {
        return await httpsWithCa(url, init, saved.pem);
      } catch (e) {
        if (tlsFailure(e) === 'untrusted') throw new ServerCaError('ca-changed', origin);
        throw e;
      }
    }
    try {
      const res = await d.fetch(url, {
        ...(init.method ? { method: init.method } : {}),
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        ...(init.redirect ? { redirect: init.redirect } : {}),
      });
      return wrap(res.status, res.headers, () =>
        res.body ? Readable.fromWeb(res.body as never) : Readable.from([]),
      );
    } catch (e) {
      if (origin && tlsFailure(e) === 'untrusted') throw new ServerCaError('untrusted', origin);
      throw e;
    }
  };
}

/** One TLS handshake to the origin, with the given authority or the computer's own trust. 10 s at most. */
export function probeServer(origin: string, pem?: string): Promise<'ok' | TlsFailure | 'unreachable'> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return resolve('unreachable');
    }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const socket = connect({
      host,
      port: u.port ? Number(u.port) : 443,
      ...(isIP(host) ? {} : { servername: host }),
      ...(pem ? { ca: [pem] } : {}),
    });
    let settled = false;
    const done = (r: 'ok' | TlsFailure | 'unreachable'): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(10_000, () => done('unreachable'));
    socket.once('secureConnect', () => done('ok'));
    socket.once('error', (e) => done(tlsFailure(e) ?? 'unreachable'));
  });
}

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/** The update manifest fetch: a redirect is an error, as the updater's `redirect: 'error'` makes it with fetch. */
export function updateFetch(f: ServerFetch): Fetch {
  return async (url) => {
    const r = await f(url, { redirect: 'error' });
    if (isRedirect(r.status)) throw new Error('redirect');
    return r;
  };
}

/** The update download: the body as chunks; a redirect is an error. */
export function updateStream(f: ServerFetch): FetchStream {
  return async (url) => {
    const r = await f(url, { redirect: 'error' });
    if (isRedirect(r.status)) throw new Error('redirect');
    return { status: r.status, chunks: r.chunks() };
  };
}
