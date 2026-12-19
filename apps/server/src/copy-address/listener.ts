import http from 'node:http';
import type { Duplex } from 'node:stream';
import { COPY_ADDRESS_WORDS, labelOfHost } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { addressOfLabel, copyAddressView } from './addresses.ts';
import { DialError } from './dial-hub.ts';

const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'forwarded',
  'x-real-ip',
]);

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** The reserved cookie of a copy host (host-only; `__Host-` on https). */
export const copyCookieName = (secure: boolean) => (secure ? '__Host-gw_copy' : 'gw_copy');

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** A small static page: the copy host never runs a script of its own. */
function page(
  res: http.ServerResponse,
  status: number,
  body: { title: string; link?: { href: string; text: string }; refresh?: boolean },
): void {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${
    body.refresh ? '<meta http-equiv="refresh" content="10">' : ''
  }<title>${esc(body.title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f5f2;color:#222}main{max-width:28rem;padding:2rem;text-align:center}a{color:#1d4ed8}</style></head><body><main><h1 style="font-size:1.25rem">${esc(body.title)}</h1>${
    body.link ? `<p><a href="${esc(body.link.href)}">${esc(body.link.text)}</a></p>` : ''
  }</main></body></html>`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': PAGE_CSP,
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(status === 503 ? { 'retry-after': '10' } : {}),
  });
  res.end(html);
}

/** A socket-like stream: the HTTP client calls these on the sockets of its agent. */
function socketLike(s: Duplex): Duplex {
  const self = s as Duplex & Record<string, unknown>;
  for (const m of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref'])
    if (typeof self[m] !== 'function') self[m] = () => s;
  return s;
}

/** An HTTP agent whose connections are pipes the runner opened to the copy's own port. */
class DialAgent extends http.Agent {
  constructor(private readonly dialer: () => Promise<Duplex>) {
    super({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 });
  }

  override createConnection(
    _options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    this.dialer().then(
      (s) => callback?.(null, socketLike(s)),
      (e) => callback?.(e as Error, undefined as never),
    );
    return undefined;
  }
}

interface Pass {
  userId: string;
  orgId: string;
  label: string;
  addressId: string;
  envId: string;
  workstationId: string;
  port: number;
}

/**
 * The separate listener for copy hosts (`AOM_COPY_PORT`): plain `node:http`, so no app plugin, route, CORS rule or cookie
 * applies on a copy host. It checks the owner on every request, then streams the request through a pipe the runner opened
 * to the copy's own port. Nothing of a request or response is logged or stored.
 */
export function createCopyListener(ctx: Ctx): http.Server {
  const secure = ctx.config.copy.scheme === 'https';
  const cookie = copyCookieName(secure);
  const domain = ctx.config.copy.domain as string;
  const origin = ctx.config.publicOrigin;
  const agents = new Map<string, http.Agent>();

  const agentFor = (p: Pass): http.Agent => {
    const key = `${p.addressId}:${p.envId}`;
    const have = agents.get(key);
    if (have) return have;
    const made = new DialAgent(() =>
      ctx.services.copyDial.dial({
        workstationId: p.workstationId,
        envId: p.envId,
        port: p.port,
        addressId: p.addressId,
      }),
    );
    agents.set(key, made);
    if (agents.size > 200) {
      const first = agents.entries().next().value;
      if (first) {
        first[1].destroy();
        agents.delete(first[0]);
      }
    }
    return made;
  };

  const dropAgents = (envId: string) => {
    for (const [k, a] of [...agents])
      if (k.endsWith(`:${envId}`)) {
        a.destroy();
        agents.delete(k);
      }
  };
  ctx.services.copyAddresses.onChange(dropAgents);

  /** The viewer's pass: the cookie is valid and the copy runs; or the reason it does not. */
  async function pass(
    req: http.IncomingMessage,
    label: string,
  ): Promise<{ kind: 'ok'; pass: Pass } | { kind: 'no_cookie' } | { kind: 'not_running'; waiting: boolean }> {
    const who = await ctx.services.copyAccess.check(readCookie(req.headers.cookie, cookie), label);
    if (!who) return { kind: 'no_cookie' };
    const t = await ctx.services.copyAddresses.targetOf(label);
    if (!t || t.orgId !== who.orgId) {
      const a = await addressOfLabel(ctx.pool, label);
      const v = a ? await copyAddressView(ctx, a.id) : null;
      return { kind: 'not_running', waiting: v?.state === 'waiting' };
    }
    return {
      kind: 'ok',
      pass: {
        userId: who.userId,
        orgId: who.orgId,
        label,
        addressId: t.addressId,
        envId: t.envId,
        workstationId: t.workstationId,
        port: t.port,
      },
    };
  }

  const refusal = (res: http.ServerResponse, status = 403) =>
    page(res, status, {
      title: COPY_ADDRESS_WORDS.refused,
      link: { href: `${origin}/login`, text: COPY_ADDRESS_WORDS.signIn },
    });

  const notRunning = (res: http.ServerResponse, waiting: boolean) =>
    page(res, 503, {
      title: waiting ? COPY_ADDRESS_WORDS.starting : COPY_ADDRESS_WORDS.notRunning,
      link: { href: origin, text: COPY_ADDRESS_WORDS.openProject },
      refresh: waiting,
    });

  const toApp = (res: http.ServerResponse, host: string, url: string) => {
    res.writeHead(302, {
      location: `${origin}/copy-access?host=${encodeURIComponent(host)}&path=${encodeURIComponent(url)}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end();
  };

  const requestHeaders = (req: http.IncomingMessage, p: Pass, upgrade: boolean) => {
    const local = `localhost:${p.port}`;
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (v === undefined || (HOP.has(key) && !(upgrade && (key === 'upgrade' || key === 'connection'))))
        continue;
      if (key.startsWith('x-forwarded-') || key.startsWith('x-aom-')) continue;
      out[key] = v;
    }
    out.host = local;
    for (const k of ['origin', 'referer']) {
      const v = out[k];
      if (typeof v === 'string' && v.startsWith(`${ctx.config.copy.scheme}://${req.headers.host}`))
        out[k] = v.replace(`${ctx.config.copy.scheme}://${req.headers.host}`, `http://${local}`);
    }
    if (typeof out.cookie === 'string') {
      const rest = out.cookie
        .split(';')
        .filter((c) => c.trim().split('=')[0]?.trim() !== cookie)
        .join(';')
        .trim();
      if (rest) out.cookie = rest;
      else delete out.cookie;
    }
    return out;
  };

  const responseHeaders = (up: http.IncomingMessage, p: Pass, host: string) => {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (v === undefined || HOP.has(k)) continue;
      if (k === 'location' && typeof v === 'string') {
        out[k] = v.replace(
          new RegExp(`^http://(localhost|127\\.0\\.0\\.1):${p.port}(?=/|$)`),
          `${ctx.config.copy.scheme}://${host}`,
        );
      } else if (k === 'set-cookie') {
        out[k] = (v as string[])
          .filter((c) => c.split('=')[0]?.trim() !== cookie)
          .map((c) => c.replace(/;\s*domain=[^;]*/i, ''));
      } else out[k] = v;
    }
    out['x-robots-tag'] = 'noindex, nofollow';
    return out;
  };

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const host = (req.headers.host ?? '').toLowerCase();
    const label = labelOfHost(host, domain);
    if (!label) {
      res.writeHead(404, { 'content-length': '0' });
      res.end();
      return;
    }
    try {
      const url = req.url ?? '/';
      const path = url.split('?')[0] ?? '/';
      if (path.startsWith('/__guildwise/')) {
        if (path === '/__guildwise/enter' && (req.method === 'GET' || req.method === 'HEAD')) {
          const code = new URL(url, 'http://x').searchParams.get('code') ?? '';
          const got = code ? await ctx.services.copyAccess.enter(code, label) : null;
          if (!got) return refusal(res);
          res.writeHead(302, {
            location: got.path,
            'set-cookie': `${cookie}=${got.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${got.maxAgeSec}${secure ? '; Secure' : ''}`,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          });
          res.end();
          return;
        }
        if (path === '/__guildwise/refused') return refusal(res);
        if (path === '/__guildwise/not-running') return notRunning(res, false);
        res.writeHead(404, { 'content-length': '0' });
        res.end();
        return;
      }
      const r = await pass(req, label);
      if (r.kind === 'no_cookie') {
        if (req.method === 'GET' || req.method === 'HEAD') return toApp(res, host, url);
        return refusal(res, 401);
      }
      if (r.kind === 'not_running') return notRunning(res, r.waiting);
      const p = r.pass;
      const untrack = ctx.services.copyAccess.track(p.orgId, p.userId, () => {
        res.destroy();
        req.destroy();
      });
      res.once('close', untrack);
      let bytes = 0;
      const up = http.request(
        {
          agent: agentFor(p),
          method: req.method,
          path: req.url,
          headers: requestHeaders(req, p, false),
          timeout: 60_000,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, responseHeaders(upRes, p, host));
          upRes.on('data', (c: Buffer) => {
            bytes += c.length;
          });
          upRes.pipe(res);
          res.once('close', () => {
            ctx.log.info(
              {
                copy: p.addressId,
                method: req.method,
                status: upRes.statusCode,
                bytes,
                ms: Date.now() - started,
              },
              'copy request',
            );
          });
        },
      );
      up.on('timeout', () => {
        up.destroy(new Error('timeout'));
      });
      up.on('error', (err) => {
        if (res.headersSent) return void res.destroy();
        const busy = err instanceof DialError && err.reason === 'busy';
        if (busy) {
          res.writeHead(503, { 'retry-after': '5', 'content-length': '0' });
          return void res.end();
        }
        const timeout = err instanceof DialError ? err.reason === 'timeout' : err.message === 'timeout';
        page(res, timeout ? 504 : 502, { title: 'This test copy did not answer.' });
      });
      req.pipe(up);
    } catch (err) {
      ctx.log.error({ err: (err as Error)?.name }, 'copy request failed');
      if (!res.headersSent) page(res, 502, { title: 'This test copy did not answer.' });
      else res.destroy();
    }
  });

  server.on('upgrade', async (req, socket: Duplex, head) => {
    const host = (req.headers.host ?? '').toLowerCase();
    const label = labelOfHost(host, domain);
    const deny = (line: string) => {
      socket.end(`HTTP/1.1 ${line}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    if (!label) return deny('404 Not Found');
    try {
      const r = await pass(req, label);
      if (r.kind === 'no_cookie') return deny('401 Unauthorized');
      if (r.kind === 'not_running') return deny('503 Service Unavailable');
      const p = r.pass;
      const upstream = socketLike(
        await ctx.services.copyDial.dial({
          workstationId: p.workstationId,
          envId: p.envId,
          port: p.port,
          addressId: p.addressId,
        }),
      );
      const untrack = ctx.services.copyAccess.track(p.orgId, p.userId, () => {
        socket.destroy();
        upstream.destroy();
      });
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(requestHeaders(req, p, true)))
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
      const end = () => {
        untrack();
        socket.destroy();
        upstream.destroy();
      };
      socket.once('close', end);
      upstream.once('close', end);
      socket.on('error', end);
      upstream.on('error', end);
    } catch {
      deny('502 Bad Gateway');
    }
  });

  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 0;
  return server;
}
