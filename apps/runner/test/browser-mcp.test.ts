import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseMcpToolName } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeStreamParser } from '../src/adapters/claude-stream-parser.ts';
import { type AomContext, browserMcpServer, runAom } from '../src/aom/aom-cli.ts';
import {
  BROWSER_MCP_TOOL,
  BROWSER_OP_HELP,
  BrowserMcpServer,
  browserToolDescription,
  browserToolSchema,
} from '../src/browser/mcp.ts';
import {
  BROWSER_OPS,
  type BrowserLocator,
  type BrowserOp,
  type BrowserPage,
  BrowserParamsSchema,
} from '../src/browser/rpc.ts';
import type { BrowserScope } from '../src/browser/scope.ts';
import { BrowserService } from '../src/browser/service.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { serveJsonRpcLines } from '../src/mcp/stdio.ts';

const scope: BrowserScope = { envPorts: [5173], testServices: [], targetHosts: [] };
const ready = {
  ready: true as const,
  executablePath: '/b/chrome',
  browsersPath: '/b',
  browserVersion: '140',
  tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' },
};

function fakePage(calls: string[]): BrowserPage {
  const loc = (sel: string): BrowserLocator => ({
    click: async () => void calls.push(`click ${sel}`),
    fill: async (v) => void calls.push(`fill ${sel} ${v}`),
    pressSequentially: async (t) => void calls.push(`type ${sel} ${t}`),
    waitFor: async (o) => void calls.push(`wait ${sel} ${o.timeout}`),
    ariaSnapshot: async () => '- button "Save"',
    innerText: async () => 'Hello',
    first: () => loc(sel),
  });
  return {
    goto: async (url) => {
      calls.push(`goto ${url}`);
      return { status: () => 200 };
    },
    url: () => 'http://127.0.0.1:5173/',
    title: async () => 'App',
    locator: loc,
    getByText: (t) => loc(`text=${t}`),
    keyboard: { press: async (k) => void calls.push(`press ${k}`) },
    screenshot: async (o) => {
      calls.push(`screenshot fullPage=${o.fullPage}`);
      return Buffer.from('PNG');
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0)) await c();
});

