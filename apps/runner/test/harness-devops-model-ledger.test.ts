import { describe, expect, it } from 'vitest';
import { CODEX_BOX_OVERRIDES, CODEX_SHELL_TOOLS, codexLedgerCommand } from '../src/adapters/codex.ts';
import { GEMINI_SHELL_TOOLS } from '../src/adapters/gemini.ts';
import {
  PROVIDER_DROPPED,
  PROVIDER_LISTS,
  type ProviderDialect,
  providerRequestFilter,
} from '../src/box/model-filter.ts';
import { type LedgerCommandOf, type LedgerDialect, ModelLedger } from '../src/box/model-ledger.ts';
import { strictParse } from '../src/box/strict-json.ts';

/**
 * GWP-576: the audited model route of the Gemini CLI and Codex DevOps boxes, in the style of the opencode route tests
 * (provider-model-route.test.ts): the request filter passes the requests these CLIs send and refuses everything else, and the
 * ledger writes the same DevOps audit entries for their shell tools (`run_shell_command`; Codex's `shell`, `shell_command`,
 * `exec_command`, read through `codexLedgerCommand`).
 */

const P = { maxDepth: 64, maxNodes: 2_000_000 };
const parse = (s: string) => strictParse(Buffer.from(s), P);
const NOW = () => new Date('2026-12-24T10:00:00.000Z');

const SHAPE = (rule: string, command: string) => ({
  at: '2026-12-24T10:00:00.000Z',
  sessionRef: 's1',
  kind: 'shift',
  shiftKind: 'devops',
  decision: 'allowed',
  rule,
  command,
});

const ledger = (dialect: LedgerDialect, shellTools: readonly string[], commandOf?: LedgerCommandOf) => {
  const got: unknown[] = [];
  const l = new ModelLedger({
    audit: (e) => got.push(...e),
    sessionRef: 's1',
    shiftKind: 'devops',
    now: NOW,
    dialect,
    shellTools,
    ...(commandOf ? { commandOf } : {}),
  });
  return { l, got };
};

const json = (l: ModelLedger, body: unknown): void => {
  const sink = l.observer().response?.(200, { 'content-type': 'application/json' });
  sink?.write(Buffer.from(JSON.stringify(body)));
  sink?.end();
};

