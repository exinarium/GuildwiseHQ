import type { IncomingHttpHeaders } from 'node:http';
import { CODEX_DECLARED_TOOLS, type CodexLatch } from './codex-exec-gate.ts';
import { JsonNumber, type JsonValue } from './strict-json.ts';

/**
 * runner-bare-bin (B1, B4, B6, S9, S10): what the runner's model proxy lets a box send to Anthropic. A command in the box can
 * read the box's stand-in key and call the route itself, so the route must not carry anything the box may not do: no MCP
 * server, no web fetch, no code execution, no files, no agents, no web search where the session has none.
 *
 * Everything is an allowlist; anything not listed is refused (never stripped: that would silently change the meaning). The one
 * exception is a beta name that is not listed: it is removed, because removing a beta can only switch a feature off.
 *
 * B6: every list below is a literal constant, changed only by a reviewed diff. Nothing at run time adds to it (no config key, no
 * env value, no capture). `NEVER` is checked before the lists, so a never value is refused even if a future diff lists it.
 */

export type ServerTools = 'none' | 'web_search';

// ------------------------------------------------------------------------------------------------ the never-list

/** Server-side tools, execution, storage or agents: refused whatever a list says. Names from the Claude Code 2.1.332 binary. */
export const NEVER = {
  keys: ['mcp_servers', 'container'] as readonly string[],
  sources: ['url', 'file'] as readonly string[],
  blockType: (t: string): boolean =>
    t.startsWith('mcp_') ||
    t === 'container_upload' ||
    (t.endsWith('_tool_result') && t !== 'web_search_tool_result'),
  toolType: (t: string): boolean =>
    /^(web_fetch_|code_execution_|bash_|text_editor_|computer_|memory_|tool_search_)/.test(t) ||
    t === 'mcp_toolset',
  beta: /mcp|web-fetch|code-execution|files-api|skills|computer-use|container|managed-agents|agent-memory|environments|ccr-|advisor-tool|tool-search|advanced-tool-use|dangerous-tool-use/,
} as const;

// ------------------------------------------------------------------------------------------------ the fixed lists

export interface FilterLists {
  topKeys: readonly string[];
  /** `messages[].role`; a `system` message holds a string or text blocks only. */
  roles: readonly string[];
  /** Block type -> its permitted fields (besides `type` and `cache_control`). */
  blocks: Readonly<Record<string, readonly string[]>>;
  /** Block types only a session with web search may send. */
  webSearchBlocks: readonly string[];
  sourceTypes: readonly string[];
  /** `context_management.edits[]`: edit type -> its permitted fields (besides `type`). */
  contextEdits: Readonly<Record<string, readonly string[]>>;
  thinkingTypes: readonly string[];
  betas: readonly string[];
  webSearchBetas: readonly string[];
  /** Client headers forwarded upstream (exact names); `x-stainless-*` is matched by prefix. */
  headers: readonly string[];
  headerPrefixes: readonly string[];
}

export const LISTS: FilterLists = {
  topKeys: [
    'model',
    'messages',
    'system',
    'max_tokens',
    'temperature',
    'top_p',
    'top_k',
    'stop_sequences',
    'stream',
    'metadata',
    'tools',
    'tool_choice',
    'thinking',
    'context_management',
    'output_config',
    'service_tier',
  ],
  // `system`: Claude Code 2.1.332 sends its environment note as a mid-conversation system message ([A11-L2])
  roles: ['user', 'assistant', 'system'],
  blocks: {
    text: ['text', 'citations'],
    image: ['source'],
    document: ['source', 'title', 'context'],
    tool_use: ['id', 'name', 'input'],
    tool_result: ['tool_use_id', 'content', 'is_error'],
    thinking: ['thinking', 'signature'],
    redacted_thinking: ['data'],
    server_tool_use: ['id', 'name', 'input'],
    web_search_tool_result: ['tool_use_id', 'content'],
  },
  webSearchBlocks: ['server_tool_use', 'web_search_tool_result'],
  sourceTypes: ['base64', 'text'],
  // S10: the context-management edits Claude Code 2.1.332 can send, with their fields
  contextEdits: {
    clear_thinking_20251015: ['keep'],
    clear_tool_uses_20250919: ['trigger', 'keep', 'clear_at_least', 'exclude_tools', 'clear_tool_inputs'],
  },
  thinkingTypes: ['enabled', 'disabled', 'adaptive'],
  betas: [
    // `oauth-2025-04-20` is not here: the route adds it (requiredHeaders) only where the auth mode needs it (review S1)
    'claude-code-20250219',
    'interleaved-thinking-2025-05-14',
    'fine-grained-tool-streaming-2025-05-14',
    'context-management-2025-06-27',
    'prompt-caching-scope-2026-01-05',
    'extended-cache-ttl-2025-04-11',
    'effort-2025-11-24',
    'context-1m-2025-08-07',
    'redact-thinking-2026-02-12',
  ],
  webSearchBetas: ['web-search-2025-03-05'],
  headers: ['accept', 'anthropic-version', 'anthropic-beta', 'user-agent', 'x-app'],
  headerPrefixes: ['x-stainless-'],
};

/** The Bedrock body format's version (`anthropic_version`), the only one the Bedrock route forwards. */
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';

/**
 * GWP-521: how a Bedrock body differs from the Anthropic one (Claude Code's Bedrock client moves `model` and `stream` into the
 * path, adds `anthropic_version` and copies the `anthropic-beta` header into `anthropic_beta`). The betas then live in the
 * body, so neither `anthropic-*` header is forwarded. Everything else is `LISTS`.
 */
export const BEDROCK_DIFF = {
  dropKeys: ['model', 'stream'] as readonly string[],
  addKeys: ['anthropic_version', 'anthropic_beta'] as readonly string[],
  dropHeaders: ['anthropic-version', 'anthropic-beta'] as readonly string[],
} as const;

/** The lists of the Bedrock dialect: `LISTS` (or a test list) with `BEDROCK_DIFF` applied. */
export function bedrockLists(L: FilterLists = LISTS): FilterLists {
  return {
    ...L,
    topKeys: [...L.topKeys.filter((k) => !BEDROCK_DIFF.dropKeys.includes(k)), ...BEDROCK_DIFF.addKeys],
    headers: L.headers.filter((h) => !BEDROCK_DIFF.dropHeaders.includes(h)),
  };
}

/** GWP-522: the Vertex body format's version (`anthropic_version`), the only one the Vertex route forwards. */
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

/**
 * GWP-522: how a Vertex body differs from the Anthropic one: Claude Code's Vertex client moves `model` into the path of a
 * message request and adds `anthropic_version`; `model` stays allowed (the count-tokens body keeps it), `stream` stays in the
 * body and the betas stay in the `anthropic-beta` header. Everything else is `LISTS`.
 */
export const VERTEX_DIFF = {
  addKeys: ['anthropic_version'] as readonly string[],
} as const;

