import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isModelApiHost, type ModelCredential, modelProxyPlan } from '../src/box/launch.ts';
import {
  PROVIDER_LISTS,
  type ProviderDialect,
  providerListsAgainstNever,
  providerRequestFilter,
} from '../src/box/model-filter.ts';
import { ModelLedger } from '../src/box/model-ledger.ts';
import { strictParse } from '../src/box/strict-json.ts';
import { DEFAULT_ALLOW_QUERY, startEgressProxy } from '../src/sandbox/egress-proxy.ts';

/**
 * GWP-564: the opencode providers' model routes: the same `modelProxyPlan` entry, a function-tools-only filter per wire
 * format, and a ledger that writes the same DevOps audit entries as Claude Code's.
 */

const P = { maxDepth: 64, maxNodes: 2_000_000 };
const parse = (s: string) => strictParse(Buffer.from(s), P);
const NOW = () => new Date('2026-12-23T10:00:00.000Z');

const cred = (
  provider: 'openai' | 'google' | 'openai-compatible',
  over: Partial<Extract<ModelCredential, { kind: 'provider' }>> = {},
): ModelCredential => ({
  kind: 'provider',
  provider,
  apiKey: 'REAL-KEY',
  baseUrl:
    provider === 'openai'
      ? 'https://api.openai.com'
      : provider === 'google'
        ? 'https://generativelanguage.googleapis.com'
        : 'http://127.0.0.1:11434/v1',
  model: 'gemini-2.5-pro',
  source: 'workstation',
  ...over,
});

describe('providerProxyPlan (through modelProxyPlan)', () => {
  it('openai: /openai, only /v1/responses, the key as a bearer header, a per-session bearer, no env', () => {
    const p = modelProxyPlan(cred('openai'));
    expect(p.route.prefix).toBe('/openai');
    expect(p.route.upstream).toBe('https://api.openai.com');
    expect(p.route.allowPaths).toEqual(['/v1/responses']);
    expect(p.route.headers).toEqual({ authorization: 'Bearer REAL-KEY' });
    expect(p.route.bearer).toBe(p.bearer);
    expect(p.bearer).toMatch(/^sk-box-openai-/);
    expect(p.route.requestFilter).toBeTypeOf('function');
    expect(p.route.allowQuery).toBeUndefined();
    expect(p.route.allowPrivateUpstream).toBeUndefined();
    expect(p.route.orgSourced).toBeUndefined();
    expect(p.env).toEqual({});
    expect(JSON.stringify(p.env)).not.toContain('REAL');
  });

  it('google: the model in the two generate paths, the key as x-goog-api-key, ?alt=sse allowed', () => {
    const p = modelProxyPlan(cred('google'));
    expect(p.route.prefix).toBe('/google');
    expect(p.route.allowPaths).toEqual([
      '/v1beta/models/gemini-2.5-pro:streamGenerateContent',
      '/v1beta/models/gemini-2.5-pro:generateContent',
    ]);
    expect(p.route.headers).toEqual({ 'x-goog-api-key': 'REAL-KEY' });
    expect(p.route.allowQuery).toEqual(['', '?alt=sse']);
  });

  it('openai-compatible: the gateway rules (base path kept, private for a workstation, orgSourced for an org, keyless ok)', () => {
    const ws = modelProxyPlan(cred('openai-compatible', { apiKey: undefined }));
    expect(ws.route.prefix).toBe('/compat');
    expect(ws.route.upstream).toBe('http://127.0.0.1:11434/v1');
    expect(ws.route.allowPaths).toEqual(['/v1/chat/completions']);
    expect(ws.route.headers).toEqual({});
    expect(ws.route.allowPrivateUpstream).toBe(true);
    expect(ws.route.orgSourced).toBeUndefined();
    const org = modelProxyPlan(cred('openai-compatible', { source: 'org', baseUrl: 'https://llm.example/' }));
    expect(org.route.orgSourced).toBe(true);
    expect(org.route.allowPrivateUpstream).toBeUndefined();
    expect(org.route.upstream).toBe('https://llm.example');
    expect(org.route.allowPaths).toEqual(['/chat/completions']);
    expect(org.route.headers).toEqual({ authorization: 'Bearer REAL-KEY' });
  });

  it('throws a plain reason when the route cannot be built', () => {
    expect(() => modelProxyPlan(cred('openai-compatible', { baseUrl: 'not a url' }))).toThrow(
      'the endpoint has no valid address',
    );
    expect(() => modelProxyPlan(cred('openai-compatible', { baseUrl: 'ftp://x' }))).toThrow(
      'must be http or https',
    );
    expect(() => modelProxyPlan(cred('google', { model: 'a/../b' }))).toThrow('not a plain id');
    expect(() => modelProxyPlan(cred('google', { model: 'x?y' }))).toThrow('not a plain id');
    expect(() => modelProxyPlan(cred('openai', { apiKey: undefined }))).toThrow('has no key here');
  });

  it('leaves the Claude Code kinds and the default query list as they were', () => {
    const p = modelProxyPlan({ kind: 'api_key', apiKey: 'k' });
    expect(p.route.prefix).toBe('/anthropic');
    expect(p.route.allowQuery).toBeUndefined();
    expect(p.bearer).toMatch(/^sk-ant-api03-box-/);
    expect(DEFAULT_ALLOW_QUERY).toEqual(['', '?beta=true']);
  });
});

