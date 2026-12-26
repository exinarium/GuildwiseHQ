import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CodexLatch, codexResponseGate } from '../src/box/codex-exec-gate.ts';
import { codexDeclaredFunctions, providerRequestFilter } from '../src/box/model-filter.ts';
import type { JsonValue } from '../src/box/strict-json.ts';
import {
  type EgressRoute,
  gatedResponse,
  type ResponseGate,
  startEgressProxy,
} from '../src/sandbox/egress-proxy.ts';

/** GWP-622: the response gate of a filtered route: held tool calls, the refusal answer, and routes without a gate. */

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});
const listen = (s: Server): Promise<number> => {
  servers.push(s);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
};
const sse = (type: string, d: object): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
const EXEC_OK = {
  type: 'custom_tool_call',
  call_id: 'c1',
  name: 'exec',
  input: 'await tools.exec_command({cmd: "ls"});',
};
const BAD = { ...EXEC_OK, call_id: 'c2', input: 'await tools.exec_command({cmd: "ls", shell: "/bin/sh"});' };
const call = (item: object): string =>
  sse('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call' } }) +
  sse('response.output_item.done', { output_index: 0, item });

/** An upstream that sends `parts` (one chunk each) with the given content type, and counts its requests. */
function upstream(parts: string[], contentType = 'text/event-stream', status = 200) {
  const state = { requests: 0 };
  const s = createServer((req, res) => {
    state.requests++;
    req.resume();
    res.writeHead(status, { 'content-type': contentType });
    let i = 0;
    const next = (): void => {
      if (i >= parts.length) return void res.end();
      res.write(parts[i++]);
      setTimeout(next, 5);
    };
    next();
  });
  return listen(s).then((port) => ({ port, state }));
}

/** A tiny proxy over TCP that runs `gatedResponse` exactly as `startEgressProxy` does. */
function gateProxy(upPort: number, gate: () => ResponseGate, all = false) {
  const s = createServer((req: IncomingMessage, res: ServerResponse) => {
    const fail = (code: number, text: string): void => {
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain' });
      res.end(text);
    };
    const up = request({ host: '127.0.0.1', port: upPort, method: 'POST', path: '/' }, (upRes) => {
      if (upRes.statusCode !== 200 && !all) {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
        return;
      }
      gatedResponse(gate, upRes, res, up, undefined, fail);
    });
    up.on('error', () => fail(502, 'upstream error'));
    res.on('close', () => up.destroy());
    up.end('{}');
  });
  return listen(s);
}
const post = (port: number): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method: 'POST', path: '/' }, (res) => {
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    r.on('error', reject);
    r.end('{}');
  });

const newGate = () => {
  const gated: string[] = [];
  const refused: string[] = [];
  const latch = new CodexLatch();
  const g = codexResponseGate({
    ledger: {
      gated: (id) => void gated.push(id),
      refused: (id) => void refused.push(id),
    },
    latch,
  });
  return { g, gated, refused, latch };
};

describe('gatedResponse', () => {
  it('a text-only answer streams through byte for byte', async () => {
    const text =
      sse('response.created', { response: { id: 'r' } }) +
      sse('response.output_text.delta', { delta: 'hello' }) +
      sse('response.completed', { response: { output: [] } });
    const up = await upstream([text.slice(0, 30), text.slice(30)]);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g));
    expect(r.body).toBe(text);
  });
  it('an allowed exec item is held until its done event, then forwarded in order, and recorded', async () => {
    const text = call(EXEC_OK) + sse('response.completed', { response: { output: [EXEC_OK] } });
    const up = await upstream([text.slice(0, 50), text.slice(50, 200), text.slice(200)]);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g));
    expect(r.body).toBe(text);
    expect(x.gated).toEqual(['c1']);
  });
  it('a refused item never reaches the client: response.failed, and the latch is set', async () => {
    const up = await upstream([call(BAD), sse('response.completed', { response: { output: [] } })]);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g));
    expect(r.body).not.toContain('custom_tool_call');
    expect(r.body).toContain('event: response.failed');
    expect(r.body).toContain('runner_refused');
    expect(r.body).toContain('argument \\"shell\\" is not allowed');
    expect(x.latch.reason).toBeTruthy();
    expect(x.refused).toEqual(['c2']);
  });
  it('a gate that throws is a refusal', async () => {
    const up = await upstream([sse('response.created', { response: {} })]);
    const bad: ResponseGate = {
      write: () => {
        throw new Error('boom');
      },
      end: () => ({ forward: [] }),
    };
    const r = await post(await gateProxy(up.port, () => bad));
    expect(r.body).toContain('response.failed');
    const thrower = (): ResponseGate => {
      throw new Error('boom');
    };
    const r2 = await post(await gateProxy(up.port, thrower));
    expect(r2.body).toContain('response.failed');
  });
  it('a non-streamed 200 is a 502 (fail closed); a non-200 passes through', async () => {
    const x = newGate();
    const json = await upstream(['{"output":[]}'], 'application/json');
    const r = await post(await gateProxy(json.port, () => x.g));
    expect(r.status).toBe(502);
    expect(r.body).toContain('streamed responses only');
    const err = await upstream(['{"error":"x"}'], 'application/json', 429);
    const r2 = await post(await gateProxy(err.port, () => x.g));
    expect(r2.status).toBe(429);
  });
  it('an answer cut off while a call is held sends nothing of the call', async () => {
    const up = await upstream([
      sse('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call' } }),
    ]);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g));
    expect(r.body).not.toContain('custom_tool_call');
    expect(r.body).toContain('response.failed');
  });
});