/** The lists of the Vertex dialect: `LISTS` (or a test list) with `VERTEX_DIFF` applied. */
export function vertexLists(L: FilterLists = LISTS): FilterLists {
  return { ...L, topKeys: [...L.topKeys, ...VERTEX_DIFF.addKeys] };
}

// ------------------------------------------------------------------------------------------------ the capture (test hook)

/** What one request used, and why it was refused or what was stripped. Reported only through a constructor test hook. */
export interface ModelCaptureEvent {
  path: string;
  keys: string[];
  blockTypes: string[];
  fields: string[];
  toolTypes: string[];
  betas: { confirmed: string[]; stripped: string[] };
  headers: { forwarded: string[]; dropped: string[] };
  refused?: string;
}

export type ModelCapture = (e: ModelCaptureEvent) => void;

// ------------------------------------------------------------------------------------------------ the filter

export type FilterResult = { body: JsonValue; headers: Record<string, string> } | { refuse: string };

class Refuse extends Error {}

type Obj = { [k: string]: JsonValue };

const isObj = (v: JsonValue | undefined): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof JsonNumber);
const isNum = (v: JsonValue | undefined): v is JsonNumber => v instanceof JsonNumber;
const isStr = (v: JsonValue | undefined): v is string => typeof v === 'string';

const refuse = (why: string): never => {
  throw new Refuse(why);
};

const PRINTABLE = /^[\x20-\x7e]{0,256}$/;
const VERSION = /^\d{4}-\d{2}-\d{2}$/;

const headerValues = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

/**
 * The request filter of the Anthropic model route: `(value, headers) => {body, headers} | {refuse}`. `body` is the checked
 * value itself (forwarded as `strictStringify(body)`); `headers` is the upstream header set built from scratch (S9), before the
 * route's own, dynamic and required headers, which the proxy adds last.
 */
export function anthropicRequestFilter(o: {
  serverTools: ServerTools;
  capture?: ModelCapture;
  /** Test only: a different list, still checked against `NEVER` first. */
  testLists?: FilterLists;
  /**
   * GWP-521: the body format; `'bedrock'` is Claude Code's Bedrock client's (`BEDROCK_DIFF`), GWP-522 `'vertex'` its Vertex
   * client's (`VERTEX_DIFF`). Default `'anthropic'`.
   */
  dialect?: 'anthropic' | 'bedrock' | 'vertex';
}): (value: JsonValue, headers: IncomingHttpHeaders, path?: string) => FilterResult {
  const bedrock = o.dialect === 'bedrock';
  const vertex = o.dialect === 'vertex';
  const L = bedrock
    ? bedrockLists(o.testLists ?? LISTS)
    : vertex
      ? vertexLists(o.testLists ?? LISTS)
      : (o.testLists ?? LISTS);
  // the one body version a dialect that lists `anthropic_version` accepts
  const version = bedrock ? BEDROCK_ANTHROPIC_VERSION : VERTEX_ANTHROPIC_VERSION;
  const web = o.serverTools === 'web_search';
  return (value, headers, path = '') => {
    const ev: ModelCaptureEvent = {
      path,
      keys: [],
      blockTypes: [],
      fields: [],
      toolTypes: [],
      betas: { confirmed: [], stripped: [] },
      headers: { forwarded: [], dropped: [] },
    };
    const note = (list: string[], v: string): void => {
      if (!list.includes(v) && list.length < 500) list.push(v);
    };
    try {
      const out = filterHeaders(headers, L, web, ev, note, bedrock);
      checkBody(value, L, web, ev, note, version);
      const body = bedrock ? bedrockBody(value as Obj, L, web, ev, note) : value;
      o.capture?.(ev);
      return { body, headers: out };
    } catch (err) {
      const why = err instanceof Refuse ? err.message : 'the request could not be checked';
      ev.refused = why;
      try {
        o.capture?.(ev);
      } catch {
        // a test hook never breaks the route
      }
      return { refuse: why };
    }
  };
}

function filterHeaders(
  h: IncomingHttpHeaders,
  L: FilterLists,
  web: boolean,
  ev: ModelCaptureEvent,
  note: (l: string[], v: string) => void,
  bedrock = false,
): Record<string, string> {
  const out: Record<string, string> = { 'content-type': 'application/json' };
  const allowedBetas = new Set([...L.betas, ...(web ? L.webSearchBetas : [])]);
  for (const [name, raw] of Object.entries(h)) {
    const k = name.toLowerCase();
    if (k === 'content-type' || k === 'content-length' || k === 'host' || k === 'accept-encoding') continue;
    if (k === 'anthropic-beta' && !bedrock) {
      const kept: string[] = [];
      for (const part of headerValues(raw).flatMap((v) => v.split(','))) {
        const b = part.trim();
        if (!b) continue;
        if (NEVER.beta.test(b)) refuse(`beta "${b.slice(0, 60)}" is never allowed from a box`);
        if (allowedBetas.has(b)) {
          if (!kept.includes(b)) kept.push(b);
          note(ev.betas.confirmed, b);
        } else note(ev.betas.stripped, b.slice(0, 80));
      }
      if (kept.length) out['anthropic-beta'] = kept.join(',');
      note(ev.headers.forwarded, k);
      continue;
    }
    const listed = L.headers.includes(k) || L.headerPrefixes.some((p) => k.startsWith(p));
    const vals = headerValues(raw);
    if (!listed || vals.length !== 1) {
      note(ev.headers.dropped, k.slice(0, 60));
      continue;
    }
    const v = vals[0] as string;
    if (!PRINTABLE.test(v) || (k === 'anthropic-version' && !VERSION.test(v))) {
      note(ev.headers.dropped, k);
      continue;
    }
    out[k] = v;
    note(ev.headers.forwarded, k);
  }
  return out;
}