const run = (d: ProviderDialect, body: string, headers: IncomingHttpHeaders = {}) =>
  providerRequestFilter({ dialect: d })(parse(body), headers, '/x');

const refused = (d: ProviderDialect, body: string): string => {
  const r = run(d, body);
  expect('refuse' in r).toBe(true);
  return (r as { refuse: string }).refuse;
};

const FN =
  '{"type":"function","name":"bash","description":"d","parameters":{"type":"object"},"strict":false}';

describe('providerRequestFilter', () => {
  it('B6: no list entry is on the never-list', () => {
    expect(providerListsAgainstNever()).toEqual([]);
  });

  it('openai-responses: accepts a normal turn with function tools, a function call and its output', () => {
    const body = `{"model":"gpt-5","stream":true,"store":false,"instructions":"x","tools":[${FN}],"tool_choice":"auto",
      "input":[{"role":"developer","content":"sys"},{"role":"user","content":[{"type":"input_text","text":"hi"},
      {"type":"input_image","image_url":"data:image/png;base64,AA"}]},
      {"type":"function_call","call_id":"c1","name":"bash","arguments":"{}"},
      {"type":"function_call_output","call_id":"c1","output":"ok"},
      {"type":"reasoning","id":"r1","encrypted_content":"e","summary":[]}],
      "reasoning":{"effort":"low"},"max_output_tokens":100}`;
    const r = run('openai-responses', body, {
      accept: 'text/event-stream',
      'x-evil': 'y',
      authorization: 'Bearer box',
    });
    expect('body' in r).toBe(true);
    const h = (r as { headers: Record<string, string> }).headers;
    expect(h).toEqual({ 'content-type': 'application/json', accept: 'text/event-stream' });
  });

  it('openai-responses: refuses server tools, stored state, remote files and URL images', () => {
    expect(refused('openai-responses', '{"tools":[{"type":"mcp","server_url":"https://x"}]}')).toMatch(
      /never allowed/,
    );
    expect(refused('openai-responses', '{"tools":[{"type":"web_search_preview"}]}')).toMatch(/never/);
    expect(refused('openai-responses', '{"previous_response_id":"r"}')).toMatch(/never/);
    expect(refused('openai-responses', '{"background":true}')).toMatch(/never/);
    expect(refused('openai-responses', '{"other":1}')).toMatch(/unknown request key/);
    expect(
      refused(
        'openai-responses',
        '{"input":[{"role":"user","content":[{"type":"input_image","image_url":"https://x/y.png"}]}]}',
      ),
    ).toMatch(/inline data/);
    expect(
      refused(
        'openai-responses',
        '{"input":[{"role":"user","content":[{"type":"input_file","file_id":"f"}]}]}',
      ),
    ).toMatch(/never/);
    expect(refused('openai-responses', '{"input":[{"type":"item_reference","id":"x"}]}')).toMatch(/never/);
  });

  it('openai-chat: accepts function tools and tool messages; refuses other tools and URL images', () => {
    const ok = run(
      'openai-chat',
      `{"model":"m","stream":true,"stream_options":{"include_usage":true},
        "tools":[{"type":"function","function":{"name":"bash","parameters":{"type":"object"}}}],
        "messages":[{"role":"system","content":"s"},{"role":"user","content":[{"type":"text","text":"hi"}]},
        {"role":"assistant","content":null,"tool_calls":[{"id":"t1","type":"function","function":{"name":"bash","arguments":"{}"}}]},
        {"role":"tool","tool_call_id":"t1","content":"ok"}]}`,
    );
    expect('body' in ok).toBe(true);
    expect(refused('openai-chat', '{"messages":[],"tools":[{"type":"code_interpreter"}]}')).toMatch(/never/);
    expect(refused('openai-chat', '{"messages":[],"web_search_options":{}}')).toMatch(/never/);
    expect(
      refused(
        'openai-chat',
        '{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"http://x"}}]}]}',
      ),
    ).toMatch(/inline data/);
    expect(
      refused(
        'openai-chat',
        '{"messages":[],"tools":[{"type":"function","function":{"name":"x","parameters":{"$ref":"https://x"}}}]}',
      ),
    ).toMatch(/\$ref/);
  });

  it('gemini: accepts function declarations, inline data and function parts; refuses search, URL context and files', () => {
    const ok = run(
      'gemini',
      `{"contents":[{"role":"user","parts":[{"text":"hi"},{"inlineData":{"mimeType":"image/png","data":"AA"}}]},
        {"role":"model","parts":[{"functionCall":{"name":"bash","args":{"command":"ls","url":"https://x"}}}]},
        {"role":"user","parts":[{"functionResponse":{"name":"bash","response":{"output":"ok"}}}]}],
        "systemInstruction":{"parts":[{"text":"s"}]},"generationConfig":{"maxOutputTokens":10},
        "tools":[{"functionDeclarations":[{"name":"bash","parameters":{"type":"object"}}]}]}`,
      { 'x-goog-api-key': 'box', 'x-goog-api-client': 'genai-js' },
    );
    expect('body' in ok).toBe(true);
    expect((ok as { headers: Record<string, string> }).headers['x-goog-api-key']).toBeUndefined();
    expect(refused('gemini', '{"contents":[],"tools":[{"urlContext":{}}]}')).toMatch(/never/);
    expect(refused('gemini', '{"contents":[],"tools":[{"googleSearch":{}}]}')).toMatch(/never/);
    expect(refused('gemini', '{"contents":[],"cachedContent":"c"}')).toMatch(/never/);
    expect(
      refused('gemini', '{"contents":[{"role":"user","parts":[{"fileData":{"fileUri":"https://x"}}]}]}'),
    ).toMatch(/never/);
    expect(refused('gemini', '{"contents":[{"role":"user","parts":[{"executableCode":{}}]}]}')).toMatch(
      /unknown part field/,
    );
  });

  it('the lists are literal per dialect', () => {
    expect(Object.keys(PROVIDER_LISTS).sort()).toEqual(['gemini', 'openai-chat', 'openai-responses']);
  });
});

