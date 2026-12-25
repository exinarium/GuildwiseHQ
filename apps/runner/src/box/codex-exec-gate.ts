import { parse } from 'acorn';

/**
 * GWP-622: Codex's `exec` custom tool on the audited model route. Codex 0.163 with the `gpt-6-*` models runs every command as
 * JavaScript through `exec` (a `custom_tool_call`), and the script reaches the machine only through nested `tools.<name>(...)`
 * calls. General JavaScript cannot be bounded, so the route accepts one narrow, straight-line form (docs/investigations/GWP-622):
 * top-level `const`/`let` statements, `await tools.<name>({literal arguments})`, and data-only values. Every nested call and
 * every argument is then visible in the source, so each shell command is known (and recorded) before Codex runs it. Anything
 * else is refused. The default is refuse: a tool, key or construct this file does not name is refused.
 */

/** The nested tools a script may call, and the top-level tools Codex may call directly. */
export const CODEX_NESTED_TOOLS: readonly string[] = [
  'exec_command',
  'write_stdin',
  'apply_patch',
  'update_plan',
  'view_image',
];
/** Function tools Codex may call directly (not inside `exec`). */
export const CODEX_DIRECT_TOOLS: readonly string[] = [...CODEX_NESTED_TOOLS, 'wait', 'shell_command'];
/** Every tool name a request may declare or its history may name (the custom `exec` and the function tools). */
export const CODEX_DECLARED_TOOLS: readonly string[] = ['exec', ...CODEX_DIRECT_TOOLS];

/** The tools whose calls run a shell command: the ledger records each one. */
const SHELL_TOOLS: readonly string[] = ['exec_command', 'shell_command'];

export const CODEX_SCRIPT_CAP = 1024 * 1024;
const MAX_CALLS = 64;

/** A statically known argument value; `DYN` is a value only known when the script runs (a variable, a tool result). */
const DYN = Symbol('dyn');
type SV = string | number | boolean | null | typeof DYN | SV[] | { [k: string]: SV };

const isPlain = (v: unknown): v is { [k: string]: SV } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export type CodexCall = { tool: string; command?: string };

/**
 * GWP-657: who the gate checks for. `devops` (the default): the DevOps box, every refusal ends the answer. `aom-only`: a Codex
 * session that may only run aom; the same rules, but a refused call is rewritten into a refusal the model reads.
 */
export type CodexGateMode = 'devops' | 'aom-only';
/** GWP-657: the first words of every refusal in a session that may only run aom. */
export const AOM_ONLY_REFUSAL = 'refused by the runner: this session may only run aom';
const PLACE: Record<CodexGateMode, string> = {
  devops: 'in a DevOps box',
  'aom-only': 'in a session that may only run aom',
};
const LIST: Record<CodexGateMode, string> = {
  devops: 'the Codex DevOps allow list',
  'aom-only': 'the tools of a session that may only run aom',
};
export type CodexCheck = { calls: CodexCall[] } | { refuse: string };

const keysOnly = (
  o: { [k: string]: SV },
  allowed: readonly string[],
  tool: string,
  mode: CodexGateMode = 'devops',
): string | null => {
  for (const k of Object.keys(o)) {
    if (allowed.includes(k)) continue;
    if (mode === 'aom-only' && k === 'shell')
      return `${tool}: the "shell" argument is not allowed (only the session's own shell runs, and it runs only aom)`;
    return `${tool}: argument "${k.slice(0, 40)}" is not allowed ${PLACE[mode]}`;
  }
  return null;
};