function checkBody(
  v: JsonValue,
  L: FilterLists,
  web: boolean,
  ev: ModelCaptureEvent,
  note: (l: string[], v: string) => void,
  version: string = BEDROCK_ANTHROPIC_VERSION,
): void {
  if (!isObj(v)) refuse('the request body is not an object');
  const body = v as Obj;
  const keys = Object.keys(body);
  // NEVER first
  for (const k of keys) if (NEVER.keys.includes(k)) refuse(`"${k}" is never allowed from a box`);
  for (const k of keys) {
    if (!L.topKeys.includes(k)) refuse(`unknown request key "${k.slice(0, 60)}"`);
    note(ev.keys, k);
  }
  const blockCtx = { L, web, ev, note };
  for (const k of keys) {
    const x = body[k];
    switch (k) {
      case 'model':
      case 'service_tier':
        if (!isStr(x)) refuse(`"${k}" must be a string`);
        break;
      case 'max_tokens':
      case 'temperature':
      case 'top_p':
      case 'top_k':
        if (!isNum(x)) refuse(`"${k}" must be a number`);
        break;
      case 'stream':
        if (typeof x !== 'boolean') refuse('"stream" must be a boolean');
        break;
      case 'anthropic_version':
        // only a dialect that lists the key gets here (the Anthropic dialect refuses it as unknown)
        if (x !== version) refuse(`"anthropic_version" must be ${version}`);
        break;
      case 'anthropic_beta':
        if (!Array.isArray(x) || !x.every(isStr)) refuse('"anthropic_beta" must be strings');
        break;
      case 'stop_sequences':
        if (!Array.isArray(x) || !x.every(isStr)) refuse('"stop_sequences" must be strings');
        break;
      case 'metadata':
        exact(x, 'metadata', [], ['user_id']);
        if ((x as Obj).user_id !== undefined && !isStr((x as Obj).user_id)) refuse('metadata.user_id');
        break;
      case 'tool_choice': {
        exact(x, 'tool_choice', ['type'], ['name', 'disable_parallel_tool_use']);
        const t = (x as Obj).type;
        if (!isStr(t) || !['auto', 'any', 'tool', 'none'].includes(t)) refuse('tool_choice.type');
        break;
      }
      case 'thinking': {
        exact(x, 'thinking', ['type'], ['budget_tokens']);
        const t = (x as Obj).type;
        if (!isStr(t) || !L.thinkingTypes.includes(t)) refuse('thinking.type');
        if ((x as Obj).budget_tokens !== undefined && !isNum((x as Obj).budget_tokens))
          refuse('thinking.budget_tokens');
        break;
      }
      case 'output_config': {
        exact(x, 'output_config', [], ['effort']);
        if ((x as Obj).effort !== undefined && !isStr((x as Obj).effort)) refuse('output_config.effort');
        break;
      }
      case 'context_management': {
        exact(x, 'context_management', [], ['edits']);
        const edits = (x as Obj).edits;
        if (edits === undefined) break;
        if (!Array.isArray(edits)) refuse('context_management.edits');
        for (const e of edits as JsonValue[]) {
          if (!isObj(e) || !isStr(e.type)) refuse('context_management edit');
          const t = (e as Obj).type as string;
          const fields = L.contextEdits[t];
          if (!fields) refuse(`unknown context_management edit "${t.slice(0, 60)}"`);
          for (const f of Object.keys(e as Obj))
            if (f !== 'type' && !(fields as readonly string[]).includes(f))
              refuse(`unknown field "${f.slice(0, 40)}" in context_management edit ${t}`);
          note(ev.fields, `context_management.${t}`);
        }
        break;
      }
      case 'system':
        if (isStr(x)) break;
        if (!Array.isArray(x)) refuse('"system" must be a string or text blocks');
        for (const b of x as JsonValue[]) {
          if (!isObj(b) || b.type !== 'text') refuse('"system" holds only text blocks');
          checkBlock(b, blockCtx);
        }
        break;
      case 'messages':
        if (!Array.isArray(x)) refuse('"messages" must be an array');
        for (const m of x as JsonValue[]) {
          exact(m, 'message', ['role', 'content'], []);
          const mm = m as Obj;
          if (!isStr(mm.role) || !L.roles.includes(mm.role)) refuse('message.role');
          note(ev.fields, `message.role.${mm.role as string}`);
          if (isStr(mm.content)) continue;
          if (!Array.isArray(mm.content)) refuse('message.content');
          for (const b of mm.content as JsonValue[]) {
            if (mm.role === 'system' && !(isObj(b) && b.type === 'text'))
              refuse('a system message holds only text blocks');
            checkBlock(b, blockCtx);
          }
        }
        break;
      case 'tools':
        if (!Array.isArray(x)) refuse('"tools" must be an array');
        for (const t of x as JsonValue[]) checkTool(t, blockCtx);
        break;
    }
  }
}

/**
 * GWP-521: the Bedrock body to forward: `anthropic_version` required, `anthropic_beta` filtered by the header's beta rule
 * (never: refused; listed: kept; anything else: stripped), dropped when nothing is left. A new object; `v` is not changed.
 */
function bedrockBody(
  v: Obj,
  L: FilterLists,
  web: boolean,
  ev: ModelCaptureEvent,
  note: (l: string[], v: string) => void,
): JsonValue {
  if (v.anthropic_version === undefined) refuse('"anthropic_version" is missing');
  const out: Obj = { ...v };
  delete out.anthropic_beta;
  if (v.anthropic_beta === undefined) return out;
  const allowed = new Set([...L.betas, ...(web ? L.webSearchBetas : [])]);
  const kept: string[] = [];
  for (const raw of v.anthropic_beta as string[]) {
    const b = raw.trim();
    if (!b) continue;
    if (NEVER.beta.test(b)) refuse(`beta "${b.slice(0, 60)}" is never allowed from a box`);
    if (allowed.has(b)) {
      if (!kept.includes(b)) kept.push(b);
      note(ev.betas.confirmed, b);
    } else note(ev.betas.stripped, b.slice(0, 80));
  }
  if (kept.length) out.anthropic_beta = kept;
  return out;
}

function exact(x: JsonValue | undefined, what: string, required: string[], optional: string[]): void {
  if (!isObj(x)) refuse(`"${what}" must be an object`);
  const o = x as Obj;
  for (const r of required) if (o[r] === undefined) refuse(`${what}.${r} is missing`);
  for (const k of Object.keys(o))
    if (!required.includes(k) && !optional.includes(k))
      refuse(`unknown field "${k.slice(0, 40)}" in ${what}`);
}

interface Ctx {
  L: FilterLists;
  web: boolean;
  ev: ModelCaptureEvent;
  note: (l: string[], v: string) => void;
}

function checkCacheControl(c: JsonValue | undefined): void {
  if (c === undefined) return;
  exact(c, 'cache_control', ['type'], ['ttl']);
  const o = c as Obj;
  if (o.type !== 'ephemeral') refuse('cache_control.type');
  if (o.ttl !== undefined && !isStr(o.ttl)) refuse('cache_control.ttl');
}

function checkSource(s: JsonValue | undefined, L: FilterLists): void {
  if (!isObj(s) || !isStr(s.type)) refuse('a block source must be an object with a type');
  const t = (s as Obj).type as string;
  if (NEVER.sources.includes(t)) refuse(`source "${t}" is never allowed from a box`);
  if (!L.sourceTypes.includes(t)) refuse(`unknown source type "${t.slice(0, 40)}"`);
  exact(s, `source ${t}`, ['type', 'media_type', 'data'], []);
  if (!isStr((s as Obj).media_type) || !isStr((s as Obj).data))
    refuse('source media_type and data are strings');
}