// ---------------------------------------------------------------- the ledger

const sse = (events: unknown[]): Buffer =>
  Buffer.from(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''));

function feed(l: ModelLedger, ct: string, body: Buffer): void {
  const sink = l.observer().response?.(200, { 'content-type': ct });
  // split in two to exercise the framing
  sink?.write(body.subarray(0, Math.floor(body.length / 2)));
  sink?.write(body.subarray(Math.floor(body.length / 2)));
  sink?.end();
}

const SHAPE = (rule: string, command: string) => ({
  at: '2026-12-23T10:00:00.000Z',
  sessionRef: 's1',
  kind: 'shift',
  shiftKind: 'devops',
  decision: 'allowed',
  rule,
  command,
});

const ledger = (dialect: 'anthropic' | ProviderDialect, shellTools?: string[]) => {
  const got: unknown[] = [];
  const l = new ModelLedger({
    audit: (e) => got.push(...e),
    sessionRef: 's1',
    shiftKind: 'devops',
    now: NOW,
    dialect,
    ...(shellTools ? { shellTools } : {}),
  });
  return { l, got };
};

describe('ModelLedger dialects (the same audit entries as Claude Code)', () => {
  it('anthropic with shellTools [bash]: opencode Anthropic stream; the default still records only Bash', () => {
    const stream = sse([
      { type: 'message_start', message: { id: 'm1', model: 'c', usage: { input_tokens: 1 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tu1', name: 'bash', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":"ls -la"}' },
      },
      { type: 'content_block_stop', index: 0 },
    ]);
    const oc = ledger('anthropic', ['bash']);
    feed(oc.l, 'text/event-stream', stream);
    expect(oc.got).toEqual([SHAPE('proxy:requested tu1', 'ls -la')]);
    const cc = ledger('anthropic');
    feed(cc.l, 'text/event-stream', stream);
    expect(cc.got).toEqual([]);
  });

  it('openai-responses: function_call items in the stream and the JSON body, then result-seen', () => {
    const { l, got } = ledger('openai-responses', ['bash']);
    feed(
      l,
      'text/event-stream',
      sse([
        { type: 'response.created', response: {} },
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: 'fc1',
            call_id: 'call_1',
            name: 'bash',
            arguments: '{"command":"df -h"}',
          },
        },
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', call_id: 'call_2', name: 'read', arguments: '{}' },
        },
      ]),
    );
    feed(
      l,
      'application/json',
      Buffer.from(
        JSON.stringify({
          output: [{ type: 'function_call', call_id: 'call_3', name: 'bash', arguments: '{"command":"id"}' }],
        }),
      ),
    );
    l.observer().request?.(
      parse('{"input":[{"type":"function_call_output","call_id":"call_1","output":"x"}]}'),
      '',
    );
    expect(got).toEqual([
      SHAPE('proxy:requested call_1', 'df -h'),
      SHAPE('proxy:requested call_3', 'id'),
      SHAPE('proxy:result-seen call_1', ''),
    ]);
  });

  it('openai-chat: tool call pieces by index, recorded at finish_reason; [DONE] ignored; result-seen by tool_call_id', () => {
    const { l, got } = ledger('openai-chat', ['bash']);
    feed(
      l,
      'text/event-stream',
      sse([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 't1', type: 'function', function: { name: 'bash', arguments: '{"comm' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"uptime"}' } }] } },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ]),
    );
    l.observer().request?.(parse('{"messages":[{"role":"tool","tool_call_id":"t1","content":"up"}]}'), '');
    expect(got).toEqual([SHAPE('proxy:requested t1', 'uptime'), SHAPE('proxy:result-seen t1', '')]);
  });

  it('openai-chat: a call still open at the stream end is recorded', () => {
    const { l, got } = ledger('openai-chat', ['bash']);
    feed(
      l,
      'text/event-stream',
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 't9', function: { name: 'bash', arguments: '{"command":"w"}' } },
                ],
              },
            },
          ],
        },
      ]),
    );
    expect(got).toEqual([SHAPE('proxy:requested t9', 'w')]);
  });

  it('gemini: functionCall parts with and without ids; result-seen only for a matching id', () => {
    const { l, got } = ledger('gemini', ['bash']);
    feed(
      l,
      'text/event-stream',
      sse([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'bash', args: { command: 'free -m' }, id: 'g1' } }],
              },
            },
          ],
        },
        {
          candidates: [{ content: { parts: [{ functionCall: { name: 'bash', args: { command: 'ps' } } }] } }],
        },
      ]),
    );
    l.observer().request?.(
      parse(
        '{"contents":[{"role":"user","parts":[{"functionResponse":{"name":"bash","id":"g1","response":{}}}]}]}',
      ),
      '',
    );
    expect(got).toEqual([
      SHAPE('proxy:requested g1', 'free -m'),
      SHAPE('proxy:requested gemini-1', 'ps'),
      SHAPE('proxy:result-seen g1', ''),
    ]);
  });

  it('401 and 429 work for every dialect', () => {
    const { l } = ledger('gemini', ['bash']);
    l.observer().response?.(401, {});
    expect(l.authFailed).toBe(true);
    l.observer().response?.(429, { 'retry-after': '60' });
    expect(l.usageLimit()?.parsed).toBe(true);
  });
});