const sse = (l: ModelLedger, events: unknown[]): void => {
  const sink = l.observer().response?.(200, { 'content-type': 'text/event-stream' });
  sink?.write(Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')));
  sink?.end();
};

const call = (call_id: string, name: string, args: unknown) => ({
  type: 'function_call',
  call_id,
  name,
  arguments: JSON.stringify(args),
});

describe('codexLedgerCommand', () => {
  it('reads a command string, a unified-exec cmd string, and an argv joined shell-quoted', () => {
    expect(codexLedgerCommand({ command: 'docker ps' })).toBe('docker ps');
    expect(codexLedgerCommand({ cmd: 'ls -la /srv', yield_time_ms: 1000 })).toBe('ls -la /srv');
    expect(codexLedgerCommand({ command: ['bash', '-lc', 'echo hi && rm -rf /x'] })).toBe(
      "bash -lc 'echo hi && rm -rf /x'",
    );
    expect(codexLedgerCommand({ command: ['echo', "it's"] })).toBe(`echo 'it'\\''s'`);
    expect(codexLedgerCommand({ command: ['git', 'status', '--short'] })).toBe('git status --short');
  });

  it('a command string wins over cmd', () => {
    expect(codexLedgerCommand({ command: 'a', cmd: 'b' })).toBe('a');
  });

  it('returns undefined for a call that is not a shell command', () => {
    expect(codexLedgerCommand({})).toBeUndefined();
    expect(codexLedgerCommand({ plan: [{ step: 'x', status: 'pending' }] })).toBeUndefined();
    expect(codexLedgerCommand({ path: '/etc/passwd' })).toBeUndefined();
    expect(codexLedgerCommand({ command: ['ls', 3] })).toBeUndefined();
    expect(codexLedgerCommand({ command: 42 })).toBeUndefined();
  });

  it('the box overrides hold only keys Codex 0.163 and 0.180 know (strict-config stops on local_shell and include_apply_patch_tool)', () => {
    expect(CODEX_BOX_OVERRIDES.map(([k]) => k)).toEqual([
      'features.code_mode',
      'features.apply_patch_freeform',
      'features.multi_agent',
      'features.sleep_tool',
      'features.goals',
    ]);
    expect(CODEX_BOX_OVERRIDES.every(([, v]) => v === false)).toBe(true);
  });

  it('the Codex shell tools are the three shell function names', () => {
    expect([...CODEX_SHELL_TOOLS]).toEqual(['shell', 'shell_command', 'exec_command']);
  });
});

describe('LedgerOptions.commandOf', () => {
  it('is used when set: an argv command and a cmd string are recorded', () => {
    const { l, got } = ledger('openai-responses', CODEX_SHELL_TOOLS, codexLedgerCommand);
    json(l, {
      output: [
        call('c1', 'shell', { command: ['bash', '-lc', 'docker ps'] }),
        call('c2', 'exec_command', { cmd: 'df -h' }),
      ],
    });
    expect(got).toEqual([
      SHAPE('proxy:requested c1', "bash -lc 'docker ps'"),
      SHAPE('proxy:requested c2', 'df -h'),
    ]);
  });

  it('a commandOf that finds nothing records [no command] (the call is still in the audit)', () => {
    const { l, got } = ledger('openai-responses', ['shell'], () => undefined);
    json(l, { output: [call('c1', 'shell', { command: 'ls' })] });
    expect(got).toEqual([SHAPE('proxy:requested c1', '[no command]')]);
  });

  it('without it the default reading is unchanged: only a command string', () => {
    const { l, got } = ledger('openai-responses', CODEX_SHELL_TOOLS);
    json(l, {
      output: [
        call('c1', 'shell', { command: 'uptime' }),
        call('c2', 'shell', { command: ['bash', '-lc', 'uptime'] }),
        call('c3', 'exec_command', { cmd: 'uptime' }),
      ],
    });
    expect(got).toEqual([
      SHAPE('proxy:requested c1', 'uptime'),
      SHAPE('proxy:requested c2', '[no command]'),
      SHAPE('proxy:requested c3', '[no command]'),
    ]);
  });

  it('is used on the Anthropic dialect too (a streamed tool_use input)', () => {
    const { l, got } = ledger('anthropic', ['Bash'], (a) => (typeof a.cmd === 'string' ? a.cmd : undefined));
    sse(l, [
      { type: 'message_start', message: { id: 'm1', model: 'c', usage: { input_tokens: 1 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"cmd":"whoami"}' },
      },
      { type: 'content_block_stop', index: 0 },
    ]);
    expect(got).toEqual([SHAPE('proxy:requested tu1', 'whoami')]);
  });
});

const run = (d: ProviderDialect, body: string) =>
  providerRequestFilter({ dialect: d })(parse(body), {}, '/x');
const refusal = (d: ProviderDialect, body: string): string => {
  const r = run(d, body);
  expect('refuse' in r).toBe(true);
  return (r as { refuse: string }).refuse;
};

const SHELL_FN = (name: string, props: string) =>
  `{"type":"function","name":"${name}","description":"d","strict":false,"parameters":{"type":"object","properties":${props}}}`;

describe('Codex on the Responses route', () => {
  it('the filter passes a Codex turn with function shell tools, a call and its output', () => {
    const body = `{"model":"gpt-5-codex","instructions":"x","stream":true,"store":false,"parallel_tool_calls":false,
      "include":["reasoning.encrypted_content"],"prompt_cache_key":"k","reasoning":{"effort":"medium","summary":"auto"},
      "tool_choice":"auto",
      "tools":[${SHELL_FN('shell', '{"command":{"type":"array","items":{"type":"string"}}}')},
        ${SHELL_FN('exec_command', '{"cmd":{"type":"string"}}')},
        ${SHELL_FN('update_plan', '{"plan":{"type":"array"}}')}],
      "input":[{"type":"message","role":"developer","content":[{"type":"input_text","text":"sys"}]},
        {"type":"message","role":"user","content":[{"type":"input_text","text":"list containers"}]},
        {"type":"function_call","call_id":"c1","name":"shell","arguments":"{\\"command\\":[\\"docker\\",\\"ps\\"]}"},
        {"type":"function_call_output","call_id":"c1","output":"ok"}]}`;
    expect('body' in run('openai-responses', body)).toBe(true);
  });

  it('the filter refuses the tools the box overrides switch off: freeform apply_patch, local_shell, web search', () => {
    expect(
      refusal(
        'openai-responses',
        '{"tools":[{"type":"custom","name":"apply_patch","format":{"type":"grammar"}}]}',
      ),
    ).toMatch(/never/);
    expect(refusal('openai-responses', '{"tools":[{"type":"local_shell"}]}')).toMatch(/never/);
    expect(refusal('openai-responses', '{"tools":[{"type":"web_search"}]}')).toMatch(/never/);
    expect(
      refusal('openai-responses', '{"input":[{"type":"local_shell_call","call_id":"x","action":{}}]}'),
    ).toMatch(/never/);
    expect(refusal('openai-responses', '{"previous_response_id":"r"}')).toMatch(/never/);
  });

  it('the ledger records each Codex shell call (stream and JSON), skips other tools, and adds result-seen', () => {
    const { l, got } = ledger('openai-responses', CODEX_SHELL_TOOLS, codexLedgerCommand);
    sse(l, [
      { type: 'response.created', response: {} },
      {
        type: 'response.output_item.done',
        item: call('c1', 'shell', { command: ['bash', '-lc', 'docker ps'] }),
      },
      { type: 'response.output_item.done', item: call('c2', 'update_plan', { plan: [] }) },
      { type: 'response.output_item.done', item: call('c3', 'shell_command', { command: 'id' }) },
    ]);
    json(l, { output: [call('c4', 'exec_command', { cmd: 'ls /opt/tools' })] });
    l.observer().request?.(
      parse('{"input":[{"type":"function_call_output","call_id":"c1","output":"x"}]}'),
      '',
    );
    expect(got).toEqual([
      SHAPE('proxy:requested c1', "bash -lc 'docker ps'"),
      SHAPE('proxy:requested c3', 'id'),
      SHAPE('proxy:requested c4', 'ls /opt/tools'),
      SHAPE('proxy:result-seen c1', ''),
    ]);
  });
});

describe('client_metadata on the Responses route (Codex sends it on every request)', () => {
  it('is checked as an object and dropped before the request goes upstream; the rest is unchanged', () => {
    expect(PROVIDER_DROPPED['openai-responses']).toEqual(['client_metadata']);
    const r = run(
      'openai-responses',
      '{"model":"m","client_metadata":{"x-codex-installation-id":"abc","n":1},"input":[{"role":"user","content":"hi"}]}',
    );
    expect('body' in r).toBe(true);
    const body = (r as { body: Record<string, unknown> }).body;
    expect(Object.keys(body)).toEqual(['model', 'input']);
    expect(JSON.stringify(body)).not.toContain('installation');
  });

  it('a request without it passes as the same value', () => {
    const v = parse('{"model":"m","input":[]}');
    const r = providerRequestFilter({ dialect: 'openai-responses' })(v, {}, '/x');
    expect((r as { body: unknown }).body).toBe(v);
  });

  it('a client_metadata that is not an object is refused; the other keys and dialects stay strict', () => {
    expect(refusal('openai-responses', '{"client_metadata":"x"}')).toMatch(/must be an object/);
    expect(refusal('openai-responses', '{"client_metadata":{},"other":1}')).toMatch(
      /unknown request key "other"/,
    );
    expect(refusal('openai-chat', '{"messages":[],"client_metadata":{}}')).toMatch(/unknown request key/);
    expect(refusal('gemini', '{"contents":[],"client_metadata":{}}')).toMatch(/unknown request key/);
    expect(PROVIDER_LISTS['openai-responses'].topKeys).not.toContain('client_metadata');
  });
});

describe('Codex shell calls on the chat route', () => {
  it('the filter passes a chat turn with a function shell tool and refuses a non-function tool', () => {
    const ok = `{"model":"m","stream":true,
      "tools":[{"type":"function","function":{"name":"shell","parameters":{"type":"object"}}}],
      "messages":[{"role":"user","content":"hi"},
        {"role":"assistant","content":null,"tool_calls":[{"id":"t1","type":"function","function":{"name":"shell","arguments":"{}"}}]},
        {"role":"tool","tool_call_id":"t1","content":"ok"}]}`;
    expect('body' in run('openai-chat', ok)).toBe(true);
    expect(refusal('openai-chat', '{"messages":[],"tools":[{"type":"local_shell"}]}')).toMatch(/never/);
  });

  it('the ledger reads the argv of a chat tool call through commandOf, then result-seen', () => {
    const { l, got } = ledger('openai-chat', CODEX_SHELL_TOOLS, codexLedgerCommand);
    json(l, {
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 't1',
                type: 'function',
                function: { name: 'shell', arguments: JSON.stringify({ command: ['echo', 'a b'] }) },
              },
              { id: 't2', type: 'function', function: { name: 'update_plan', arguments: '{}' } },
            ],
          },
        },
      ],
    });
    l.observer().request?.(parse('{"messages":[{"role":"tool","tool_call_id":"t1","content":"a b"}]}'), '');
    expect(got).toEqual([SHAPE('proxy:requested t1', "echo 'a b'"), SHAPE('proxy:result-seen t1', '')]);
  });
});