function checkBlock(b: JsonValue, c: Ctx, inToolResult = false): void {
  if (!isObj(b) || !isStr(b.type)) refuse('a content block must be an object with a type');
  const t = (b as Obj).type as string;
  if (NEVER.blockType(t)) refuse(`block "${t.slice(0, 60)}" is never allowed from a box`);
  const fields = c.L.blocks[t];
  if (!fields) refuse(`unknown block type "${t.slice(0, 60)}"`);
  if (c.L.webSearchBlocks.includes(t) && !c.web)
    refuse(`block "${t}" needs web search, which this session has not`);
  if (inToolResult && t !== 'text' && t !== 'image')
    refuse(`a tool_result holds only text and image, not "${t}"`);
  c.note(c.ev.blockTypes, t);
  const o = b as Obj;
  for (const k of Object.keys(o)) {
    if (k === 'type') continue;
    if (k === 'cache_control') {
      checkCacheControl(o.cache_control);
      c.note(c.ev.fields, `${t}.cache_control`);
      continue;
    }
    if (!(fields as readonly string[]).includes(k))
      refuse(`unknown field "${k.slice(0, 40)}" in a ${t} block`);
    c.note(c.ev.fields, `${t}.${k}`);
  }
  switch (t) {
    case 'text':
      if (!isStr(o.text)) refuse('text.text');
      if (o.citations !== undefined) {
        if (!c.web) refuse('citations need web search, which this session has not');
        if (!Array.isArray(o.citations) || !o.citations.every(isObj)) refuse('text.citations');
      }
      break;
    case 'image':
      checkSource(o.source, c.L);
      break;
    case 'document':
      checkSource(o.source, c.L);
      if (o.title !== undefined && !isStr(o.title)) refuse('document.title');
      if (o.context !== undefined && !isStr(o.context)) refuse('document.context');
      break;
    case 'tool_use':
      if (!isStr(o.id) || !isStr(o.name) || !isObj(o.input))
        refuse('tool_use needs id, name and an input object');
      break;
    case 'server_tool_use':
      if (!isStr(o.id) || o.name !== 'web_search' || !isObj(o.input))
        refuse('server_tool_use is web_search only');
      break;
    case 'tool_result':
      if (!isStr(o.tool_use_id)) refuse('tool_result.tool_use_id');
      if (o.is_error !== undefined && typeof o.is_error !== 'boolean') refuse('tool_result.is_error');
      if (o.content !== undefined && !isStr(o.content)) {
        if (!Array.isArray(o.content)) refuse('tool_result.content');
        for (const x of o.content as JsonValue[]) checkBlock(x, c, true);
      }
      break;
    case 'web_search_tool_result':
      if (!isStr(o.tool_use_id)) refuse('web_search_tool_result.tool_use_id');
      break;
    case 'thinking':
      if (!isStr(o.thinking) || !isStr(o.signature)) refuse('thinking needs thinking and signature');
      break;
    case 'redacted_thinking':
      if (!isStr(o.data)) refuse('redacted_thinking.data');
      break;
  }
}

/** Every `$ref` in a schema points inside it (`#...`): never a URL a validator could fetch. Iterative. */
function checkRefs(schema: JsonValue): void {
  const stack: JsonValue[] = [schema];
  while (stack.length) {
    const v = stack.pop() as JsonValue;
    if (Array.isArray(v)) stack.push(...v);
    else if (isObj(v))
      for (const [k, x] of Object.entries(v)) {
        if (k === '$ref' && !(isStr(x) && x.startsWith('#')))
          refuse('a schema $ref must point inside the schema');
        stack.push(x);
      }
  }
}

function checkTool(t: JsonValue, c: Ctx): void {
  if (!isObj(t)) refuse('a tool must be an object');
  const o = t as Obj;
  const type = o.type;
  if (type !== undefined && !isStr(type)) refuse('tool.type');
  if (isStr(type) && NEVER.toolType(type))
    refuse(`tool type "${type.slice(0, 60)}" is never allowed from a box`);
  if (type === undefined || type === 'custom') {
    exact(o, 'tool', ['name', 'input_schema'], ['description', 'type', 'cache_control']);
    if (!isStr(o.name)) refuse('tool.name');
    if (o.description !== undefined && !isStr(o.description)) refuse('tool.description');
    if (!isObj(o.input_schema)) refuse('tool.input_schema');
    checkRefs(o.input_schema as JsonValue);
    checkCacheControl(o.cache_control);
    c.note(c.ev.toolTypes, 'custom');
    return;
  }
  if (/^web_search_\d{8}$/.test(type as string)) {
    if (!c.web) refuse('web search is not allowed in this session');
    exact(
      o,
      'web_search tool',
      ['type', 'name'],
      ['max_uses', 'allowed_domains', 'blocked_domains', 'user_location', 'cache_control'],
    );
    if (o.name !== 'web_search') refuse('the web search tool is named web_search');
    checkCacheControl(o.cache_control);
    c.note(c.ev.toolTypes, type as string);
    return;
  }
  refuse(`unknown tool type "${String(type).slice(0, 60)}"`);
}

/** B6 test: every allowlist entry that the never-list matches (must be empty). */
export function listsAgainstNever(L: FilterLists = LISTS): string[] {
  const hits: string[] = [];
  for (const k of L.topKeys) if (NEVER.keys.includes(k)) hits.push(`key ${k}`);
  for (const b of [...Object.keys(L.blocks), ...L.webSearchBlocks])
    if (NEVER.blockType(b)) hits.push(`block ${b}`);
  for (const s of L.sourceTypes) if (NEVER.sources.includes(s)) hits.push(`source ${s}`);
  for (const b of [...L.betas, ...L.webSearchBetas]) if (NEVER.beta.test(b)) hits.push(`beta ${b}`);
  for (const e of Object.keys(L.contextEdits)) if (NEVER.beta.test(e)) hits.push(`edit ${e}`);
  for (const k of BEDROCK_DIFF.addKeys) if (NEVER.keys.includes(k)) hits.push(`bedrock key ${k}`);
  for (const k of VERTEX_DIFF.addKeys) if (NEVER.keys.includes(k)) hits.push(`vertex key ${k}`);
  return hits;
}

// ------------------------------------------------------------------------------------------------ GWP-564: provider dialects

/** GWP-564: the other model API formats opencode's providers speak (the Anthropic one is `anthropicRequestFilter`'s). */
export type ProviderDialect = 'openai-responses' | 'openai-chat' | 'gemini';

/**
 * GWP-564: what a box may never send on a provider route, checked before the lists: server-side tools, stored or remote
 * state, and inputs that make the vendor fetch something (an MCP server, a URL, a stored file).
 */
export const PROVIDER_NEVER = {
  keys: {
    'openai-responses': ['background', 'conversation', 'previous_response_id', 'prompt'],
    'openai-chat': ['web_search_options', 'audio', 'prediction'],
    gemini: ['cachedContent'],
  } as Readonly<Record<ProviderDialect, readonly string[]>>,
  /** Any tool type but a plain function (OpenAI). */
  toolType: (t: string): boolean =>
    /^(mcp|web_search|file_search|code_interpreter|image_generation|computer_use|local_shell|custom|apply_patch)/.test(
      t,
    ),
  /** Gemini tool entries other than function declarations. */
  geminiTools: [
    'googleSearch',
    'googleSearchRetrieval',
    'urlContext',
    'codeExecution',
    'retrieval',
    'computerUse',
    'fileSearch',
    'googleMaps',
    'enterpriseWebSearch',
  ] as readonly string[],
  /** Content fields that point the vendor at something outside the request. */
  fields: ['file_id', 'file_url', 'fileData', 'fileUri', 'server_url', 'connector_id'] as readonly string[],
  /** Input item and part types (OpenAI) that carry files, server tools or stored items. */
  partType: (t: string): boolean =>
    /^(input_file|file|mcp_|web_search_call|file_search_call|code_interpreter_call|image_generation_call|computer_call|local_shell_call|item_reference)/.test(
      t,
    ),
} as const;