/** One front end's world: its own IPC, browser service, tmp root and page (screenshot names carry the time). */
async function world() {
  const root = mkdtempSync(join(tmpdir(), 'br-mcp-'));
  const e2e = join(root, 'e2e');
  mkdirSync(e2e, { recursive: true });
  const calls: string[] = [];
  const svc = new BrowserService({
    status: () => ready,
    launch: async () => ({
      version: '140',
      alive: () => true,
      page: async () => fakePage(calls),
      consoleLines: (all) => [all ? 'console error: all' : 'console error: new'],
      close: async () => void calls.push('close'),
    }),
  });
  svc.open('s1', {
    scope,
    allowedPorts: () => new Set([5173]),
    e2eDir: e2e,
    tmpRoot: root,
    agentDirs: [],
    attach: async (path, r) => `Attached ${relative(r, path)} to TOY-1.`,
    redact: (t) => t,
  });
  const ipc = new IpcServer();
  await ipc.start();
  const shift = (id: string) =>
    ipc.registerShift({
      report: async () => ({ accepted: true }) as never,
      rpc: async (r) =>
        r.method === 'browser' ? svc.rpc(id, r.params) : { ok: false, error: `unexpected ${r.method}` },
    });
  const out: string[] = [];
  const err: string[] = [];
  const ctxFor = (token: string): AomContext => ({
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => {
      throw new Error('no files');
    },
  });
  const ctx = ctxFor(shift('s1'));
  const unset = ctxFor(shift('s-not-opened'));
  cleanups.push(async () => {
    await svc.closeAll();
    await ipc.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const mask = (s: string) => s.replaceAll(root, '<root>');
  /** `aom browser <argv>`: the printed result, or the refusal after `aom browser: `. */
  const cli = async (argv: string[], c = ctx) => {
    out.length = 0;
    err.length = 0;
    const code = await runAom(['browser', ...argv], c);
    return code === 0
      ? { ok: true, text: mask(out.join('').replace(/\n$/, '')) }
      : {
          ok: false,
          text: mask(
            err
              .join('')
              .replace(/^aom browser: /, '')
              .replace(/\n$/, ''),
          ),
        };
  };
  let id = 0;
  /** The typed tool, the way Claude Code calls it. */
  const tool = async (args: Record<string, unknown>, c = ctx) => {
    const r = (await browserMcpServer(c).handle({
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: 'browser', arguments: args },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    return { ok: r.result.isError !== true, text: mask(r.result.content[0]?.text ?? '') };
  };
  return { root, e2e, calls, cli, tool, unset };
}

// the same input for both front ends, for every op (a new op does not compile until it is listed)
const SAME: Record<BrowserOp, { argv: string[]; args: Record<string, unknown> }> = {
  open: { argv: ['open', 'http://127.0.0.1:5173/'], args: { op: 'open', url: 'http://127.0.0.1:5173/' } },
  snapshot: { argv: ['snapshot', '--text'], args: { op: 'snapshot', asText: true } },
  click: {
    argv: ['click', 'role=button[name="Save"]'],
    args: { op: 'click', selector: 'role=button[name="Save"]' },
  },
  fill: { argv: ['fill', '#email', 'a@b.c'], args: { op: 'fill', selector: '#email', value: 'a@b.c' } },
  type: { argv: ['type', '#q', 'hi', 'there'], args: { op: 'type', selector: '#q', text: 'hi there' } },
  press: { argv: ['press', 'Enter'], args: { op: 'press', key: 'Enter' } },
  wait: {
    argv: ['wait', '--text', 'Saved', '--timeout', '90'],
    args: { op: 'wait', text: 'Saved', timeout: 90 },
  },
  screenshot: {
    argv: ['screenshot', '--name', 'login', '--full-page'],
    args: { op: 'screenshot', name: 'login', fullPage: true },
  },
  console: { argv: ['console', '--all'], args: { op: 'console', all: true } },
  status: { argv: ['status'], args: { op: 'status' } },
  close: { argv: ['close'], args: { op: 'close' } },
};

describe('typed browser tool: same results as aom browser', () => {
  it('gives the same output, page calls and screenshot for every op', async () => {
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
    const a = await world();
    const b = await world();
    for (const op of BROWSER_OPS) {
      const viaCli = await a.cli(SAME[op].argv);
      const viaTool = await b.tool(SAME[op].args);
      expect(viaCli.ok, `${op}: ${viaCli.text}`).toBe(true);
      expect(viaTool, op).toEqual(viaCli);
    }
    expect(b.calls).toEqual(a.calls);
    expect(a.calls).toContain('screenshot fullPage=true');
    // the screenshot: the same file under each root, saved and attached the same way
    const shot = (await a.cli(['screenshot', '--name', 'again'])).text;
    expect(await b.tool({ op: 'screenshot', name: 'again' })).toEqual({ ok: true, text: shot });
    const saved = /Saved (<root>\/\S+\.png)/.exec(shot)?.[1];
    expect(saved).toMatch(/^<root>\/e2e\/browser\/again-/);
    for (const w of [a, b]) {
      const file = (saved as string).replace('<root>', w.root);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('PNG');
    }
    expect(shot).toMatch(/\nAttached again-\S+\.png to TOY-1\.$/);
  });
});

describe('typed browser tool: same refusals as aom browser', () => {
  const cases: Array<[string, string[], Record<string, unknown>]> = [
    ['out-of-scope URL', ['open', 'http://example.org/'], { op: 'open', url: 'http://example.org/' }],
    ['file URL', ['open', 'file:///etc/passwd'], { op: 'open', url: 'file:///etc/passwd' }],
    ['open without a URL', ['open'], { op: 'open' }],
    ['fill without a value', ['fill', '#a'], { op: 'fill', selector: '#a' }],
    ['timeout 0', ['status', '--timeout', '0'], { op: 'status', timeout: 0 }],
    ['too long selector', ['click', 'x'.repeat(3000)], { op: 'click', selector: 'x'.repeat(3000) }],
    ['unknown op', ['hover', '#a'], { op: 'hover', selector: '#a' }],
  ];
  it.each(cases)('%s', async (_name, argv, args) => {
    const a = await world();
    const b = await world();
    const viaCli = await a.cli(argv);
    expect(viaCli.ok).toBe(false);
    expect(viaCli.text.length).toBeGreaterThan(0);
    expect(await b.tool(args)).toEqual(viaCli);
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it('a shift the browser was not set up for', async () => {
    const a = await world();
    const b = await world();
    const viaCli = await a.cli(['status'], a.unset);
    expect(viaCli).toEqual({ ok: false, text: 'the browser tool is not set up for this shift' });
    expect(await b.tool({ op: 'status' }, b.unset)).toEqual(viaCli);
  });
});

describe('typed browser tool: schema from the rpc types', () => {
  it('is the rpc params schema: every op, every field, a plain object root', async () => {
    const r = (await new BrowserMcpServer({ call: async () => ({ ok: true, text: '' }) }).handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> };
    };
    expect(r.result.tools).toHaveLength(1);
    const [t] = r.result.tools;
    expect(t?.name).toBe('browser');
    const schema = t?.inputSchema as {
      type: string;
      properties: Record<string, { enum?: string[]; description?: string }>;
      required: string[];
    } & Record<string, unknown>;
    expect(schema).toEqual(browserToolSchema());
    expect(schema.type).toBe('object');
    expect(schema.$schema).toBeUndefined();
    expect(schema.oneOf ?? schema.anyOf ?? schema.allOf).toBeUndefined();
    expect(schema.required).toEqual(['op']);
    // a new op in the rpc shows up here (the guard: the enum is the rpc's own op list)
    expect(schema.properties.op?.enum).toEqual([...BROWSER_OPS]);
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(BrowserParamsSchema.shape).sort());
    for (const p of Object.values(schema.properties)) expect(p.description).toBeTruthy();
    for (const op of BROWSER_OPS) {
      expect(Object.keys(BROWSER_OP_HELP)).toContain(op);
      expect(browserToolDescription()).toContain(`\`${op}\``);
    }
    expect(t?.description).toBe(browserToolDescription());
  });

  it('the tool name parses as server aom_browser, tool browser (progress and reports)', () => {
    expect(BROWSER_MCP_TOOL).toBe('mcp__aom_browser__browser');
    expect(parseMcpToolName(BROWSER_MCP_TOOL)).toMatchObject({ server: 'aom_browser', tool: 'browser' });
  });

  it('a call shows in the shift progress as a tool call with its input', () => {
    const events = new ClaudeStreamParser().parseLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: BROWSER_MCP_TOOL,
              input: { op: 'open', url: 'http://127.0.0.1:5173/' },
            },
          ],
        },
      }),
    );
    const tool = events.find((e) => e.kind === 'tool') as { name: string; summary?: string } | undefined;
    expect(tool?.name).toBe(BROWSER_MCP_TOOL);
    expect(tool?.summary).toContain('http://127.0.0.1:5173/');
  });
});

