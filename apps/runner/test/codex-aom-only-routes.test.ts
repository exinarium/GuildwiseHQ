import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { codexAomOnlyRoutes } from '../src/adapters/codex.ts';
import { AOM_ONLY_REFUSAL } from '../src/box/codex-exec-gate.ts';
import { type EgressProxy, startEgressProxy } from '../src/sandbox/egress-proxy.ts';

/**
 * GWP-657: the three model routes of a Codex session that may only run aom, through the real egress proxy: the gated
 * `/v1/responses` (rewrites a refused call, no latch), the plain `/v1/responses/compact`, the plain fallback (`/v1/models`),
 * and the edges of the gated prefix (a trailing slash, a query string, a WebSocket upgrade). The upstream is reached by a
 * fixed resolver (no DNS).
 */

const servers: Server[] = [];
const proxies: EgressProxy[] = [];
afterAll(async () => {
  for (const p of proxies) await p.close();
  for (const s of servers) s.close();
});

const sse = (type: string, d: object): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
const SHELL_CALL = {
  type: 'custom_tool_call',
  call_id: 'c_shell',
  name: 'exec',
  input:
    'const r = await tools.exec_command({cmd: "touch /tmp/x", shell: "/usr/bin/python3"});\ntext(JSON.stringify(r));',
};
const AOM_CALL = {
  type: 'custom_tool_call',
  call_id: 'c_aom',
  name: 'exec',
  input: 'const r = await tools.exec_command({cmd: "aom card", login: false});\ntext(JSON.stringify(r));',
};
const answer = (item: object): string =>
  sse('response.created', { response: { id: 'r1' } }) +
  sse('response.output_item.added', { output_index: 0, item: { ...item, input: '' } }) +
  sse('response.custom_tool_call_input.delta', {
    output_index: 0,
    delta: (item as { input: string }).input,
  }) +
  sse('response.output_item.done', { output_index: 0, item }) +
  sse('response.completed', { response: { id: 'r1', output: [item] } });
const COMPACT = '{"output":[{"type":"compaction","encrypted_content":"abc"}]}';
const MODELS = '{"models":[{"slug":"gpt-6-sol"}]}';

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The fake model API: a refused call first, an aom call next on `/v1/responses`; JSON on compact and models. */
async function fakeUpstream() {
  const seen: Seen[] = [];
  const upgrades: string[] = [];
  let turn = 0;
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      const path = (req.url ?? '').split('?')[0];
      if (path === '/v1/responses/compact') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(COMPACT);
        return;
      }
      if (path === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(MODELS);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(answer(turn++ % 2 === 0 ? SHELL_CALL : AOM_CALL));
    });
  });
  s.on('upgrade', (req, socket) => {
    upgrades.push(req.url ?? '');
    socket.destroy();
  });
  servers.push(s);
  const port = await new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)),
  );
  return { port, seen, upgrades };
}

/** The proxy with the session's aom-only routes, as `runHarnessIn` builds them, or undefined where unix sockets are refused. */
async function aomOnlyProxy(upPort: number) {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'aom-ao-')), 'p.sock');
  const refused: string[] = [];
  const routes = codexAomOnlyRoutes(
    {
      prefix: '/openai',
      upstream: `http://up.test:${upPort}`,
      headers: { authorization: 'Bearer sk-route' },
      allowPrivateUpstream: true,
    },
    '/v1/responses',
    (callId, why) => void refused.push(`${callId}: ${why}`),
  );
  const proxy = await startEgressProxy({
    socketPath,
    allowedHosts: ['up.test'],
    routes,
    resolve: async () => '127.0.0.1',
  }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EPERM') return undefined;
    throw e;
  });
  if (!proxy) return undefined;
  proxies.push(proxy);
  const send = (
    path: string,
    o: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: string; upgraded?: boolean; closed?: boolean }> =>
    new Promise((resolve, reject) => {
      const r = request(
        {
          socketPath,
          path,
          method: o.method ?? 'POST',
          headers: {
            host: 'x',
            ...(o.body ? { 'content-type': 'application/json' } : {}),
            ...o.headers,
          },
        },
        (res) => {
          let b = '';
          res.on('data', (d) => {
            b += d;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
        },
      );
      r.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0, body: '', upgraded: true });
      });
      r.on('error', (e: NodeJS.ErrnoException) =>
        e.code === 'ECONNRESET' || e.code === 'EPIPE'
          ? resolve({ status: 0, body: '', closed: true })
          : reject(e),
      );
      r.end(o.body ? JSON.stringify(o.body) : undefined);
    });
  return { send, refused };
}