/**
 * GWP-576: request keys a CLI always sends that the vendor does not need: each must be an object, and it is removed before
 * the request goes upstream (never forwarded, so the lists stay as they are). Codex sends `client_metadata` on every
 * Responses request.
 */
export const PROVIDER_DROPPED: Readonly<Record<ProviderDialect, readonly string[]>> = {
  'openai-responses': ['client_metadata'],
  'openai-chat': [],
  gemini: [],
};

export interface ProviderLists {
  topKeys: readonly string[];
  roles: readonly string[];
  /** OpenAI: content part type -> its permitted fields (besides `type`); Gemini: the permitted part fields. */
  parts: Readonly<Record<string, readonly string[]>>;
  /** Responses: input item type -> its permitted fields (besides `type`). */
  items: Readonly<Record<string, readonly string[]>>;
  headers: readonly string[];
  headerPrefixes: readonly string[];
}

/** GWP-564 (B6): the fixed lists of each provider dialect, from the request code of opencode 1.19.4's AI SDK providers. */
export const PROVIDER_LISTS: Readonly<Record<ProviderDialect, ProviderLists>> = {
  'openai-responses': {
    topKeys: [
      'model',
      'input',
      'instructions',
      'max_output_tokens',
      'temperature',
      'top_p',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'stream',
      'store',
      'include',
      'reasoning',
      'text',
      'prompt_cache_key',
      'service_tier',
      'user',
      'safety_identifier',
      'truncation',
      'metadata',
    ],
    roles: ['system', 'developer', 'user', 'assistant'],
    parts: {
      input_text: ['text'],
      output_text: ['text', 'annotations', 'logprobs'],
      input_image: ['image_url', 'detail'],
      refusal: ['refusal'],
    },
    items: {
      message: ['role', 'content', 'id', 'status'],
      function_call: ['call_id', 'name', 'arguments', 'id', 'status'],
      function_call_output: ['call_id', 'output', 'id', 'status'],
      reasoning: ['id', 'summary', 'encrypted_content', 'content', 'status'],
    },
    headers: ['accept', 'user-agent', 'openai-beta'],
    headerPrefixes: ['x-stainless-'],
  },
  'openai-chat': {
    topKeys: [
      'model',
      'messages',
      'max_tokens',
      'max_completion_tokens',
      'temperature',
      'top_p',
      'frequency_penalty',
      'presence_penalty',
      'seed',
      'stop',
      'stream',
      'stream_options',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'response_format',
      'reasoning_effort',
      'user',
    ],
    roles: ['system', 'developer', 'user', 'assistant', 'tool'],
    parts: { text: ['text'], image_url: ['image_url'] },
    items: {},
    headers: ['accept', 'user-agent'],
    headerPrefixes: ['x-stainless-'],
  },
  gemini: {
    topKeys: ['contents', 'systemInstruction', 'generationConfig', 'tools', 'toolConfig', 'safetySettings'],
    roles: ['user', 'model'],
    parts: {
      gemini: ['text', 'inlineData', 'functionCall', 'functionResponse', 'thought', 'thoughtSignature'],
    },
    items: {},
    headers: ['accept', 'user-agent', 'x-goog-api-client'],
    headerPrefixes: [],
  },
};

/**
 * GWP-564: the request filter of an opencode provider route, the same contract as `anthropicRequestFilter`: an allowlist
 * (`PROVIDER_LISTS`) with `PROVIDER_NEVER` checked first, function tools only, image parts only as inline `data:`, and the
 * upstream headers built from scratch (the route adds the key).
 */
export function providerRequestFilter(o: {
  dialect: ProviderDialect;
  capture?: ModelCapture;
  /** Test only: a different list, still checked against `PROVIDER_NEVER` first. */
  testLists?: ProviderLists;
  /**
   * GWP-622: `codex` is the Codex DevOps route's profile of the Responses dialect: Codex's `additional_tools` item, its `exec`
   * custom tool and the Lite header, with every tool name checked against the allow list. Absent: nothing changes.
   */
  profile?: 'codex';
  /** GWP-622: the Codex response gate's latch; once it is set, every request on the route is refused. */
  latch?: CodexLatch;
}): (value: JsonValue, headers: IncomingHttpHeaders, path?: string) => FilterResult {
  const base = o.testLists ?? PROVIDER_LISTS[o.dialect];
  const codex = o.profile === 'codex' && o.dialect === 'openai-responses';
  const L: ProviderLists = codex
    ? {
        ...base,
        items: { ...base.items, ...CODEX_PROFILE_ITEMS },
        headers: [...base.headers, CODEX_LITE_HEADER],
      }
    : base;
  return (value, headers, path = '') => {
    const ev: ModelCaptureEvent = {
      path,
      keys: [],
      blockTypes: [],
      fields: [],
      toolTypes: [],
      betas: { confirmed: [], stripped: [] },
      headers: { forwarded: [], dropped: [] },
    };
    const note = (list: string[], v: string): void => {
      if (!list.includes(v) && list.length < 500) list.push(v);
    };
    try {
      const out: Record<string, string> = { 'content-type': 'application/json' };
      for (const [name, raw] of Object.entries(headers)) {
        const k = name.toLowerCase();
        if (k === 'content-type' || k === 'content-length' || k === 'host' || k === 'accept-encoding')
          continue;
        const vals = headerValues(raw);
        const listed = L.headers.includes(k) || L.headerPrefixes.some((p) => k.startsWith(p));
        // the Lite header is forwarded only with the value `true`
        if (
          !listed ||
          (k === CODEX_LITE_HEADER && vals[0] !== 'true') ||
          vals.length !== 1 ||
          !PRINTABLE.test(vals[0] as string)
        ) {
          note(ev.headers.dropped, k.slice(0, 60));
          continue;
        }
        out[k] = vals[0] as string;
        note(ev.headers.forwarded, k);
      }
      if (o.latch?.reason) refuse(o.latch.reason);
      if (!isObj(value)) refuse('the request body is not an object');
      let body = value as Obj;
      for (const k of Object.keys(body))
        if (PROVIDER_NEVER.keys[o.dialect].includes(k)) refuse(`"${k}" is never allowed from a box`);
      const dropped = PROVIDER_DROPPED[o.dialect].filter((k) => k in body);
      if (dropped.length) {
        const rest: Obj = {};
        for (const [k, v] of Object.entries(body)) {
          if (!dropped.includes(k)) rest[k] = v;
          else if (!isObj(v)) refuse(`"${k}" must be an object`);
          else note(ev.headers.dropped, `body:${k}`);
        }
        body = rest;
      }
      let sanitized = false;
      if (codex) {
        body = codexSanitize(body);
        sanitized = true;
      }
      const keys = Object.keys(body);
      for (const k of keys) {
        if (!L.topKeys.includes(k)) refuse(`unknown request key "${k.slice(0, 60)}"`);
        note(ev.keys, k);
      }
      const c: PCtx = { L, ev, note, codex };
      if (o.dialect === 'openai-responses') checkResponses(body, c);
      else if (o.dialect === 'openai-chat') checkChat(body, c);
      else checkGemini(body, c);
      o.capture?.(ev);
      return { body: dropped.length || sanitized ? (body as JsonValue) : value, headers: out };
    } catch (err) {
      const why = err instanceof Refuse ? err.message : 'the request could not be checked';
      ev.refused = why;
      try {
        o.capture?.(ev);
      } catch {
        // a test hook never breaks the route
      }
      return { refuse: why };
    }
  };
}