describe('startEgressProxy with a responseGate route', () => {
  it('after a refusal the next request is refused by the latch (403), and the upstream is not asked again', async (ctx) => {
    const up = await upstream([call(BAD)]);
    const { filterOf } = await import('../src/box/model-filter.ts').then((m) => ({
      filterOf: m.providerRequestFilter,
    }));
    const x = newGate();
    const socketPath = join(mkdtempSync(join(tmpdir(), 'aom-rg-')), 'p.sock');
    const started = await (async () => {
      return await startEgressProxy({
        socketPath,
        allowedHosts: ['up.test'],
        resolve: async () => '127.0.0.1', // up.test is the local upstream: no DNS in the test
        routes: [
          {
            prefix: '/openai',
            upstream: `http://up.test:${up.port}`,
            headers: {},
            allowPaths: ['/v1/responses'],
            allowPrivateUpstream: true,
            requestFilter: filterOf({ dialect: 'openai-responses', profile: 'codex', latch: x.latch }),
            responseGate: () => x.g,
          },
        ],
      });
    })().catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'EPERM') return undefined; // a sandbox without unix sockets
      throw e;
    });
    if (!started) return ctx.skip();
    const proxy = started;
    const send = (): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const r = request(
          {
            socketPath,
            path: '/openai/v1/responses',
            method: 'POST',
            headers: { 'content-type': 'application/json', host: 'x' },
          },
          (res) => {
            let body = '';
            res.on('data', (d) => {
              body += d;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        r.on('error', reject);
        r.end(JSON.stringify({ model: 'm', input: 'hi' }));
      });
    try {
      const first = await send();
      expect(first.body).toContain('response.failed');
      const second = await send();
      expect(second.status).toBe(403);
      expect(up.state.requests).toBe(1);
    } finally {
      await proxy.close();
    }
  });
});

describe('GWP-650: gatedResponse keeps the upstream status', () => {
  const ERR = sse('response.failed', {
    response: { status: 'failed', error: { code: 'rate_limit', message: 'slow down' } },
  });
  it.each([400, 403, 429, 500])(
    'an event-stream error %i reaches the box with its status and its body',
    async (status) => {
      const up = await upstream([ERR], 'text/event-stream', status);
      const x = newGate();
      const r = await post(await gateProxy(up.port, () => x.g, true));
      expect(r.status).toBe(status);
      expect(r.body).toBe(ERR);
    },
  );
  it('a 429 event stream with a refused tool call keeps 429 and ends with response.failed', async () => {
    const up = await upstream([call(BAD)], 'text/event-stream', 429);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g, true));
    expect(r.status).toBe(429);
    expect(r.body).not.toContain('custom_tool_call');
    expect(r.body).toContain('runner_refused');
  });
  it('a gate that cannot be built on a 500 answers 500, never 200', async () => {
    const up = await upstream([ERR], 'text/event-stream', 500);
    const r = await post(
      await gateProxy(
        up.port,
        () => {
          throw new Error('boom');
        },
        true,
      ),
    );
    expect(r.status).toBe(500);
    expect(r.body).toContain('response.failed');
  });
  it('a refused 200 answer stays 200 with response.failed, as before', async () => {
    const up = await upstream([call(BAD)]);
    const x = newGate();
    const r = await post(await gateProxy(up.port, () => x.g, true));
    expect(r.status).toBe(200);
    expect(r.body).toContain('response.failed');
  });
});

