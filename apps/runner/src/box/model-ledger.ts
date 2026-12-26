import type { IncomingHttpHeaders } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { DevopsAuditEntry, Usage } from '@aom/shared';
import { redactCommand } from '../devops/guard.ts';
import type { RouteObserver } from '../sandbox/egress-proxy.ts';
import { JsonNumber, type JsonValue } from './strict-json.ts';

/**
 * runner-bare-bin (B2, S6, S7): what the runner believes about a boxed session comes from its model proxy, outside the box,
 * never from what the box prints (a command in the box can write to Claude Code's stdout, kill a hook or forge a line).
 *
 * - **Usage:** summed from Anthropic's own `message_start` / `message_delta` usage (SSE) or a JSON body's `usage`. It also
 *   counts a box command's own direct calls through the route.
 * - **Login and limits:** from the upstream HTTP status only: 401 is an auth failure, 429 a usage limit whose reset comes from
 *   the `retry-after` or `anthropic-ratelimit-*-reset` response headers (default 5 minutes). No body text is ever read for them.
 * - **Audit:** each Bash `tool_use` in an upstream response is recorded at once (`proxy:requested <id>`); a later request that
 *   carries a `tool_result` for that id adds `proxy:result-seen <id>`, which is the box's own claim and labelled so.
 *
 * Complete, not exact: no box action removes or edits an entry, but a box process can add one with a model call of its own.
 * One entry per Bash tool call (a script's inner commands are not listed), except on the Codex route (GWP-622), where the
 * response gate records each nested shell command of an `exec` script as `proxy:requested <id>#<n>`. Every parse error is swallowed by the proxy.
 */

const TOOL_INPUT_CAP = 1024 * 1024;
const EVENT_CAP = 8 * 1024 * 1024;
const DEFAULT_LIMIT_MS = 5 * 60_000;

export interface LedgerOptions {
  /** Called with each new audit entry (DevOps shifts); absent: no audit (the CEO turn). */
  audit?: (entries: DevopsAuditEntry[]) => void;
  sessionRef?: string;
  shiftKind?: 'devops' | 'release_prep';
  now?: () => Date;
  /** GWP-564: the wire format of the route (default `'anthropic'`: Claude Code's, Bedrock's and opencode's Anthropic key). */
  dialect?: LedgerDialect;
  /** GWP-564: the tool names that are the shell (default `['Bash']`, Claude Code's; opencode's is `['bash']`). */
  shellTools?: readonly string[];
  /**
   * GWP-576: how to read the command out of a shell call's arguments (Codex: a `command` string or argv, or `cmd`); absent:
   * the `command` string (Claude Code's, opencode's and the Gemini CLI's).
   */
  commandOf?: LedgerCommandOf;
  /**
   * GWP-622: the Codex DevOps route records its shell calls through `gated()` (the response gate checks each call before the
   * box gets it), so the stream reader leaves the plain shell function calls alone: no double entry. Default off.
   */
  gatedCalls?: boolean;
}

/** GWP-576: the command text of a shell call's arguments, or undefined when there is none. */
export type LedgerCommandOf = (args: Record<string, unknown>) => string | undefined;

/** GWP-564: the model API formats the ledger reads. */
export type LedgerDialect = 'anthropic' | 'openai-responses' | 'openai-chat' | 'gemini';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : []);

interface MsgUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};

/** The reset time of a 429 from the response headers only (the box cannot set them). */
export function limitResetOf(h: IncomingHttpHeaders, now: Date): { until: Date; parsed: boolean } {
  const ra = h['retry-after'];
  const r = Array.isArray(ra) ? ra[0] : ra;
  if (r) {
    if (/^\d+$/.test(r.trim()))
      return { until: new Date(now.getTime() + Number(r.trim()) * 1000), parsed: true };
    const d = Date.parse(r);
    if (Number.isFinite(d)) return { until: new Date(d), parsed: true };
  }
  let latest: number | undefined;
  for (const [k, v] of Object.entries(h)) {
    if (!/^anthropic-ratelimit-.*-reset$/.test(k)) continue;
    const t = Date.parse(String(Array.isArray(v) ? v[0] : v));
    if (Number.isFinite(t) && t > now.getTime() && (latest === undefined || t > latest)) latest = t;
  }
  if (latest !== undefined) return { until: new Date(latest), parsed: true };
  return { until: new Date(now.getTime() + DEFAULT_LIMIT_MS), parsed: false };
}