interface PCtx {
  L: ProviderLists;
  ev: ModelCaptureEvent;
  note: (l: string[], v: string) => void;
  /** GWP-622: the Codex DevOps profile of the Responses dialect. */
  codex?: boolean;
}

/** GWP-622: the header Codex sends for Responses Lite models (forwarded only as `true`, only under the Codex profile). */
const CODEX_LITE_HEADER = 'x-openai-internal-codex-responses-lite';

/** GWP-622: the input items the Codex profile adds to the Responses list. */
const CODEX_PROFILE_ITEMS: Readonly<Record<string, readonly string[]>> = {
  additional_tools: ['role', 'tools', 'id'],
  function_call: ['call_id', 'name', 'arguments', 'id', 'status', 'namespace'],
  custom_tool_call: ['call_id', 'name', 'input', 'id', 'status'],
  custom_tool_call_output: ['call_id', 'output', 'id', 'status'],
};

/**
 * GWP-622: one tool entry of a Codex request (top-level `tools` or inside `additional_tools`): the custom `exec` tool, or a
 * function tool whose name is on the allow list. Anything else (another custom tool, `web_search`, `mcp`, a namespace, an
 * unlisted function) is refused with its name.
 */
function checkCodexTool(t: JsonValue, c: PCtx, nested = false): void {
  if (!isObj(t) || !isStr(t.type)) refuse('a tool must be an object with a type');
  const o = t as Obj;
  const type = o.type as string;
  const name = isStr(o.name) ? o.name.slice(0, 60) : '';
  if (type === 'namespace' && !nested) {
    // the Codex form: tools grouped in a namespace; every tool in it is checked like a top-level one
    exact(o, 'namespace', ['type', 'name', 'tools'], ['description']);
    if (!isStr(o.name)) refuse('namespace.name');
    // GWP-650: only the `functions` namespace is the runner's tool set (the sanitize step drops every other one)
    if (o.name !== 'functions') refuse(`namespace "${name}" is not allowed from a DevOps box`);
    if (o.description !== undefined && !isStr(o.description)) refuse('namespace.description');
    if (!Array.isArray(o.tools)) refuse('namespace.tools must be an array');
    for (const inner of o.tools as JsonValue[]) checkCodexTool(inner, c, true);
    return;
  }
  if (type === 'custom') {
    if (name !== 'exec') refuse(`custom tool "${name}" is not allowed from a DevOps box`);
    exact(o, 'tool', ['type', 'name'], ['description', 'format']);
    if (o.description !== undefined && !isStr(o.description)) refuse('tool.description');
    if (o.format !== undefined) {
      exact(o.format, 'tool.format', ['type'], ['syntax', 'definition']);
      const f = o.format as Obj;
      if (f.type !== 'text' && f.type !== 'grammar') refuse('tool.format.type');
      for (const k of ['syntax', 'definition'])
        if (f[k] !== undefined && !isStr(f[k])) refuse(`tool.format.${k}`);
    }
    c.note(c.ev.toolTypes, 'custom');
    return;
  }
  if (type !== 'function' || !CODEX_DECLARED_TOOLS.includes(name))
    refuse(
      `tool "${name || type.slice(0, 60)}" (${type.slice(0, 40)}) is not on the Codex DevOps allow list`,
    );
  checkFunctionTool(t, c, false);
}

/** The one field of a Codex input item the vendor does not need (an internal passthrough): removed, never forwarded. */
const CODEX_DROPPED_MESSAGE_KEY = 'internal_chat_message_metadata_passthrough';

/**
 * GWP-622: a function tool whose name is not on the allow list is removed from the request (never offered to the model), so
 * the model cannot pick it; if it calls one anyway the response gate refuses the call. Any other tool type that is not the
 * allowed custom `exec` is left in place, so the checks refuse the request with its name. GWP-650: a top-level namespace other
 * than `functions` is dropped whole, whatever it holds.
 */
function stripTools(tools: JsonValue[], nested: boolean): JsonValue[] {
  const out: JsonValue[] = [];
  for (const t of tools) {
    if (!isObj(t) || !isStr(t.type)) {
      out.push(t);
      continue;
    }
    if (t.type === 'namespace' && !nested && t.name !== 'functions') continue;
    if (t.type === 'namespace' && !nested && Array.isArray(t.tools)) {
      // the `functions` namespace: function tools off the allow list removed, other types stay so the checks refuse them
      const kept = stripTools(t.tools as JsonValue[], true);
      if (kept.length) out.push({ ...(t as Obj), tools: kept } as JsonValue);
    } else if (t.type === 'function' && !(isStr(t.name) && CODEX_DECLARED_TOOLS.includes(t.name))) continue;
    else out.push(t);
  }
  return out;
}

/**
 * GWP-622: what the Codex profile removes before the checks: function tools off the allow list (see `stripTools`), the
 * `stream_options` object (Codex 0.180 sends it; the route sets nothing from it), and the internal passthrough key of every
 * input item (messages, tool calls and tool outputs). The result is what goes upstream. Everything left is checked.
 */
function codexSanitize(body: Obj): Obj {
  const out: Obj = { ...body };
  if ('stream_options' in out) {
    if (!isObj(out.stream_options)) refuse('"stream_options" must be an object');
    delete out.stream_options;
  }
  if (Array.isArray(out.tools)) out.tools = stripTools(out.tools as JsonValue[], false);
  if (Array.isArray(out.input))
    out.input = (out.input as JsonValue[]).map((it) => {
      if (!isObj(it)) return it;
      // Codex puts the internal passthrough key on every history item (messages, tool calls and their outputs)
      let item: Obj = it as Obj;
      if (CODEX_DROPPED_MESSAGE_KEY in item) {
        const { [CODEX_DROPPED_MESSAGE_KEY]: _dropped, ...rest } = item;
        item = rest;
      }
      if (item.type === 'additional_tools' && Array.isArray(item.tools))
        return { ...item, tools: stripTools(item.tools as JsonValue[], false) } as JsonValue;
      return item as JsonValue;
    });
  return out;
}