const literalString = (v: SV | undefined): v is string => typeof v === 'string';
const literalNumber = (v: SV | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** No dynamic value anywhere inside (for `update_plan`). */
function allLiteral(v: SV): boolean {
  if (v === DYN) return false;
  if (Array.isArray(v)) return v.every(allLiteral);
  if (isPlain(v)) return Object.values(v).every(allLiteral);
  return true;
}

/**
 * The argument rules of 4.1, shared by the script checker (`form: 'nested'`, values read from the source) and the direct
 * function-call checker (`form: 'direct'`, values from the call's JSON). Returns the call to record, or a refusal.
 */
export function checkCodexToolArgs(
  tool: string,
  args: SV,
  form: 'nested' | 'direct',
  mode: CodexGateMode = 'devops',
): { call: CodexCall } | { refuse: string } {
  const no = (why: string): { refuse: string } => ({ refuse: why });
  const allowed = form === 'nested' ? CODEX_NESTED_TOOLS : CODEX_DIRECT_TOOLS;
  if (!allowed.includes(tool)) return no(`tool "${tool.slice(0, 60)}" is not on ${LIST[mode]}`);
  if (tool === 'apply_patch') {
    const patch = form === 'nested' ? args : isPlain(args) ? args.input : undefined;
    if (form === 'direct' && isPlain(args) && Object.keys(args).some((k) => k !== 'input'))
      return no('apply_patch: only "input" is allowed');
    if (!literalString(patch)) return no('apply_patch: the patch must be a literal string');
    return { call: { tool } };
  }
  if (!isPlain(args)) return no(`${tool}: the argument must be an object`);
  let problem: string | null = null;
  switch (tool) {
    case 'exec_command':
    case 'shell_command': {
      const cmdKey = tool === 'exec_command' ? 'cmd' : 'command';
      problem = keysOnly(
        args,
        [
          cmdKey,
          'workdir',
          'login',
          'yield_time_ms',
          'max_output_tokens',
          'justification',
          'sandbox_permissions',
          ...(tool === 'exec_command' ? ['tty'] : ['timeout_ms']),
        ],
        tool,
        mode,
      );
      if (problem) return no(problem);
      const cmd = args[cmdKey];
      if (!literalString(cmd)) return no(`${tool}: "${cmdKey}" must be a literal string`);
      if (args.workdir !== undefined && !literalString(args.workdir))
        return no(`${tool}: "workdir" must be a literal string`);
      if (args.login !== undefined && args.login !== false)
        return no(
          mode === 'aom-only'
            ? `${tool}: "login" must be false (no login shell)`
            : `${tool}: "login" must be false`,
        );
      if (args.tty !== undefined && args.tty !== false) return no(`${tool}: "tty" must be false`);
      for (const k of ['yield_time_ms', 'max_output_tokens', 'timeout_ms'])
        if (args[k] !== undefined && !literalNumber(args[k])) return no(`${tool}: "${k}" must be a number`);
      if (args.justification !== undefined && !literalString(args.justification))
        return no(`${tool}: "justification" must be a literal string`);
      if (args.sandbox_permissions !== undefined && args.sandbox_permissions !== 'use_default')
        return no(`${tool}: no sandbox escalation is allowed`);
      return { call: { tool, command: cmd } };
    }
    case 'write_stdin': {
      problem = keysOnly(args, ['session_id', 'chars', 'yield_time_ms', 'max_output_tokens'], tool, mode);
      if (problem) return no(problem);
      if (args.chars !== undefined && args.chars !== '')
        return no('write_stdin: input is not allowed (chars must be empty: a poll for more output)');
      const id = args.session_id;
      if (id === undefined || !(literalNumber(id) || id === DYN))
        return no('write_stdin: "session_id" must be a number');
      for (const k of ['yield_time_ms', 'max_output_tokens'])
        if (args[k] !== undefined && !literalNumber(args[k])) return no(`${tool}: "${k}" must be a number`);
      return { call: { tool } };
    }
    case 'wait': {
      problem = keysOnly(args, ['cell_id', 'yield_time_ms', 'max_tokens', 'terminate'], tool, mode);
      if (problem) return no(problem);
      if (!literalString(args.cell_id)) return no('wait: "cell_id" must be a string');
      for (const k of ['yield_time_ms', 'max_tokens'])
        if (args[k] !== undefined && !literalNumber(args[k])) return no(`wait: "${k}" must be a number`);
      if (args.terminate !== undefined && typeof args.terminate !== 'boolean')
        return no('wait: "terminate" must be a boolean');
      return { call: { tool } };
    }
    case 'update_plan':
      if (!allLiteral(args)) return no('update_plan: the plan must be written out literally');
      return { call: { tool } };
    case 'view_image':
      problem = keysOnly(args, ['path'], tool, mode);
      if (problem) return no(problem);
      if (!literalString(args.path)) return no('view_image: "path" must be a literal string');
      return { call: { tool } };
    default:
      return no(`tool "${tool.slice(0, 60)}" is not on ${LIST[mode]}`);
  }
}

// ------------------------------------------------------------------------------------------------ the exec form

type N = { type: string; start: number } & { [k: string]: unknown };

class ScriptRefused extends Error {}

const HELPERS = ['text', 'image', 'notify', 'store', 'yield_control', 'exit'];
/** Names a script may not declare: the sandbox's own globals and the names this form reads. */
const RESERVED = new Set([
  'tools',
  'ALL_TOOLS',
  'JSON',
  'String',
  'Promise',
  'load',
  'setTimeout',
  'clearTimeout',
  'globalThis',
  'undefined',
  'NaN',
  'Infinity',
  'eval',
  'Function',
  ...HELPERS,
]);
const BANNED_PROPS = new Set(['constructor', '__proto__', 'prototype', 'caller', 'callee', 'arguments']);
const VALUE_METHODS = new Set(['join', 'trim', 'slice', 'toString']);

const node = (v: unknown): N => (v ?? {}) as N;
const list = (v: unknown): N[] => (Array.isArray(v) ? (v as N[]) : []);

/** Checks one `exec` script against the straight-line form. Pure; a parse error or any other construct is a refusal. */
export function checkCodexExecScript(src: string, mode: CodexGateMode = 'devops'): CodexCheck {
  if (typeof src !== 'string') return { refuse: 'the exec script is not text' };
  if (src.length > CODEX_SCRIPT_CAP) return { refuse: 'the exec script is over 1 MiB' };
  const line = (n: N): number => src.slice(0, n.start).split('\n').length;
  function no(n: N, why: string): never {
    throw new ScriptRefused(`exec script line ${line(n)}: ${why}`);
  }
  let ast: N;
  try {
    ast = node(parse(src, { ecmaVersion: 'latest', sourceType: 'module' }));
  } catch (e) {
    const m = e instanceof Error ? e.message : 'parse error';
    return { refuse: `the exec script does not parse (${m.slice(0, 120)})` };
  }
  const calls: CodexCall[] = [];
  const declared = new Set<string>();

  const strLit = (n: N): string | undefined => {
    if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n.type === 'TemplateLiteral' && list(n.expressions).length === 0) {
      const q = list(n.quasis)[0];
      return q ? (node(q.value) as unknown as { cooked: string }).cooked : '';
    }
    return undefined;
  };

  const propKey = (p: N): string => {
    if (p.type !== 'Property' || p.kind !== 'init' || p.computed || p.method || p.shorthand)
      return no(p, 'only plain "key: value" properties are allowed');
    const k = node(p.key);
    const name =
      k.type === 'Identifier' ? (k.name as string) : typeof k.value === 'string' ? k.value : undefined;
    if (name === undefined || name === '__proto__') return no(p, 'this property name is not allowed');
    return name;
  };

  /** A data-only expression; returns its static value (`DYN` when only known at run time). */
  const value = (n: N): SV => {
    switch (n.type) {
      case 'Literal':
        if (n.regex || n.bigint !== undefined)
          return no(n, 'regular expressions and bigints are not allowed');
        return n.value as string | number | boolean | null;
      case 'TemplateLiteral': {
        const ex = list(n.expressions);
        for (const e of ex) value(e);
        return ex.length ? DYN : (strLit(n) as string);
      }
      case 'Identifier': {
        const name = n.name as string;
        if (!declared.has(name)) return no(n, `"${name}" is not allowed here`);
        return DYN;
      }
      case 'MemberExpression': {
        if (n.optional) return no(n, 'optional chaining is not allowed');
        value(node(n.object));
        const p = node(n.property);
        if (n.computed) {
          if (!(p.type === 'Literal' && typeof p.value === 'number'))
            return no(n, 'a computed property must be a number');
        } else if (BANNED_PROPS.has(p.name as string)) return no(n, `"${p.name as string}" is not allowed`);
        return DYN;
      }
      case 'UnaryExpression':
        if (!['typeof', '!', '-'].includes(n.operator as string))
          return no(n, `the operator "${n.operator as string}" is not allowed`);
        value(node(n.argument));
        return DYN;
      case 'BinaryExpression':
        if (n.operator === 'in' || n.operator === 'instanceof')
          return no(n, `the operator "${n.operator as string}" is not allowed`);
        value(node(n.left));
        value(node(n.right));
        return DYN;
      case 'LogicalExpression':
        value(node(n.left));
        value(node(n.right));
        return DYN;
      case 'ConditionalExpression':
        value(node(n.test));
        value(node(n.consequent));
        value(node(n.alternate));
        return DYN;
      case 'ArrayExpression':
        return list(n.elements).map((e) => {
          if (!e || e.type === 'SpreadElement') return no(n, 'array holes and spread are not allowed');
          return value(e);
        });
      case 'ObjectExpression': {
        const out: { [k: string]: SV } = {};
        for (const p of list(n.properties)) out[propKey(p)] = value(node(p.value));
        return out;
      }
      case 'CallExpression':
        return valueCall(n);
      default:
        return no(n, `${n.type} is not allowed`);
    }
  };

  const valueCall = (n: N): SV => {
    if (n.optional) return no(n, 'optional calls are not allowed');
    const callee = node(n.callee);
    const args = list(n.arguments);
    for (const a of args) if (a.type === 'SpreadElement') return no(a, 'spread is not allowed');
    if (callee.type === 'Identifier') {
      const name = callee.name as string;
      if (name === 'load') {
        if (args.length !== 1 || strLit(args[0] as N) === undefined)
          return no(n, 'load() takes one literal string');
        return DYN;
      }
      if (name === 'String' && args.length === 1) {
        value(args[0] as N);
        return DYN;
      }
      return no(n, `"${name}" may not be called`);
    }
    if (callee.type === 'MemberExpression' && !callee.optional && !callee.computed) {
      const obj = node(callee.object);
      const prop = (node(callee.property).name as string) ?? '';
      if (obj.type === 'Identifier' && obj.name === 'JSON' && prop === 'stringify') {
        for (const a of args) value(a);
        return DYN;
      }
      if (VALUE_METHODS.has(prop)) {
        value(obj);
        for (const a of args) value(a);
        return DYN;
      }
    }
    return no(n, 'this call is not allowed');
  };

  /** `tools.<name>(<arg>)`: the only way a script reaches the machine. */
  const toolCall = (n: N): void => {
    const callee = node(n.callee);
    const ok =
      n.type === 'CallExpression' &&
      !n.optional &&
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      !callee.optional &&
      node(callee.object).type === 'Identifier' &&
      node(callee.object).name === 'tools' &&
      node(callee.property).type === 'Identifier';
    if (!ok) no(n, '"tools" may only be called as tools.<name>({...})');
    const name = node(callee.property).name as string;
    const args = list(n.arguments);
    if (args.length !== 1 || (args[0] as N).type === 'SpreadElement')
      no(n, `tools.${name} takes exactly one argument`);
    if (!CODEX_NESTED_TOOLS.includes(name)) no(n, `tools.${name} is not on ${LIST[mode]}`);
    if (calls.length >= MAX_CALLS) no(n, `more than ${MAX_CALLS} tool calls in one script`);
    const r = checkCodexToolArgs(name, value(args[0] as N), 'nested', mode);
    if ('refuse' in r) no(n, r.refuse);
    calls.push(r.call);
  };

  const init = (n: N): void => {
    if (n.type === 'AwaitExpression') {
      const a = node(n.argument);
      const callee = node(a.callee);
      if (
        a.type === 'CallExpression' &&
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        !callee.optional &&
        node(callee.object).name === 'Promise' &&
        node(callee.property).name === 'all'
      ) {
        const args = list(a.arguments);
        const arr = args[0];
        if (a.optional || args.length !== 1 || !arr || arr.type !== 'ArrayExpression')
          no(a, 'Promise.all takes one array of tools.<name>({...}) calls');
        for (const e of list(arr.elements)) {
          if (!e) no(arr, 'array holes are not allowed');
          toolCall(e);
        }
        return;
      }
      toolCall(a);
      return;
    }
    value(n);
  };

  const statement = (s: N): void => {
    if (s.type === 'VariableDeclaration') {
      if (s.kind !== 'const' && s.kind !== 'let') no(s, '"var" is not allowed');
      for (const d of list(s.declarations)) {
        const id = node(d.id);
        if (id.type !== 'Identifier') no(d, 'only plain names can be declared');
        const name = id.name as string;
        if (RESERVED.has(name) || declared.has(name)) no(d, `"${name}" cannot be declared`);
        if (!d.init) no(d, 'a declaration needs a value');
        init(node(d.init));
        declared.add(name);
      }
      return;
    }
    if (s.type === 'ExpressionStatement') {
      const e = node(s.expression);
      if (e.type === 'CallExpression') {
        const callee = node(e.callee);
        if (callee.type === 'Identifier' && HELPERS.includes(callee.name as string)) {
          const args = list(e.arguments);
          const name = callee.name as string;
          for (const a of args) if (a.type === 'SpreadElement') no(a, 'spread is not allowed');
          if (name === 'store') {
            if (args.length !== 2 || strLit(args[0] as N) === undefined)
              no(e, 'store() takes a literal string and a value');
            value(args[1] as N);
          } else if (name === 'yield_control' || name === 'exit') {
            if (args.length) no(e, `${name}() takes no argument`);
          } else {
            for (const a of args) value(a);
          }
          return;
        }
      }
      init(e);
      return;
    }
    no(s, `${s.type} is not allowed`);
  };

  try {
    for (const s of list(ast.body)) statement(s);
  } catch (e) {
    if (e instanceof ScriptRefused) return { refuse: e.message };
    return { refuse: 'the exec script could not be checked' };
  }
  return { calls };
}

