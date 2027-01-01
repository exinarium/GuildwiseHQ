import type { Usage } from '@aom/shared';
import { redactSecrets } from '../redact.ts';
import { isAuthFailureText } from './claude-auth.ts';
import { isUsageLimitText } from './claude-usage-limit.ts';
import type { RuntimeEvent } from './types.ts';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;

/** Text of a tool result's `content` (a string or text blocks), for recognising a permission refusal; capped. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content.slice(0, 2000);
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('\n')
    .slice(0, 2000);
}

/** A tool result that says the permission mode refused the call (Claude Code's wording in a headless `dontAsk` run). */
export function isPermissionRefusal(text: string): boolean {
  return /requested permissions? to use|haven't granted it yet|permission to use .{1,80} has been denied|permission denied by (?:the )?(?:user|settings|permission)|was denied by .{0,40}permission|not allowed by .{0,40}permission/i.test(
    text,
  );
}

export function summarizeToolInput(name: string, input: unknown): string {
  let s: string;
  if (isObj(input) && name === 'Bash' && typeof input.command === 'string') s = input.command;
  else if (isObj(input) && name === 'WebFetch' && typeof input.url === 'string') s = input.url;
  else if (isObj(input) && typeof input.file_path === 'string') s = input.file_path;
  else {
    try {
      s = JSON.stringify(input) ?? '';
    } catch {
      s = String(input);
    }
  }
  // redact first, cut second: a secret straddling the 200-character cut must not leave its head behind
  return redactSecrets(s).slice(0, 200);
}

/** The model with the most output tokens in a result's `modelUsage` map (`{ <model>: { outputTokens, ... } }`). */
function dominantModel(modelUsage: unknown): string | undefined {
  if (!isObj(modelUsage)) return undefined;
  let best: [string, number] | undefined;
  for (const [model, u] of Object.entries(modelUsage)) {
    const n = isObj(u) ? num(u.outputTokens) + num(u.inputTokens) : 0;
    if (!best || n > best[1]) best = [model, n];
  }
  return best?.[0];
}

const isZero = (u: Usage): boolean =>
  u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens === 0;

export function usageFromClaude(u: unknown): Usage {
  const o = isObj(u) ? u : {};
  return {
    inputTokens: num(o.input_tokens),
    outputTokens: num(o.output_tokens),
    cacheReadTokens: num(o.cache_read_input_tokens),
    cacheWriteTokens: num(o.cache_creation_input_tokens),
  };
}

/** Bytes of text in a tool result's `content`: a string, or a list of text blocks. */
export function toolResultBytes(content: unknown): number {
  if (typeof content === 'string') return Buffer.byteLength(content);
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content)
    if (isObj(b) && b.type === 'text' && typeof b.text === 'string') n += Buffer.byteLength(b.text);
  return n;
}

/** The text blocks of an assistant message, joined. */
function assistantText(message: Record<string, unknown>): string {
  const c = message.content;
  if (!Array.isArray(c)) return '';
  return c.map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n');
}

/**
 * Parses `claude -p --output-format stream-json --verbose` lines (docs/ARCHITECTURE.md section 12.2):
 * `system/init` -> session; assistant text -> progress; tool_use -> tool; `result` -> usage + final.
 * Unknown or malformed lines are ignored. The `result` usage is the session total.
 */
export class ClaudeStreamParser {
  /** The session total from the `result` line (authoritative once it arrives). */
  private total: Usage | undefined;
  /** What each assistant message reported, by message id: the running total of a session that never reaches `result`. */
  private readonly perMessage = new Map<string, Usage>();
  /** The latest assistant message's usage: what the session's context holds right now (see `contextTokens`). */
  private lastCall: Usage | undefined;
  /** The first assistant message's usage: how much of the session's start came from the prompt cache. */
  private firstCall: Usage | undefined;
  private firstCallId: string | undefined;
  private lastModel: string | undefined;
  private errorSubtype: string | undefined;
  sessionId: string | undefined;
  /** Calls of the `Agent` tool by the session itself (native subagents). */
  nativeSubagentCalls = 0;
  private authFailed = false;
  /** `--include-partial-messages` is on: thinking and text starts come from the stream, not the assistant message. */
  private sawStreamEvents = false;
  private limitText: string | undefined;