/**
 * GWP-650: the function tools a Codex request offered upstream (the body as sent, after the filter): `functions/<name>` for a
 * function tool in the `functions` namespace (top-level `tools` or an `additional_tools` item), `/<name>` for a function tool
 * outside any namespace. The response gate lets a `function_call` through only when it matches one of them.
 */
export function codexDeclaredFunctions(sent: JsonValue): ReadonlySet<string> {
  const keys = new Set<string>();
  const add = (tools: JsonValue): void => {
    if (!Array.isArray(tools)) return;
    for (const t of tools) {
      if (!isObj(t)) continue;
      if (t.type === 'function' && isStr(t.name)) keys.add(`/${t.name}`);
      else if (t.type === 'namespace' && t.name === 'functions' && Array.isArray(t.tools))
        for (const x of t.tools)
          if (isObj(x) && x.type === 'function' && isStr(x.name)) keys.add(`functions/${x.name}`);
    }
  };
  if (!isObj(sent)) return keys;
  add(sent.tools as JsonValue);
  if (Array.isArray(sent.input))
    for (const it of sent.input) if (isObj(it) && it.type === 'additional_tools') add(it.tools as JsonValue);
  return keys;
}

/** GWP-657: the client headers the aom-only Codex route never forwards. */
const AOM_ONLY_DROPPED_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'accept-encoding',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
]);

/**
 * GWP-657: the request side of a Codex session that may only run aom: the body unchanged (the proxy has already parsed it
 * strictly), the client's headers minus credentials, cookies, hop-by-hop headers and accept-encoding (the response gate reads
 * identity-encoded event streams only). It checks no tool: its only purpose is to put the route's response gate
 * (`codexResponseGate` in `aom-only` mode) in front of the model's answer.
 */
export function codexAomOnlyRequestFilter(): (
  value: JsonValue,
  headers: IncomingHttpHeaders,
) => FilterResult {
  return (value, headers) => {
    const out: Record<string, string> = { 'content-type': 'application/json' };
    for (const [name, raw] of Object.entries(headers)) {
      const k = name.toLowerCase();
      if (AOM_ONLY_DROPPED_HEADERS.has(k) || k.startsWith('proxy-')) continue;
      const vals = headerValues(raw);
      if (vals.length !== 1 || !PRINTABLE.test(vals[0] as string)) continue;
      out[k] = vals[0] as string;
    }
    return { body: value, headers: out };
  };
}

/** No field of `o` points the vendor at something outside the request. */
function noNeverFields(o: Obj, what: string): void {
  for (const k of Object.keys(o))
    if (PROVIDER_NEVER.fields.includes(k)) refuse(`"${k}" in ${what} is never allowed from a box`);
}

/** An image the vendor gets inline only, never by a URL it would fetch. */
function inlineImage(url: JsonValue | undefined, what: string): void {
  if (!isStr(url) || !url.startsWith('data:')) refuse(`${what} must be an inline data: URL`);
}

/** An OpenAI content part (Responses or chat). */
function checkPart(p: JsonValue, c: PCtx): void {
  if (!isObj(p) || !isStr(p.type)) refuse('a content part must be an object with a type');
  const o = p as Obj;
  const t = o.type as string;
  noNeverFields(o, `a ${t.slice(0, 40)} part`);
  if (PROVIDER_NEVER.partType(t)) refuse(`part "${t.slice(0, 60)}" is never allowed from a box`);
  const fields = c.L.parts[t];
  if (!fields) refuse(`unknown part type "${t.slice(0, 60)}"`);
  for (const k of Object.keys(o))
    if (k !== 'type' && !(fields as readonly string[]).includes(k))
      refuse(`unknown field "${k.slice(0, 40)}" in a ${t} part`);
  c.note(c.ev.blockTypes, t);
  if (t === 'input_image') inlineImage(o.image_url, 'input_image.image_url');
  if (t === 'image_url') {
    exact(o.image_url, 'image_url', ['url'], ['detail']);
    inlineImage((o.image_url as Obj).url, 'image_url.url');
  }
  if ((t === 'input_text' || t === 'output_text' || t === 'text') && !isStr(o.text)) refuse(`${t}.text`);
}

function checkContent(x: JsonValue | undefined, c: PCtx, what: string): void {
  if (x === undefined || x === null || isStr(x)) return;
  if (!Array.isArray(x)) refuse(`${what} must be a string or parts`);
  for (const p of x as JsonValue[]) checkPart(p, c);
}

/** A JSON-schema tool parameter object whose `$ref`s stay inside it. */
function checkSchema(s: JsonValue | undefined, what: string): void {
  if (s === undefined) return;
  if (!isObj(s)) refuse(`${what} must be an object`);
  checkRefs(s as JsonValue);
}

function checkFunctionTool(t: JsonValue, c: PCtx, chat: boolean): void {
  if (!isObj(t) || !isStr(t.type)) refuse('a tool must be an object with a type');
  const type = (t as Obj).type as string;
  if (PROVIDER_NEVER.toolType(type)) refuse(`tool type "${type.slice(0, 60)}" is never allowed from a box`);
  if (type !== 'function') refuse(`unknown tool type "${type.slice(0, 60)}"`);
  const f = chat ? (t as Obj).function : t;
  if (chat) exact(t, 'tool', ['type', 'function'], []);
  exact(f, chat ? 'tool.function' : 'tool', chat ? ['name'] : ['type', 'name'], [
    'description',
    'parameters',
    'strict',
  ]);
  const fo = f as Obj;
  if (!isStr(fo.name)) refuse('tool.name');
  if (fo.description !== undefined && !isStr(fo.description)) refuse('tool.description');
  checkSchema(fo.parameters, 'tool.parameters');
  c.note(c.ev.toolTypes, 'function');
}

function checkToolChoice(x: JsonValue | undefined): void {
  if (x === undefined || isStr(x)) {
    if (isStr(x) && !['auto', 'none', 'required'].includes(x)) refuse('tool_choice');
    return;
  }
  if (!isObj(x) || (x as Obj).type !== 'function') refuse('tool_choice names a function only');
}

function checkResponses(b: Obj, c: PCtx): void {
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools)) refuse('"tools" must be an array');
    for (const t of b.tools as JsonValue[]) {
      if (c.codex) checkCodexTool(t, c);
      else checkFunctionTool(t, c, false);
    }
  }
  checkToolChoice(b.tool_choice);
  if (b.instructions !== undefined && !isStr(b.instructions)) refuse('"instructions" must be a string');
  if (b.include !== undefined && !(Array.isArray(b.include) && b.include.every(isStr)))
    refuse('"include" must be strings');
  const input = b.input;
  if (input === undefined || isStr(input)) return;
  if (!Array.isArray(input)) refuse('"input" must be a string or items');
  for (const it of input as JsonValue[]) {
    if (!isObj(it)) refuse('an input item must be an object');
    const o = it as Obj;
    noNeverFields(o, 'an input item');
    const t = isStr(o.type) ? o.type : isStr(o.role) ? 'message' : '';
    if (PROVIDER_NEVER.partType(t)) refuse(`input item "${t.slice(0, 60)}" is never allowed from a box`);
    const fields = c.L.items[t];
    if (!fields) refuse(`unknown input item "${t.slice(0, 60)}"`);
    for (const k of Object.keys(o))
      if (k !== 'type' && !(fields as readonly string[]).includes(k))
        refuse(`unknown field "${k.slice(0, 40)}" in a ${t} item`);
    c.note(c.ev.fields, `input.${t}`);
    if (t === 'message') {
      if (!isStr(o.role) || !c.L.roles.includes(o.role)) refuse('message.role');
      checkContent(o.content, c, 'message.content');
    }
    if (t === 'function_call' && (!isStr(o.name) || !isStr(o.arguments) || !isStr(o.call_id)))
      refuse('function_call needs call_id, name and arguments');
    if (c.codex) checkCodexItem(t, o, c);
    if (t === 'function_call_output') {
      if (!isStr(o.call_id)) refuse('function_call_output.call_id');
      checkContent(o.output, c, 'function_call_output.output');
    }
  }
}

