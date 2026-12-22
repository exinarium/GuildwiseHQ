import { z } from 'zod';
import { type BrowserOp, type BrowserParams, BrowserParamsSchema } from './rpc.ts';

/**
 * The typed browser tool (docs/RUNNER.md "Runner browser tool", "Typed tool"): one MCP tool `browser` whose input is the
 * `browser` rpc's params (`BrowserParamsSchema`). It decides nothing itself: `call` is the same call as `aom browser`
 * (aom-cli `browserCall`: the shared pre-rpc checks, then the rpc), so the results and refusals are the same.
 * Served on stdio by `aom browser-mcp`; it reads no file and takes no path or command from its input.
 */
export const BROWSER_MCP_SERVER = 'aom_browser';
export const BROWSER_MCP_TOOL_NAME = 'browser';
/** The allow rule and the name in the shift's progress. */
export const BROWSER_MCP_TOOL = `mcp__${BROWSER_MCP_SERVER}__${BROWSER_MCP_TOOL_NAME}`;

/** What each op does and the fields it uses (typed: a new op does not compile until it is described here). */
export const BROWSER_OP_HELP: Record<BrowserOp, string> = {
  open: '`open`: go to `url` (required); prints the HTTP status, the title and a snapshot.',
  snapshot: '`snapshot`: the roles and names on the page; `asText: true` for the visible text instead.',
  click: '`click`: click `selector` (required).',
  fill: '`fill`: set the value of `selector` to `value` (both required; `value` may be empty).',
  type: '`type`: type `text` into `selector` key by key (both required).',
  press: '`press`: press `key`, for example `Enter`.',
  wait: '`wait`: wait for `text` to show, or else for `selector`.',
  screenshot:
    '`screenshot`: save a PNG under `$AOM_E2E_DIR/browser` and attach it to the card; `name`, `fullPage: true`, `attach: false` (do not attach).',
  console:
    '`console`: console errors, page errors and failed requests since the last call; `all: true` for all of them.',
  status: '`status`: whether the browser runs, the page and what the browser reaches.',
  close: '`close`: close the browser.',
};

/** What each field means (typed: a new field does not compile until it is described here). */
export const BROWSER_PARAM_HELP: Record<keyof BrowserParams, string> = {
  op: 'The action.',
  url: 'open: the address (only what `status` lists as reachable).',
  selector:
    'click, fill, type, wait: a Playwright selector, for example `role=button[name="Save"]` or `text=Sign in`.',
  value: 'fill: the value.',
  text: 'type: the text to type; wait: the text to wait for.',
  key: 'press: the key.',
  name: 'screenshot: a name for the file.',
  fullPage: 'screenshot: the whole page, not only the visible part.',
  attach: 'screenshot: false to save without attaching it to the card.',
  asText: 'snapshot: the visible text instead of the roles and names.',
  all: 'console: every line since the page opened, not only the new ones.',
  timeout: 'Seconds to wait (default 15, at most 60).',
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The tool's input schema: the rpc's params schema as JSON Schema, each field described. */
export function browserToolSchema(): Json {
  const { $schema: _drop, ...schema } = z.toJSONSchema(BrowserParamsSchema) as Json;
  const props = (isObj(schema.properties) ? schema.properties : {}) as Record<string, Json>;
  const described: Record<string, Json> = {};
  for (const [k, v] of Object.entries(props))
    described[k] = { ...v, description: BROWSER_PARAM_HELP[k as keyof BrowserParams] };
  return { ...schema, properties: described };
}

export function browserToolDescription(): string {
  return [
    "The runner's browser: the same actions, reach and refusals as `aom browser`. One action per call, named by `op`:",
    ...Object.values(BROWSER_OP_HELP).map((l) => `- ${l}`),
    'It reaches only what `status` lists; a server you start in your shell is not reachable.',
  ].join('\n');
}

export type BrowserMcpCall = (
  args: Record<string, unknown>,
) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;

export class BrowserMcpServer {
  constructor(private readonly deps: { call: BrowserMcpCall }) {}

  /** One JSON-RPC message of the MCP stdio protocol; `undefined` for a notification. */
  async handle(msg: unknown): Promise<Json | undefined> {
    if (!isObj(msg) || typeof msg.method !== 'string') return undefined;
    const id = msg.id;
    if (id === undefined || id === null) return undefined;
    const reply = (result: unknown): Json => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string): Json => ({ jsonrpc: '2.0', id, error: { code, message } });
    switch (msg.method) {
      case 'initialize': {
        const v =
          isObj(msg.params) && typeof msg.params.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2024-11-05';
        return reply({
          protocolVersion: v,
          capabilities: { tools: {} },
          serverInfo: { name: BROWSER_MCP_SERVER, version: '1' },
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: [
            {
              name: BROWSER_MCP_TOOL_NAME,
              description: browserToolDescription(),
              inputSchema: browserToolSchema(),
            },
          ],
        });
      case 'tools/call': {
        const p = isObj(msg.params) ? msg.params : {};
        if (p.name !== BROWSER_MCP_TOOL_NAME) return fail(-32602, `unknown tool ${String(p.name)}`);
        const r = await this.deps.call(isObj(p.arguments) ? p.arguments : {});
        return r.ok
          ? reply({ content: [{ type: 'text', text: r.text }] })
          : reply({ content: [{ type: 'text', text: r.error }], isError: true });
      }
      default:
        return fail(-32601, `method not found: ${msg.method}`);
    }
  }
}