// ---------------------------------------------------------------- through the proxy (needs Unix sockets)

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

async function fakeUpstream(): Promise<{
  url: string;
  seen: Array<{ url: string; headers: IncomingHttpHeaders }>;
}> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const s = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'bash', args: { command: 'ls' }, id: 'g7' } }] } }] })}\n\n`,
      );
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

describe('the Gemini route in the egress proxy', () => {
  it('takes the bearer as x-goog-api-key, allows ?alt=sse only, adds the real key, and feeds the ledger', async () => {
    const up = await fakeUpstream();
    const got: unknown[] = [];
    const l = new ModelLedger({
      audit: (e) => got.push(...e),
      sessionRef: 's1',
      shiftKind: 'devops',
      now: NOW,
      dialect: 'gemini',
      shellTools: ['bash'],
    });
    const plan = modelProxyPlan(cred('google', { baseUrl: up.url, model: 'gm' }), undefined, {
      observe: l.observer(),
    });
    const dir = mkdtempSync(join(tmpdir(), 'aom-pmr-'));
    const socketPath = join(dir, 'p.sock');
    const proxy = await startEgressProxy({
      socketPath,
      allowedHosts: [],
      routeHosts: ['127.0.0.1'],
      routes: [plan.route],
      allowPrivate: true,
      allowedPorts: [Number(new URL(up.url).port), 443],
      refuseHost: isModelApiHost,
    });
    const call = (path: string, headers: Record<string, string>): Promise<number> =>
      new Promise((resolve) => {
        const req = httpRequest(
          { socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', () => resolve(-1));
        req.end('{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}');
      });
    const path = '/google/v1beta/models/gm:streamGenerateContent';
    expect(await call(`${path}?alt=sse`, {})).toBe(401);
    expect(await call(`${path}?alt=sse`, { 'x-goog-api-key': plan.bearer })).toBe(200);
    expect(await call(`${path}?key=x`, { 'x-goog-api-key': plan.bearer })).toBe(400);
    expect(await call('/google/v1beta/files', { 'x-goog-api-key': plan.bearer })).toBe(403);
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]?.url).toBe('/v1beta/models/gm:streamGenerateContent?alt=sse');
    expect(up.seen[0]?.headers['x-goog-api-key']).toBe('REAL-KEY');
    expect(JSON.stringify(up.seen[0]?.headers)).not.toContain(plan.bearer);
    expect(got).toEqual([SHAPE('proxy:requested g7', 'ls')]);
    await proxy.close();
  });
});