// ------------------------------------------------------------------------------------------------ the response gate

/** What the gate needs of the model ledger (a structural type, so this file does not import it). */
export interface GateLedger {
  gated(callId: string, calls: CodexCall[], direct?: boolean): void;
  refused(callId: string, what: string, why: string): void;
}

/** Shared by the request filter and the gate: after a refusal every later request on the route is refused. */
export class CodexLatch {
  reason: string | undefined;
}

export interface ResponseGate {
  write(chunk: Buffer): { forward: Buffer[] } | { refuse: string };
  end(): { forward: Buffer[] } | { refuse: string };
}

const HELD_CAP = 8 * 1024 * 1024;
const EVENT_CAP = 8 * 1024 * 1024;
const TOOL_INPUT_DELTAS = new Set([
  'response.custom_tool_call_input.delta',
  'response.custom_tool_call_input.done',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
]);
const PLAIN_ITEMS = new Set(['message', 'reasoning']);
/**
 * GWP-657: the items that pass plain in a session that may only run aom: besides text and reasoning, the ones that run on the
 * vendor's side (web search, image generation) and Codex's compaction items (they run nothing).
 */
const AOM_ONLY_PLAIN_ITEMS = new Set([
  ...PLAIN_ITEMS,
  'web_search_call',
  'image_generation_call',
  'compaction',
  'compaction_trigger',
  'compaction_summary',
  'context_compaction',
]);
const REFUSAL_CAP = 1000;