describe('the Gemini CLI on the Gemini route', () => {
  it('the filter passes a run_shell_command declaration and call; refuses search and code execution', () => {
    const ok = `{"contents":[{"role":"user","parts":[{"text":"hi"}]},
      {"role":"model","parts":[{"functionCall":{"name":"run_shell_command","args":{"command":"docker ps"}}}]},
      {"role":"user","parts":[{"functionResponse":{"name":"run_shell_command","response":{"output":"ok"}}}]}],
      "tools":[{"functionDeclarations":[{"name":"run_shell_command","parameters":{"type":"object"}}]}]}`;
    expect('body' in run('gemini', ok)).toBe(true);
    expect(refusal('gemini', '{"contents":[],"tools":[{"googleSearch":{}}]}')).toMatch(/never/);
    expect(refusal('gemini', '{"contents":[],"tools":[{"codeExecution":{}}]}')).toMatch(/never/);
  });

  it('the ledger records run_shell_command only (the default command reading), with and without ids', () => {
    expect([...GEMINI_SHELL_TOOLS]).toEqual(['run_shell_command']);
    const { l, got } = ledger('gemini', GEMINI_SHELL_TOOLS);
    sse(l, [
      {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: 'run_shell_command', args: { command: 'docker ps' }, id: 'g1' } },
                { functionCall: { name: 'read_file', args: { absolute_path: '/etc/hosts' } } },
              ],
            },
          },
        ],
      },
      {
        candidates: [
          { content: { parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'id' } } }] } },
        ],
      },
    ]);
    l.observer().request?.(
      parse(
        '{"contents":[{"role":"user","parts":[{"functionResponse":{"name":"run_shell_command","id":"g1","response":{}}}]}]}',
      ),
      '',
    );
    expect(got).toEqual([
      SHAPE('proxy:requested g1', 'docker ps'),
      SHAPE('proxy:requested gemini-1', 'id'),
      SHAPE('proxy:result-seen g1', ''),
    ]);
  });
});