describe('typed browser tool: the MCP protocol', () => {
  const server = () =>
    new BrowserMcpServer({
      call: async (args) =>
        args.op === 'status' ? { ok: true, text: 'Available.' } : { ok: false, error: 'usage: x' },
    });

  it('answers initialize, ping, unknown tools and methods; ignores notifications', async () => {
    const s = server();
    expect(
      await s.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'aom_browser', version: '1' },
      },
    });
    expect(await s.handle({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {},
    });
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(
      await s.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask', arguments: {} } }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await s.handle({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).toMatchObject({
      error: { code: -32601 },
    });
  });

  it('serves newline-delimited JSON-RPC: a result, a tool error and a parse error', async () => {
    const s = server();
    const lines: string[] = [];
    async function* input() {
      yield '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser","arguments":{"op":"status"}}}\n{"jsonrpc":"2.0","id":2,';
      yield '"method":"tools/call","params":{"name":"browser","arguments":{"op":"x"}}}\nnot json\n';
    }
    await serveJsonRpcLines(
      input(),
      (l) => lines.push(l),
      (m) => s.handle(m),
    );
    const replies = lines.map((l) => JSON.parse(l));
    expect(replies).toContainEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'Available.' }] },
    });
    expect(replies).toContainEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'usage: x' }], isError: true },
    });
    expect(replies).toContainEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'parse error' },
    });
  });
});