/** GWP-657: the refusal a model reads in place of the output of a call the gate refused in an aom-only session. */
export function aomOnlyRefusal(why: string, form: 'exec' | 'function'): string {
  const how =
    form === 'exec'
      ? 'Run aom commands with tools.exec_command({cmd: "aom ..."}) and no shell or login argument.'
      : 'Run aom commands with exec_command {"cmd": "aom ..."} and no shell or login argument.';
  const tail = ` Nothing was run. ${how}`;
  const head = `${AOM_ONLY_REFUSAL}: ${why}`;
  return `${head.slice(0, REFUSAL_CAP - tail.length)}${tail}`;
}

/** The data of one SSE event (its `data:` lines joined). */
const sseData = (text: string): string =>
  text
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).replace(/^ /, ''))
    .join('\n');

/** The same SSE event with its data line replaced by `obj` (the `event:`, `id:` and other lines kept). */
function reframe(raw: Buffer, obj: Rec): Buffer {
  const lines = raw
    .toString('utf8')
    .split(/\r?\n/)
    .filter((l) => l !== '' && !l.startsWith('data:'));
  return Buffer.from(`${[...lines, `data: ${JSON.stringify(obj)}`].join('\n')}\n\n`);
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Converts a parsed JSON value to the static form the argument checker reads. */
function toSV(v: unknown, depth = 0): SV {
  if (depth > 20) throw new Error('too deep');
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map((x) => toSV(x, depth + 1));
  if (isRec(v)) {
    // no prototype: a JSON key `__proto__` stays an own key the argument rules see
    const out: { [k: string]: SV } = Object.create(null);
    for (const [k, x] of Object.entries(v)) out[k] = toSV(x, depth + 1);
    return out;
  }
  throw new Error('not JSON');
}

/**
 * GWP-650: the function calls a gate built without the request accepts: the directly callable tools in the `functions`
 * namespace only (a call without a namespace is refused, fail closed).
 */
const DEFAULT_DECLARED: ReadonlySet<string> = new Set(CODEX_DIRECT_TOOLS.map((n) => `functions/${n}`));

/**
 * The gate of the Codex DevOps route: it holds each tool-call item of the model's streamed answer until its `done` event, checks
 * it (the allow list and the exec form), records it in the ledger, and only then forwards it. A call it cannot check or record
 * is refused: the held events are dropped, the latch is set, and the proxy ends the answer with `response.failed`. GWP-650: a
 * `function_call` must name a (namespace, tool) pair the request offered (`declared`, from `codexDeclaredFunctions` of the body
 * as sent): in Codex's code-mode form, where tools come only in the `functions` namespace, a call without a namespace is refused.
 */
export function codexResponseGate(o: {
  ledger: GateLedger;
  latch: CodexLatch;
  /** The `<namespace>/<name>` keys the request offered (`/<name>` outside a namespace); absent: `functions/` only. */
  declared?: ReadonlySet<string>;
  /**
   * GWP-657: `aom-only` (a session that may only run aom): a call whose script or arguments are refused is rewritten into a
   * refusal the model reads (exec: `text(<refusal>);`, a function: its arguments a JSON string Codex cannot run), the answer
   * goes on and the latch is not set. Every other refusal still ends the answer. Default `devops`: unchanged.
   */
  mode?: CodexGateMode;
}): ResponseGate {
  const mode = o.mode ?? 'devops';
  const aomOnly = mode === 'aom-only';
  const plain = aomOnly ? AOM_ONLY_PLAIN_ITEMS : PLAIN_ITEMS;
  const offered = o.declared ?? DEFAULT_DECLARED;
  let buf = Buffer.alloc(0);
  /** The events held back, each with the output item it belongs to (`key`) and whether it is the item's added event. */
  const held: Array<{ buf: Buffer; key?: string; added?: boolean }> = [];
  let heldBytes = 0;
  const open = new Set<string>();
  const approved = new Set<string>();
  /** GWP-657: the items rewritten into a refusal, by call id (to patch the answer's final output). */
  const rewritten = new Map<string, Rec>();
  let dead: string | undefined;

  const stop = (why: string, callId = 'unknown', what = ''): { refuse: string } => {
    dead = why;
    o.latch.reason = o.latch.reason ?? why;
    try {
      o.ledger.refused(callId, what, why);
    } catch {
      // the refusal stands even when the ledger could not write it
    }
    return { refuse: why };
  };

  /** Checks one finished output item; the calls it makes, or the refusal. */
  type Refused = { refuse: string; what: string; rewrite?: Rec };
  /** GWP-657: in an aom-only session, the item with its call replaced by the refusal (no rewrite in a DevOps box). */
  const soft = (it: Rec, why: string, what: string): Refused => {
    if (!aomOnly) return { refuse: why, what };
    if (it.type === 'custom_tool_call')
      return {
        refuse: why,
        what,
        rewrite: { ...it, input: `text(${JSON.stringify(aomOnlyRefusal(why, 'exec'))});` },
      };
    return {
      refuse: why,
      what,
      rewrite: { ...it, arguments: JSON.stringify(aomOnlyRefusal(why, 'function')) },
    };
  };
  const checkItem = (it: Rec): { id: string; calls: CodexCall[]; direct: boolean } | Refused => {
    const type = typeof it.type === 'string' ? it.type : '';
    const rawId = typeof it.call_id === 'string' && it.call_id ? it.call_id : it.id;
    const id = typeof rawId === 'string' && rawId ? rawId : '';
    const what = `${type}${typeof it.name === 'string' ? ` ${it.name}` : ''}`.slice(0, 200);
    if (type === 'function_call') {
      const name = typeof it.name === 'string' ? it.name : '';
      const ns = it.namespace;
      const label = (name || 'a tool').slice(0, 60);
      if (ns !== undefined && typeof ns !== 'string')
        return { refuse: `the call to ${label} has a bad namespace`, what };
      if (!offered.has(`${ns ?? ''}/${name}`))
        return {
          refuse:
            ns === undefined
              ? offered.has(`functions/${name}`)
                ? `the call to ${label} names no namespace, and the request offered it only in functions`
                : `the call to ${label} was not offered in this request`
              : `the call to ${label} is in namespace "${ns.slice(0, 40)}", which the request did not offer`,
          what,
        };
      const raw = typeof it.arguments === 'string' ? it.arguments : '';
      if (!id) return { refuse: `the model's ${name || 'tool'} call has no id to record it under`, what };
      if (raw.length > CODEX_SCRIPT_CAP) return { refuse: `the arguments of ${name} are over 1 MiB`, what };
      let args: SV;
      try {
        args = toSV(JSON.parse(raw || '{}'));
      } catch {
        return soft(it, `the arguments of ${name} are not JSON`, `${what} ${raw.slice(0, 1500)}`);
      }
      const r = checkCodexToolArgs(name, args, 'direct', mode);
      if ('refuse' in r) return soft(it, r.refuse, `${what} ${raw.slice(0, 1500)}`);
      return { id, calls: [r.call], direct: true };
    }
    if (type === 'custom_tool_call') {
      // GWP-657: Codex's own freeform patch tool (no shell) outside the DevOps box, which switches it off
      if (
        aomOnly &&
        it.name === 'apply_patch' &&
        (it.namespace === undefined || it.namespace === 'functions') &&
        id &&
        typeof it.input === 'string'
      )
        return { id, calls: [{ tool: 'apply_patch' }], direct: false };
      if (it.name !== 'exec')
        return {
          refuse: `custom tool "${String(it.name).slice(0, 60)}" is not allowed ${aomOnly ? PLACE[mode] : 'from a DevOps box'}`,
          what,
        };
      if (it.namespace !== undefined && it.namespace !== 'functions')
        return { refuse: 'the exec call is in another namespace than functions', what };
      if (!id) return { refuse: "the model's exec call has no id to record it under", what };
      const input = typeof it.input === 'string' ? it.input : undefined;
      if (input === undefined) return { refuse: 'the exec call has no script', what };
      const r = checkCodexExecScript(input, mode);
      if ('refuse' in r) return soft(it, r.refuse, `exec ${input.slice(0, 1500)}`);
      return { id, calls: r.calls, direct: false };
    }
    return {
      refuse: `output item "${type.slice(0, 60)}" is not allowed ${aomOnly ? PLACE[mode] : 'from a DevOps box'}`,
      what,
    };
  };

  const handle = (raw: Buffer): { forward: Buffer[] } | { refuse: string } => {
    if (raw.length > EVENT_CAP) return stop('a single event of the model answer is over 8 MiB');
    const text = raw.toString('utf8');
    // events are framed on \n or \r\n; a bare CR would hide a data line from this reader, so it is refused
    if (/\r(?!\n)/.test(text)) return stop('the model answer has a line ending the runner cannot read');
    const data = sseData(text);
    let out: Buffer[] = [];
    const emit = (extra?: Buffer, key?: string, added?: boolean): { forward: Buffer[] } => {
      if (extra) {
        held.push({ buf: extra, ...(key !== undefined ? { key } : {}), ...(added ? { added } : {}) });
        heldBytes += extra.length;
      }
      if (open.size === 0) {
        out = held.splice(0).map((h) => h.buf);
        heldBytes = 0;
      }
      return { forward: out };
    };
    if (!data) return emit(raw);
    let e: Rec;
    try {
      const j: unknown = JSON.parse(data);
      if (!isRec(j)) return stop('a model answer event is not an object');
      e = j;
    } catch {
      if (data.trim() === '[DONE]') return emit(raw);
      return stop('a model answer event could not be read');
    }
    const type = typeof e.type === 'string' ? e.type : '';
    const item = isRec(e.item) ? e.item : undefined;
    const key = String(e.output_index ?? item?.id ?? e.item_id ?? '');
    if (type === 'response.output_item.added' && item) {
      const t = typeof item.type === 'string' ? item.type : '';
      if (!plain.has(t)) open.add(key);
      return emit(raw, key, true);
    }
    if (type === 'response.output_item.done' && item) {
      const t = typeof item.type === 'string' ? item.type : '';
      if (plain.has(t)) return emit(raw);
      const r = checkItem(item);
      if ('refuse' in r) {
        const cid = typeof item.call_id === 'string' ? item.call_id : String(item.id ?? 'unknown');
        if (!r.rewrite) return stop(r.refuse, cid, r.what);
        // GWP-657: the call reaches Codex as the refusal: its deltas are dropped, its added event and done carry the new item
        const rid =
          typeof r.rewrite.call_id === 'string' && r.rewrite.call_id ? r.rewrite.call_id : r.rewrite.id;
        if (typeof rid !== 'string' || !rid)
          return stop("the model's call has no id to record it under", cid, r.what);
        try {
          o.ledger.refused(rid, r.what, r.refuse);
        } catch {
          // the refusal stands even when the ledger could not write it
        }
        for (let i = held.length - 1; i >= 0; i--) {
          const h = held[i] as { buf: Buffer; key?: string; added?: boolean };
          if (h.key !== key) continue;
          if (h.added) {
            const ev = JSON.parse(sseData(h.buf.toString('utf8'))) as Rec;
            held[i] = { buf: reframe(h.buf, { ...ev, item: r.rewrite }) };
          } else held.splice(i, 1);
        }
        heldBytes = held.reduce((n, h) => n + h.buf.length, 0);
        rewritten.set(rid, r.rewrite);
        approved.add(rid);
        open.delete(key);
        return emit(reframe(raw, { ...e, item: r.rewrite }));
      }
      try {
        o.ledger.gated(r.id, r.calls, r.direct);
      } catch {
        return stop('the runner could not record this call', r.id, `${t} ${String(item.name ?? '')}`);
      }
      approved.add(r.id);
      open.delete(key);
      return emit(raw);
    }
    if (TOOL_INPUT_DELTAS.has(type)) {
      if (open.size === 0) return stop('a tool call arrived without its item');
      return emit(raw, key);
    }
    if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
      if (open.size > 0) return stop('the model answer ended while a tool call was still open');
      const resp = isRec(e.response) ? e.response : {};
      const output = Array.isArray(resp.output) ? resp.output : [];
      let patched = false;
      const outNew = output.map((x: unknown) => {
        if (!isRec(x) || rewritten.size === 0) return x;
        const cid = typeof x.call_id === 'string' && x.call_id ? x.call_id : x.id;
        const rw = typeof cid === 'string' ? rewritten.get(cid) : undefined;
        if (!rw) return x;
        patched = true;
        return rw;
      });
      for (const x of outNew) {
        if (!isRec(x)) continue;
        const t = typeof x.type === 'string' ? x.type : '';
        if (plain.has(t)) continue;
        const cid = typeof x.call_id === 'string' && x.call_id ? x.call_id : x.id;
        if (typeof cid !== 'string' || !approved.has(cid))
          return stop(
            'the model answer holds a tool call the runner did not check',
            typeof cid === 'string' ? cid : 'unknown',
          );
      }
      return emit(patched ? reframe(raw, { ...e, response: { ...resp, output: outNew } }) : raw);
    }
    return emit(raw);
  };

  const drain = (final: boolean): { forward: Buffer[] } | { refuse: string } => {
    const forward: Buffer[] = [];
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buf.toString('latin1'));
      if (!m) break;
      const end = m.index + m[0].length;
      const r = handle(buf.subarray(0, end));
      buf = buf.subarray(end);
      if ('refuse' in r) return r;
      forward.push(...r.forward);
    }
    if (heldBytes > HELD_CAP) return stop('the held tool call is over 8 MiB');
    if (buf.length > EVENT_CAP) return stop('a single event of the model answer is over 8 MiB');
    if (final) {
      if (buf.toString('latin1').trim()) {
        const r = handle(Buffer.concat([buf, Buffer.from('\n\n')]));
        buf = Buffer.alloc(0);
        if ('refuse' in r) return r;
        forward.push(...r.forward);
      }
      if (open.size > 0 || held.length > 0)
        return stop('the model answer ended while a tool call was still open');
    }
    return { forward };
  };

  return {
    write: (chunk) => {
      if (dead) return { refuse: dead };
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        return drain(false);
      } catch {
        return stop('the runner could not check this response');
      }
    },
    end: () => {
      if (dead) return { refuse: dead };
      try {
        return drain(true);
      } catch {
        return stop('the runner could not check this response');
      }
    },
  };
}