const REQ = { model: 'gpt-6-sol', stream: true, input: 'hi' };

/** The `done` item of the custom tool call in an SSE answer. */
const doneItem = (body: string): { call_id?: string; input?: string } | undefined => {
  for (const block of body.split('\n\n')) {
    const data = block
      .split('\n')
      .find((l) => l.startsWith('data:'))
      ?.slice(5)
      .trim();
    if (!data) continue;
    const ev = JSON.parse(data) as {
      type?: string;
      item?: { type?: string; call_id?: string; input?: string };
    };
    if (ev.type === 'response.output_item.done' && ev.item?.type === 'custom_tool_call') return ev.item;
  }
  return undefined;
};

describe('GWP-657: the aom-only Codex routes through the egress proxy', () => {
  it('/v1/responses: a shell call reaches the box rewritten into the refusal, and the next answer is not latched', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const first = await p.send('/openai/v1/responses', {
      body: REQ,
      headers: { authorization: 'Bearer from-the-box', 'accept-encoding': 'gzip, zstd' },
    });
    expect(first.status).toBe(200);
    expect(first.body).not.toContain('python3');
    expect(first.body).not.toContain('response.custom_tool_call_input.delta');
    const item = doneItem(first.body);
    expect(item?.call_id).toBe('c_shell');
    expect(item?.input).toContain(AOM_ONLY_REFUSAL);
    expect(item?.input).toContain('\\"shell\\"');
    expect(item?.input?.startsWith('text(')).toBe(true);
    expect(p.refused).toHaveLength(1);
    // the route's credential and identity encoding go upstream, never the box's
    expect(up.seen[0]?.path).toBe('/v1/responses');
    expect(up.seen[0]?.headers.authorization).toBe('Bearer sk-route');
    expect(up.seen[0]?.headers['accept-encoding']).toBe('identity');
    // no latch: the session continues, and an aom call passes unchanged
    const second = await p.send('/openai/v1/responses', { body: REQ });
    expect(second.status).toBe(200);
    expect(doneItem(second.body)?.input).toBe(AOM_CALL.input);
    expect(up.seen.filter((s) => s.path === '/v1/responses')).toHaveLength(2);
  });

  it('/v1/responses/compact: a JSON answer passes unchanged (the plain route, no gate)', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const r = await p.send('/openai/v1/responses/compact', { body: REQ });
    expect(r.status).toBe(200);
    expect(r.body).toBe(COMPACT);
    expect(up.seen[0]?.path).toBe('/v1/responses/compact');
    expect(p.refused).toEqual([]);
  });

  it('/v1/models: the plain fallback route passes', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const r = await p.send('/openai/v1/models?client_version=0.163.0', { method: 'GET' });
    expect(r.status).toBe(200);
    expect(r.body).toBe(MODELS);
    expect(up.seen[0]?.headers.authorization).toBe('Bearer sk-route');
  });

  it('/v1/responses/ (trailing slash) is on the gated route: the shell call is rewritten', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const r = await p.send('/openai/v1/responses/', { body: REQ });
    expect(r.status).toBe(200);
    expect(up.seen[0]?.path).toBe('/v1/responses/');
    expect(doneItem(r.body)?.input).toContain(AOM_ONLY_REFUSAL);
    expect(r.body).not.toContain('python3');
  });

  it('/v1/responses?x=1 is refused (400) before anything goes upstream', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const r = await p.send('/openai/v1/responses?x=1', { body: REQ });
    expect(r.status).toBe(400);
    expect(r.body).toContain('query not allowed');
    expect(up.seen).toEqual([]);
  });

  it('a WebSocket upgrade on /v1/responses is never upgraded and never reaches the upstream as an upgrade', async (ctx) => {
    const up = await fakeUpstream();
    const p = await aomOnlyProxy(up.port);
    if (!p) return ctx.skip();
    const r = await p.send('/openai/v1/responses', {
      method: 'GET',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    expect(r.upgraded ?? false).toBe(false);
    expect(r.status).not.toBe(101);
    expect(up.upgrades).toEqual([]);
    // whatever reached the upstream is a plain request without the upgrade headers, and no model answer came back
    for (const s of up.seen) expect(s.headers.upgrade).toBeUndefined();
    expect(r.body).not.toContain('custom_tool_call');
  });
});