export class ModelLedger {
  private readonly messages = new Map<string, MsgUsage & { model?: string }>();
  private anon = 0;
  private lastModel: string | undefined;
  private authFailedFlag = false;
  private limit: { until: Date; parsed: boolean } | undefined;
  private readonly requested = new Set<string>();
  private readonly seen = new Set<string>();
  /** Every entry recorded so far (tests, diagnostics). */
  readonly entries: DevopsAuditEntry[] = [];
  /** GWP-622: why the response gate refused a call of this session (the session's end reason), or undefined. */
  refusal: string | undefined;
  /** GWP-622: the number of shell entries recorded for each gated call id, for the box's `result-seen` claim. */
  private readonly gatedCount = new Map<string, number>();

  private readonly dialect: LedgerDialect;
  private readonly shellTools: readonly string[];
  private gemini = 0;

  constructor(private readonly o: LedgerOptions = {}) {
    this.dialect = o.dialect ?? 'anthropic';
    this.shellTools = o.shellTools ?? ['Bash'];
  }

  private isShell(name: unknown): boolean {
    return typeof name === 'string' && this.shellTools.includes(name);
  }

  /** A request-side tool result for a recorded shell call: the box's claim that it ran. */
  private resultSeen(id: unknown, gated = false): void {
    if (typeof id !== 'string' || !(gated || this.requested.has(id)) || this.seen.has(id)) return;
    this.seen.add(id);
    this.record(`proxy:result-seen ${id}`, '');
  }

  /** GWP-622: a request-side `custom_tool_call_output` for a gated call: the box's claim that each of its commands ran. */
  private gatedResultSeen(id: unknown): void {
    if (typeof id !== 'string') return;
    const n = this.gatedCount.get(id) ?? 0;
    for (let i = 1; i <= n; i++) this.resultSeen(`${id}#${i}`, true);
  }

  get authFailed(): boolean {
    return this.authFailedFlag;
  }

  usageLimit(): { until: Date; parsed: boolean } | undefined {
    return this.limit;
  }