  /**
   * The session failed because the subscription's usage limit was hit ("You've hit your session limit · resets 6pm"):
   * the message text, seen on an error result or on an assistant message flagged as an API error. Ordinary text that
   * talks about limits is not enough. The reset time is read from it by `detectUsageLimit`.
   */
  get usageLimitText(): string | undefined {
    return this.limitText;
  }

  /**
   * The session failed because the Claude login does not work ("OAuth session expired and could not be refreshed",
   * "Please run /login", an authentication_error): seen on an error result or on an assistant message flagged as an
   * authentication failure. Ordinary text about login is not enough.
   */
  get authFailure(): boolean {
    return this.authFailed;
  }

  /**
   * Token use of the session so far: the `result` line's total when the session finished, else the sum of the
   * assistant messages seen (a shift that was stopped, timed out or crashed still reports what it spent). `model` is
   * the model that did most of the work (`result.modelUsage`) or the last one seen; `costUsd` is what Claude Code
   * itself reported (`total_cost_usd`).
   */
  usage(): Usage {
    // An error result (session limit, crash on exit) can carry an all-zero usage block: it must not wipe out what
    // the assistant messages already reported (crashed shifts used to record 0 tokens).
    const summed = this.summed();
    if (this.total && !(isZero(this.total) && !isZero(summed))) return { ...this.total };
    return this.lastModel ? { ...summed, model: this.lastModel } : summed;
  }

  /**
   * The size of the session's context: the last call's input + cache read + cache write tokens (what the next
   * message resumes on top of). 0 until the first assistant message.
   */
  contextTokens(): number {
    const u = this.lastCall;
    return u ? u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens : 0;
  }

  /**
   * The first model call of the session (its own, not a sub-agent's): uncached input, cache read and cache creation
   * tokens. Undefined until the first assistant message with usage.
   */
  firstCallUsage(): Usage | undefined {
    return this.firstCall ? { ...this.firstCall } : undefined;
  }