/** A started proxy with one Codex-filtered, gated route to `upPort`, or undefined where unix sockets are refused. */
async function codexRoute(
  upPort: number,
  gateOf: NonNullable<EgressRoute['responseGate']>,
  latch: CodexLatch,
) {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'aom-rg-')), 'p.sock');
  const started = await startEgressProxy({
    socketPath,
    allowedHosts: ['up.test'],
    resolve: async () => '127.0.0.1', // up.test is the local upstream: no DNS in the test
    routes: [
      {
        prefix: '/openai',
        upstream: `http://up.test:${upPort}`,
        headers: {},
        allowPaths: ['/v1/responses'],
        allowPrivateUpstream: true,
        requestFilter: providerRequestFilter({ dialect: 'openai-responses', profile: 'codex', latch }),
        responseGate: gateOf,
      },
    ],
  }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EPERM') return undefined;
    throw e;
  });
  const send = (body: object): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const r = request(
        {
          socketPath,
          path: '/openai/v1/responses',
          method: 'POST',
          headers: { 'content-type': 'application/json', host: 'x' },
        },
        (res) => {
          let b = '';
          res.on('data', (d) => {
            b += d;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
        },
      );
      r.on('error', reject);
      r.end(JSON.stringify(body));
    });
  return started ? { proxy: started, send } : undefined;
}

describe('GWP-650: startEgressProxy with a gated route', () => {
  it.for([400, 403, 429, 500])(
    'upstream %i (JSON or event stream) reaches the box with the same status and body',
    async (status, ctx) => {
      for (const [ct, body] of [
        ['application/json', '{"error":{"message":"x"}}'],
        ['text/event-stream', sse('response.failed', { response: { status: 'failed' } })],
      ] as const) {
        const up = await upstream([body], ct, status);
        const latch = new CodexLatch();
        const r = await codexRoute(
          up.port,
          () => codexResponseGate({ ledger: { gated: () => {}, refused: () => {} }, latch }),
          latch,
        );
        if (!r) return ctx.skip();
        try {
          const got = await r.send({ model: 'm', input: 'hi' });
          expect(got.status).toBe(status);
          expect(got.body).toBe(body);
        } finally {
          await r.proxy.close();
        }
      }
    },
  );

  it('the gate gets the request as sent: a code-mode call without a namespace is refused and nothing more goes upstream', async (ctx) => {
    const item = { type: 'function_call', call_id: 'f1', name: 'exec_command', arguments: '{"cmd":"ls"}' };
    const up = await upstream([
      sse('response.output_item.added', { output_index: 0, item: { type: 'function_call' } }),
      sse('response.output_item.done', { output_index: 0, item }),
    ]);
    const latch = new CodexLatch();
    const refused: string[] = [];
    const sent: JsonValue[] = [];
    const r = await codexRoute(
      up.port,
      (_s, _h, body) => {
        sent.push(body);
        return codexResponseGate({
          ledger: { gated: () => {}, refused: (_id, _w, why) => void refused.push(why) },
          latch,
          declared: codexDeclaredFunctions(body),
        });
      },
      latch,
    );
    if (!r) return ctx.skip();
    const exec = {
      type: 'function',
      name: 'exec_command',
      description: 'd',
      parameters: { type: 'object', properties: {} },
    };
    const body = {
      model: 'gpt-6-sol',
      stream: true,
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            { type: 'namespace', name: 'functions', tools: [exec] },
            { type: 'namespace', name: 'clock', tools: [{ ...exec, name: 'sleep' }] },
          ],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    };
    try {
      const first = await r.send(body);
      expect(first.status).toBe(200);
      expect(first.body).not.toContain('"function_call"');
      expect(first.body).toContain('response.failed');
      expect(refused[0]).toContain('names no namespace');
      // the clock namespace never went upstream
      expect(JSON.stringify(sent[0])).not.toContain('clock');
      const second = await r.send(body);
      expect(second.status).toBe(403);
      expect(up.state.requests).toBe(1);
    } finally {
      await r.proxy.close();
    }
  });
});