  usage(): Usage {
    const u: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let oneH = 0;
    for (const m of this.messages.values()) {
      u.inputTokens += m.input;
      u.outputTokens += m.output;
      u.cacheReadTokens += m.cacheRead;
      u.cacheWriteTokens += m.cacheWrite;
      oneH += m.cacheWrite1h;
    }
    if (oneH) u.cacheWrite1hTokens = oneH;
    if (this.lastModel) u.model = this.lastModel;
    return u;
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private record(rule: string, command: string, decision: 'allowed' | 'refused' = 'allowed'): void {
    if (!this.o.audit) return;
    const e: DevopsAuditEntry = {
      at: this.now().toISOString(),
      sessionRef: (this.o.sessionRef ?? '').slice(0, 100),
      kind: 'shift',
      ...(this.o.shiftKind ? { shiftKind: this.o.shiftKind } : {}),
      decision,
      rule: rule.slice(0, 80),
      command: redactCommand(command).slice(0, 2000),
    };
    this.entries.push(e);
    try {
      this.o.audit([e]);
    } catch {
      // the sink's own failure never breaks the session
    }
  }

  /**
   * GWP-622: the Codex response gate checked this call and lets it through: one entry per shell command, `proxy:requested
   * <id>#<n>` (n counts from 1 in script order; a direct call keeps `proxy:requested <id>`), the same fields as a Claude Code
   * `Bash` entry. Calls that run no shell command (a poll, a patch, a plan) have no entry. A throw means the call could not be
   * recorded: the gate refuses it.
   */
  gated(callId: string, calls: Array<{ tool: string; command?: string }>, direct = false): void {
    if (!callId) throw new Error('a call without an id cannot be recorded');
    let n = 0;
    for (const c of calls) {
      if (c.command === undefined) continue;
      n++;
      const rule = direct ? `proxy:requested ${callId}` : `proxy:requested ${callId}#${n}`;
      this.record(rule, c.command || '[no command]');
    }
    if (n) {
      if (direct) this.requested.add(callId);
      else this.gatedCount.set(callId, n);
    }
  }

  /** GWP-622: the response gate refused a call: recorded as refused, and the session ends with `refusal`. */
  refused(callId: string, what: string, why: string): void {
    this.refusal = this.refusal ?? why;
    this.record(`proxy:refused ${callId}`, what, 'refused');
  }

  private bash(id: string, input: string | Record<string, unknown> | undefined, tooLong: boolean): void {
    if (!id || this.requested.has(id)) return;
    this.requested.add(id);
    let command = '';
    const read =
      this.o.commandOf ??
      ((a: Record<string, unknown>) => (typeof a.command === 'string' ? a.command : undefined));
    if (tooLong) command = '[too long]';
    else if (typeof input === 'string') {
      try {
        const j = JSON.parse(input || '{}') as unknown;
        if (j === null) throw new Error('null input');
        command = isRec(j) ? (read(j) ?? '') : '';
      } catch {
        command = '[unreadable input]';
      }
    } else if (input) command = read(input) ?? '';
    this.record(`proxy:requested ${id}`, command || '[no command]');
  }

  private setUsage(key: string, usage: unknown, model?: string): void {
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Record<string, unknown>;
    const prev = this.messages.get(key) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    };
    const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
    const next = {
      ...prev,
      ...('input_tokens' in u ? { input: num(u.input_tokens) } : {}),
      ...('output_tokens' in u ? { output: num(u.output_tokens) } : {}),
      ...('cache_read_input_tokens' in u ? { cacheRead: num(u.cache_read_input_tokens) } : {}),
      ...('cache_creation_input_tokens' in u ? { cacheWrite: num(u.cache_creation_input_tokens) } : {}),
      ...('ephemeral_1h_input_tokens' in cc ? { cacheWrite1h: num(cc.ephemeral_1h_input_tokens) } : {}),
      ...(model ? { model } : {}),
    };
    this.messages.set(key, next);
    if (model) this.lastModel = model;
  }