  private summed(): Usage {
    const sum: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const u of this.perMessage.values()) {
      sum.inputTokens += u.inputTokens;
      sum.outputTokens += u.outputTokens;
      sum.cacheReadTokens += u.cacheReadTokens;
      sum.cacheWriteTokens += u.cacheWriteTokens;
    }
    return sum;
  }

  /** Set when the `result` line reported an error (e.g. `error_max_turns`). */
  get resultError(): string | undefined {
    return this.errorSubtype;
  }

  parseLine(line: string): RuntimeEvent[] {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!isObj(msg)) return [];
    const events: RuntimeEvent[] = [];

    if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
      this.sessionId = msg.session_id;
      if (typeof msg.model === 'string' && msg.model) this.lastModel = msg.model;
      events.push({ kind: 'session', runtimeSessionId: msg.session_id });
    } else if (msg.type === 'stream_event' && isObj(msg.event)) {
      // `--include-partial-messages`: token deltas of the reply being written.
      const d =
        msg.event.type === 'content_block_delta' && isObj(msg.event.delta) ? msg.event.delta : undefined;
      if (d?.type === 'text_delta' && typeof d.text === 'string' && d.text) {
        events.push({ kind: 'delta', text: d.text });
      }
      this.sawStreamEvents = true;
      const start =
        msg.event.type === 'content_block_start' && isObj(msg.event.content_block)
          ? msg.event.content_block
          : undefined;
      // sub-agent blocks (`parent_tool_use_id`) are not steps of this conversation's turn
      if (start && msg.parent_tool_use_id == null) {
        if (start.type === 'text') events.push({ kind: 'textstart' });
        else if (start.type === 'thinking' || start.type === 'redacted_thinking')
          events.push({ kind: 'thinking' });
      }
    } else if (msg.type === 'assistant' && isObj(msg.message)) {
      if (msg.error === 'authentication_failed') this.authFailed = true;
      if (typeof msg.error === 'string' && msg.error) {
        const t = assistantText(msg.message);
        if (isUsageLimitText(t)) this.limitText = t;
      }
      if (
        typeof msg.message.model === 'string' &&
        msg.message.model &&
        !msg.message.model.startsWith('<') &&
        msg.parent_tool_use_id == null
      )
        this.lastModel = msg.message.model;
      // a native subagent's own calls are booked from its transcript (as a delegate), not as the parent's
      if (isObj(msg.message.usage) && typeof msg.message.id === 'string' && msg.parent_tool_use_id == null) {
        const u = usageFromClaude(msg.message.usage);
        this.perMessage.set(msg.message.id, u);
        // a sub-agent's calls carry `parent_tool_use_id`: they do not grow this session's own context
        if (msg.parent_tool_use_id == null && !isZero(u)) {
          this.lastCall = u;
          // a message id repeated (streamed partials) keeps its latest numbers
          this.firstCallId ??= msg.message.id;
          if (this.firstCallId === msg.message.id) this.firstCall = u;
        }
      }
    }
    if (msg.type === 'assistant' && isObj(msg.message) && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (!isObj(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          events.push({ kind: 'progress', text: block.text.trim() });
        } else if (
          (block.type === 'thinking' || block.type === 'redacted_thinking') &&
          !this.sawStreamEvents &&
          msg.parent_tool_use_id == null
        ) {
          events.push({ kind: 'thinking' });
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          if ((block.name === 'Agent' || block.name === 'Task') && msg.parent_tool_use_id == null)
            this.nativeSubagentCalls++;
          events.push({
            kind: 'tool',
            name: block.name,
            summary: summarizeToolInput(block.name, block.input),
            ...(typeof block.id === 'string' ? { id: block.id } : {}),
          });
        }
      }
    } else if (msg.type === 'user' && isObj(msg.message) && Array.isArray(msg.message.content)) {
      // a tool's result: only its size is taken (the shift's context counters, docs/design/project-graphs.md section 11)
      for (const block of msg.message.content) {
        if (!isObj(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const isError = block.is_error === true;
        events.push({
          kind: 'toolresult',
          id: block.tool_use_id,
          bytes: toolResultBytes(block.content),
          ...(isError ? { isError: true } : {}),
          ...(isError && isPermissionRefusal(toolResultText(block.content)) ? { refused: true } : {}),
        });
      }
    } else if (msg.type === 'result') {
      // With native subagents `modelUsage` and `total_cost_usd` include them (`usage` does not): the parent keeps its own model
      // and its tokens are priced from the table, while the subagents are booked from their transcripts as delegates.
      const withSubagents = this.nativeSubagentCalls > 0;
      const model = withSubagents
        ? (this.lastModel ?? undefined)
        : (dominantModel(msg.modelUsage) ?? this.lastModel);
      this.total = {
        ...usageFromClaude(msg.usage),
        ...(model ? { model } : {}),
        ...(!withSubagents &&
        typeof msg.total_cost_usd === 'number' &&
        Number.isFinite(msg.total_cost_usd) &&
        msg.total_cost_usd >= 0
          ? { costUsd: msg.total_cost_usd }
          : {}),
      };
      events.push({ kind: 'usage', usage: this.usage() });
      const failed = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype !== 'success');
      if (failed) this.errorSubtype = typeof msg.subtype === 'string' ? msg.subtype : 'error';
      if (failed && isAuthFailureText(`${typeof msg.result === 'string' ? msg.result : ''}`))
        this.authFailed = true;
      if (failed && typeof msg.result === 'string' && isUsageLimitText(msg.result))
        this.limitText = msg.result;
      if (typeof msg.result === 'string' && msg.result.trim()) {
        events.push({ kind: 'final', text: msg.result });
      }
    }
    return events;
  }
}