/** GWP-622: the Codex-only input items, and the tool names its history may carry. */
function checkCodexItem(t: string, o: Obj, c: PCtx): void {
  if (t === 'additional_tools') {
    if (o.role !== 'developer') refuse('additional_tools.role must be developer');
    if (!Array.isArray(o.tools)) refuse('additional_tools.tools must be an array');
    for (const tool of o.tools as JsonValue[]) checkCodexTool(tool, c);
  } else if (t === 'custom_tool_call') {
    if (o.name !== 'exec' || !isStr(o.input) || !isStr(o.call_id))
      refuse('custom_tool_call must be an exec call with a call_id and a script');
  } else if (t === 'custom_tool_call_output') {
    if (!isStr(o.call_id)) refuse('custom_tool_call_output.call_id');
    checkContent(o.output, c, 'custom_tool_call_output.output');
  } else if (t === 'function_call') {
    if (o.namespace !== undefined && o.namespace !== 'functions')
      refuse('function_call.namespace must be functions');
    if (!CODEX_DECLARED_TOOLS.includes(o.name as string))
      refuse(`function_call "${String(o.name).slice(0, 60)}" is not on the Codex DevOps allow list`);
  }
}

function checkChat(b: Obj, c: PCtx): void {
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools)) refuse('"tools" must be an array');
    for (const t of b.tools as JsonValue[]) checkFunctionTool(t, c, true);
  }
  checkToolChoice(b.tool_choice);
  if (!Array.isArray(b.messages)) refuse('"messages" must be an array');
  for (const m of b.messages as JsonValue[]) {
    exact(m, 'message', ['role'], ['content', 'name', 'tool_calls', 'tool_call_id', 'reasoning_content']);
    const mm = m as Obj;
    if (!isStr(mm.role) || !c.L.roles.includes(mm.role)) refuse('message.role');
    c.note(c.ev.fields, `message.role.${mm.role as string}`);
    checkContent(mm.content, c, 'message.content');
    if (mm.tool_calls !== undefined) {
      if (!Array.isArray(mm.tool_calls)) refuse('message.tool_calls');
      for (const t of mm.tool_calls as JsonValue[]) {
        exact(t, 'tool_call', ['id', 'type', 'function'], []);
        if ((t as Obj).type !== 'function') refuse('tool_call.type');
        exact((t as Obj).function, 'tool_call.function', ['name', 'arguments'], []);
      }
    }
  }
}

function checkGeminiParts(x: JsonValue | undefined, c: PCtx, what: string): void {
  if (!Array.isArray(x)) refuse(`${what} must be parts`);
  const fields = c.L.parts.gemini as readonly string[];
  for (const p of x as JsonValue[]) {
    if (!isObj(p)) refuse('a part must be an object');
    const o = p as Obj;
    noNeverFields(o, 'a part');
    for (const k of Object.keys(o)) {
      if (!fields.includes(k)) refuse(`unknown part field "${k.slice(0, 40)}"`);
      c.note(c.ev.blockTypes, k);
    }
    if (o.text !== undefined && !isStr(o.text)) refuse('part.text');
    if (o.inlineData !== undefined) exact(o.inlineData, 'inlineData', ['mimeType', 'data'], []);
    if (o.functionCall !== undefined) exact(o.functionCall, 'functionCall', ['name'], ['args', 'id']);
    if (o.functionResponse !== undefined)
      exact(o.functionResponse, 'functionResponse', ['name', 'response'], ['id']);
  }
}

function checkGemini(b: Obj, c: PCtx): void {
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools)) refuse('"tools" must be an array');
    for (const t of b.tools as JsonValue[]) {
      if (!isObj(t)) refuse('a tool must be an object');
      for (const k of Object.keys(t as Obj))
        if (PROVIDER_NEVER.geminiTools.includes(k)) refuse(`tool "${k}" is never allowed from a box`);
      exact(t, 'tool', ['functionDeclarations'], []);
      const decls = (t as Obj).functionDeclarations;
      if (!Array.isArray(decls)) refuse('tool.functionDeclarations');
      for (const d of decls as JsonValue[]) {
        exact(d, 'functionDeclaration', ['name'], ['description', 'parameters', 'parametersJsonSchema']);
        checkSchema((d as Obj).parameters, 'functionDeclaration.parameters');
        checkSchema((d as Obj).parametersJsonSchema, 'functionDeclaration.parametersJsonSchema');
      }
      c.note(c.ev.toolTypes, 'functionDeclarations');
    }
  }
  if (b.systemInstruction !== undefined) {
    exact(b.systemInstruction, 'systemInstruction', ['parts'], ['role']);
    checkGeminiParts((b.systemInstruction as Obj).parts, c, 'systemInstruction.parts');
  }
  if (!Array.isArray(b.contents)) refuse('"contents" must be an array');
  for (const m of b.contents as JsonValue[]) {
    exact(m, 'content', ['parts'], ['role']);
    const r = (m as Obj).role;
    if (r !== undefined && (!isStr(r) || !c.L.roles.includes(r))) refuse('content.role');
    checkGeminiParts((m as Obj).parts, c, 'content.parts');
  }
}

/** GWP-564 (B6 test): every provider allowlist entry that `PROVIDER_NEVER` matches (must be empty). */
export function providerListsAgainstNever(): string[] {
  const hits: string[] = [];
  for (const [d, L] of Object.entries(PROVIDER_LISTS) as Array<[ProviderDialect, ProviderLists]>) {
    for (const k of L.topKeys) if (PROVIDER_NEVER.keys[d].includes(k)) hits.push(`${d} key ${k}`);
    for (const p of [...Object.keys(L.parts), ...Object.keys(L.items)])
      if (PROVIDER_NEVER.partType(p)) hits.push(`${d} part ${p}`);
    for (const f of [...Object.values(L.parts).flat(), ...Object.values(L.items).flat()])
      if (PROVIDER_NEVER.fields.includes(f) || PROVIDER_NEVER.geminiTools.includes(f))
        hits.push(`${d} field ${f}`);
  }
  return hits;
}