  /** The request side: a `tool_result` for a recorded Bash call is the box's claim that it ran. */
  private onRequest(body: JsonValue): void {
    if (!body || typeof body !== 'object' || Array.isArray(body) || body instanceof JsonNumber) return;
    if (this.dialect !== 'anthropic') {
      this.onProviderRequest(body as unknown as Rec);
      return;
    }
    const msgs = (body as Record<string, JsonValue>).messages;
    if (!Array.isArray(msgs)) return;
    for (const m of msgs) {
      if (!m || typeof m !== 'object' || Array.isArray(m) || m instanceof JsonNumber) continue;
      const content = (m as Record<string, JsonValue>).content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || typeof b !== 'object' || Array.isArray(b) || b instanceof JsonNumber) continue;
        const bb = b as Record<string, JsonValue>;
        if (bb.type !== 'tool_result' || typeof bb.tool_use_id !== 'string') continue;
        this.resultSeen(bb.tool_use_id);
      }
    }
  }

  /**
   * GWP-564: the request side of the other dialects. Responses: `input[]` items `function_call_output {call_id}`; chat:
   * `messages[]` with `role: 'tool', tool_call_id`; Gemini: `contents[].parts[].functionResponse.id` (Gemini often sends no
   * ids: then no `result-seen` is added, and the `requested` entry stands alone, as it does for any box's own claim).
   */
  private onProviderRequest(b: Rec): void {
    if (this.dialect === 'openai-responses') {
      for (const it of recs(b.input)) {
        if (it.type === 'function_call_output') this.resultSeen(it.call_id);
        else if (it.type === 'custom_tool_call_output') this.gatedResultSeen(it.call_id);
      }
    } else if (this.dialect === 'openai-chat') {
      for (const m of recs(b.messages)) if (m.role === 'tool') this.resultSeen(m.tool_call_id);
    } else {
      for (const c of recs(b.contents))
        for (const p of recs(c.parts)) if (isRec(p.functionResponse)) this.resultSeen(p.functionResponse.id);
    }
  }

  /** GWP-564: one response's (or one stream event's) Responses output item. */
  private responsesItem(it: Rec): void {
    if (this.o.gatedCalls || it.type !== 'function_call' || !this.isShell(it.name)) return;
    const id = typeof it.call_id === 'string' && it.call_id ? it.call_id : it.id;
    if (typeof id !== 'string') return;
    const args = typeof it.arguments === 'string' ? it.arguments : '';
    this.bash(id, args, args.length > TOOL_INPUT_CAP);
  }

  /** GWP-564: the Gemini parts of one response or stream event. */
  private geminiParts(e: Rec): void {
    for (const c of recs(e.candidates)) {
      const content = isRec(c.content) ? c.content : {};
      for (const p of recs(content.parts)) {
        const f = p.functionCall;
        if (!isRec(f) || !this.isShell(f.name)) continue;
        const id = typeof f.id === 'string' && f.id ? f.id : `gemini-${++this.gemini}`;
        this.bash(id, isRec(f.args) ? f.args : undefined, false);
      }
    }
  }

  /** GWP-564: a non-streamed response body of the other dialects. */
  private onProviderJson(j: Rec): void {
    if (this.dialect === 'openai-responses') {
      for (const it of recs(j.output)) this.responsesItem(it);
    } else if (this.dialect === 'openai-chat') {
      for (const c of recs(j.choices)) {
        const m = isRec(c.message) ? c.message : {};
        for (const t of recs(m.tool_calls)) {
          const f = isRec(t.function) ? t.function : {};
          if (typeof t.id !== 'string' || !this.isShell(f.name)) continue;
          const args = typeof f.arguments === 'string' ? f.arguments : '';
          this.bash(t.id, args, args.length > TOOL_INPUT_CAP);
        }
      }
    } else this.geminiParts(j);
  }

  /**
   * GWP-564: the stream events of the other dialects. Chat streams build each tool call from `delta.tool_calls[]` pieces by
   * `index` and record it when its choice ends (or at the stream's end); `[DONE]` is not JSON and never reaches here.
   */
  private providerEventHandler(): { handle: (e: Rec) => void; end: () => void } {
    if (this.dialect === 'openai-responses')
      return {
        handle: (e) => {
          if (e.type === 'response.output_item.done' && isRec(e.item)) this.responsesItem(e.item);
        },
        end: () => {},
      };
    if (this.dialect === 'gemini') return { handle: (e) => this.geminiParts(e), end: () => {} };
    const calls = new Map<number, { id: string; name: string; args: string; big: boolean }>();
    const flush = (): void => {
      for (const c of calls.values())
        if (this.isShell(c.name)) this.bash(c.id, c.big ? undefined : c.args, c.big);
      calls.clear();
    };
    return {
      handle: (e) => {
        for (const ch of recs(e.choices)) {
          const d = isRec(ch.delta) ? ch.delta : {};
          for (const t of recs(d.tool_calls)) {
            const i = typeof t.index === 'number' ? t.index : 0;
            const c = calls.get(i) ?? { id: '', name: '', args: '', big: false };
            const f = isRec(t.function) ? t.function : {};
            if (typeof t.id === 'string' && t.id) c.id = t.id;
            if (typeof f.name === 'string' && f.name) c.name = f.name;
            if (typeof f.arguments === 'string') {
              if (c.args.length + f.arguments.length > TOOL_INPUT_CAP) c.big = true;
              else c.args += f.arguments;
            }
            calls.set(i, c);
          }
          if (ch.finish_reason) flush();
        }
      },
      end: flush,
    };
  }

  /** A JSON (non-streaming) response body. */
  private onJsonBody(text: string): void {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!isRec(j)) return;
    if (this.dialect !== 'anthropic') {
      this.onProviderJson(j);
      return;
    }
    if (j.type !== 'message') return;
    const key = typeof j.id === 'string' ? j.id : `anon-${++this.anon}`;
    this.setUsage(key, j.usage, typeof j.model === 'string' ? j.model : undefined);
    if (Array.isArray(j.content))
      for (const b of j.content as Array<Record<string, unknown>>)
        if (b?.type === 'tool_use' && this.isShell(b.name) && typeof b.id === 'string')
          this.bash(b.id, b.input as Record<string, unknown>, false);
  }

  /** The proxy's observer for this session's model route. */
  observer(): RouteObserver {
    return {
      request: (body) => this.onRequest(body),
      response: (status, headers) => {
        if (status === 401) this.authFailedFlag = true;
        if (status === 429) this.limit = limitResetOf(headers, this.now());
        if (status !== 200) return undefined;
        const ct = String(headers['content-type'] ?? '');
        const enc = String(headers['content-encoding'] ?? '').toLowerCase();
        if (enc && enc !== 'identity') return undefined;
        if (ct.includes('text/event-stream')) return this.sseSink();
        if (ct.includes('application/vnd.amazon.eventstream')) return this.eventStreamSink();
        if (ct.includes('application/json')) {
          const chunks: Buffer[] = [];
          let size = 0;
          return {
            write: (c) => {
              size += c.length;
              if (size <= EVENT_CAP) chunks.push(c);
            },
            end: () => {
              if (size <= EVENT_CAP) this.onJsonBody(Buffer.concat(chunks).toString('utf8'));
            },
          };
        }
        return undefined;
      },
    };
  }

  /** One response's Anthropic stream events (usage, the Bash audit), whatever framing carried them. */
  private eventHandler(): (e: Record<string, unknown>) => void {
    let key = `anon-${++this.anon}`;
    let model: string | undefined;
    const blocks = new Map<
      number,
      { id: string; input: string; preset?: Record<string, unknown>; big: boolean }
    >();
    return (e) => {
      switch (e.type) {
        case 'message_start': {
          const m = (e.message ?? {}) as Record<string, unknown>;
          if (typeof m.id === 'string') key = m.id;
          if (typeof m.model === 'string') model = m.model;
          this.setUsage(key, m.usage, model);
          break;
        }
        case 'message_delta':
          this.setUsage(key, e.usage, model);
          break;
        case 'content_block_start': {
          const b = (e.content_block ?? {}) as Record<string, unknown>;
          if (
            b.type === 'tool_use' &&
            this.isShell(b.name) &&
            typeof b.id === 'string' &&
            typeof e.index === 'number'
          ) {
            const preset =
              b.input && typeof b.input === 'object' && Object.keys(b.input).length
                ? (b.input as Record<string, unknown>)
                : undefined;
            blocks.set(e.index, { id: b.id, input: '', ...(preset ? { preset } : {}), big: false });
          }
          break;
        }
        case 'content_block_delta': {
          const d = (e.delta ?? {}) as Record<string, unknown>;
          const b = typeof e.index === 'number' ? blocks.get(e.index) : undefined;
          if (b && d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
            if (b.input.length + d.partial_json.length > TOOL_INPUT_CAP) b.big = true;
            else b.input += d.partial_json;
          }
          break;
        }
        case 'content_block_stop': {
          const b = typeof e.index === 'number' ? blocks.get(e.index) : undefined;
          if (b) {
            blocks.delete(e.index as number);
            this.bash(b.id, b.input ? b.input : b.preset, b.big);
          }
          break;
        }
      }
    };
  }

  private sseSink(): { write(chunk: Buffer): void; end(): void } {
    let buf = '';
    const dec = new StringDecoder('utf8');
    const provider = this.dialect === 'anthropic' ? undefined : this.providerEventHandler();
    const handle = provider ? provider.handle : this.eventHandler();
    const onEvent = (data: string): void => {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (e && typeof e === 'object') handle(e);
    };
    const drain = (): void => {
      for (;;) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const raw = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const data = raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n');
        if (data) onEvent(data);
      }
      // a single event bigger than the cap is dropped (its tool input is capped anyway)
      if (buf.length > EVENT_CAP) buf = '';
    };
    return {
      write: (c) => {
        buf += dec.write(c);
        drain();
      },
      end: () => {
        buf += `${dec.end()}\n\n`;
        drain();
        provider?.end();
      },
    };
  }

  /**
   * GWP-521: Bedrock's streamed response (`application/vnd.amazon.eventstream`): binary frames, each a 12-byte prelude (total
   * length, headers length, prelude CRC; u32 BE), the headers, the payload and a 4-byte CRC. A `chunk` event's payload is
   * `{"bytes":"<base64 of one Anthropic stream event>"}`. Exceptions and other events are ignored; a bad or oversized frame
   * stops the sink (an observer never breaks the pipe; checking the CRCs is the client's job).
   */
  private eventStreamSink(): { write(chunk: Buffer): void; end(): void } {
    let buf = Buffer.alloc(0);
    let stopped = false;
    const handle = this.eventHandler();
    const frame = (headers: Buffer, payload: Buffer): void => {
      let h: Record<string, string>;
      try {
        h = eventStreamHeaders(headers);
      } catch {
        return;
      }
      if (h[':message-type'] !== 'event' || h[':event-type'] !== 'chunk') return;
      let e: unknown;
      try {
        const p = JSON.parse(payload.toString('utf8')) as { bytes?: unknown };
        if (typeof p.bytes !== 'string') return;
        e = JSON.parse(Buffer.from(p.bytes, 'base64').toString('utf8'));
      } catch {
        return;
      }
      if (e && typeof e === 'object' && !Array.isArray(e)) handle(e as Record<string, unknown>);
    };
    const drain = (): void => {
      while (!stopped && buf.length >= 12) {
        const total = buf.readUInt32BE(0);
        const hlen = buf.readUInt32BE(4);
        if (total < 16 || total > EVENT_CAP || hlen > total - 16) {
          stopped = true;
          buf = Buffer.alloc(0);
          return;
        }
        if (buf.length < total) return;
        frame(buf.subarray(12, 12 + hlen), buf.subarray(12 + hlen, total - 4));
        buf = buf.subarray(total);
      }
    };
    return {
      write: (c) => {
        if (stopped) return;
        buf = buf.length ? Buffer.concat([buf, c]) : Buffer.from(c);
        drain();
      },
      end: () => {
        buf = Buffer.alloc(0);
      },
    };
  }
}

/** The string headers of one AWS event-stream frame (the other value types are skipped by their sizes). */
export function eventStreamHeaders(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  // the fixed size of each value type, after the type byte: bool true/false, byte, short, int, long, -, -, timestamp, uuid
  const FIXED: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };
  let i = 0;
  while (i < b.length) {
    const n = b.readUInt8(i);
    const name = b.subarray(i + 1, i + 1 + n).toString('utf8');
    i += 1 + n;
    const type = b.readUInt8(i);
    i += 1;
    if (type === 6 || type === 7) {
      const len = b.readUInt16BE(i);
      if (type === 7) out[name] = b.subarray(i + 2, i + 2 + len).toString('utf8');
      i += 2 + len;
    } else {
      const size = FIXED[type];
      if (size === undefined) break;
      i += size;
    }
  }
  return out;
}
