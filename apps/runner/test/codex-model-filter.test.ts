import { CODEX_DEVOPS_TOOL_FORM_REFUSED } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { CodexLatch } from '../src/box/codex-exec-gate.ts';
import {
  codexAomOnlyRequestFilter,
  codexDeclaredFunctions,
  providerRequestFilter,
} from '../src/box/model-filter.ts';
import { strictParse } from '../src/box/strict-json.ts';

/** GWP-622: the Codex profile of the Responses filter (additional_tools, the exec custom tool, the allow list). */

const P = { maxDepth: 64, maxNodes: 2_000_000 };
const parse = (v: unknown) => strictParse(Buffer.from(JSON.stringify(v)), P);

const EXEC = { type: 'custom', name: 'exec', description: 'run js', format: { type: 'text' } };
const WAIT = {
  type: 'function',
  name: 'wait',
  description: 'wait',
  parameters: { type: 'object', properties: {} },
};
const req = (tools: unknown[], extra: object = {}) => ({
  model: 'gpt-6-sol',
  stream: true,
  input: [
    { type: 'additional_tools', role: 'developer', tools },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
  ],
  ...extra,
});
const run = (
  body: unknown,
  o: { profile?: 'codex'; latch?: CodexLatch } = { profile: 'codex' },
  headers: Record<string, string> = {},
) => providerRequestFilter({ dialect: 'openai-responses', ...o })(parse(body), headers, '/v1/responses');
const refusal = (r: ReturnType<typeof run>): string => ('refuse' in r ? r.refuse : '');

describe('codex profile: additional_tools', () => {
  it('accepts exec and wait', () => {
    expect(run(req([EXEC, WAIT]))).toHaveProperty('body');
  });
  it('refuses a second custom tool, web_search, mcp, local_shell and a bad namespace', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ type: 'custom', name: 'apply_patch' }, /custom tool "apply_patch"/],
      [{ type: 'web_search' }, /web_search/],
      [{ type: 'mcp', server_url: 'x' }, /mcp/],
      [{ type: 'local_shell' }, /local_shell/],
      [{ type: 'namespace', name: 'functions', tools: [{ type: 'mcp', server_url: 'x' }] }, /mcp/],
      [
        { type: 'namespace', name: 'functions', tools: [{ type: 'namespace', name: 'm', tools: [] }] },
        /namespace/,
      ],
    ];
    for (const [tool, why] of cases) expect(refusal(run(req([EXEC, tool])))).toMatch(why);
  });
  it('refuses a non-developer role and an unknown key in the exec tool', () => {
    expect(
      refusal(run({ ...req([EXEC]), input: [{ type: 'additional_tools', role: 'user', tools: [EXEC] }] })),
    ).toMatch(/developer/);
    expect(refusal(run(req([{ ...EXEC, extra: 1 }])))).toMatch(/unknown field/);
  });
  it('checks top-level tools by the same list', () => {
    expect(run({ model: 'm', tools: [WAIT], input: 'x' })).toHaveProperty('body');
    expect(refusal(run({ model: 'm', tools: [{ type: 'custom', name: 'zzz' }], input: 'x' }))).toMatch(/zzz/);
  });
});

const fn = (name: string) => ({
  type: 'function',
  name,
  description: 'd',
  strict: false,
  parameters: { type: 'object' },
});
const tools = (r: ReturnType<typeof run>) =>
  (('body' in r ? r.body : {}) as { input: Array<{ type: string; tools?: unknown[] }> }).input[0]?.tools;

describe('codex profile: the real Codex 0.163 / 0.180 request shape (namespaces)', () => {
  const real = [
    {
      type: 'namespace',
      name: 'functions',
      description: 'd',
      tools: [EXEC, WAIT, fn('request_user_input'), fn('list_agent_models')],
    },
    { type: 'namespace', name: 'clock', description: 'd', tools: [fn('sleep')] },
    {
      type: 'namespace',
      name: 'collaboration',
      description: 'd',
      tools: [
        {
          ...fn('spawn_agent'),
          parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } },
        },
      ],
    },
  ];
  it('keeps exec and wait, strips the other function tools and the empty namespaces', () => {
    const r = run({
      ...req([]),
      input: [{ type: 'additional_tools', id: 'at_1', role: 'developer', tools: real }],
    });
    expect(tools(r)).toEqual([
      { type: 'namespace', name: 'functions', description: 'd', tools: [EXEC, WAIT] },
    ]);
  });
  it('drops an allowed tool name offered in a namespace other than functions', () => {
    const r = run({
      ...req([]),
      input: [
        {
          type: 'additional_tools',
          id: 'at_1',
          role: 'developer',
          tools: [
            { type: 'namespace', name: 'other', description: 'd', tools: [EXEC] },
            { type: 'namespace', name: 'functions', description: 'd', tools: [WAIT] },
          ],
        },
      ],
    });
    expect(tools(r)).toEqual([{ type: 'namespace', name: 'functions', description: 'd', tools: [WAIT] }]);
  });
  it('refuses a function_call history item from another namespace', () => {
    const call = { type: 'function_call', call_id: 'c', name: 'wait', arguments: '{}', namespace: 'other' };
    expect(refusal(run({ model: 'gpt-6-sol', input: [call] }))).toMatch(/namespace/);
  });
  it('GWP-650: drops every namespace other than functions whole, whatever it holds (web_search, mcp, a bad shape)', () => {
    for (const other of [
      { type: 'namespace', name: 'n', tools: [{ type: 'mcp', server_url: 'x' }] },
      { type: 'namespace', name: 'search', description: 'd', tools: [{ type: 'web_search' }] },
      { type: 'namespace', name: 'x', tools: [{ type: 'namespace', name: 'm', tools: [] }] },
      { type: 'namespace', name: 'y', tools: 'not a list' },
      { type: 'namespace', tools: [WAIT] },
    ]) {
      const r = run(
        req([other, { type: 'namespace', name: 'functions', description: 'd', tools: [EXEC, WAIT] }]),
      );
      expect(r).toHaveProperty('body');
      expect(tools(r)).toEqual([
        { type: 'namespace', name: 'functions', description: 'd', tools: [EXEC, WAIT] },
      ]);
    }
    // the same at the top level of the request
    const top = run({
      model: 'm',
      tools: [
        { type: 'namespace', name: 'clock', tools: [fn('sleep')] },
        { type: 'namespace', name: 'functions', tools: [WAIT] },
      ],
      input: 'x',
    });
    expect(('body' in top ? top.body : {}) as Record<string, unknown>).toMatchObject({
      tools: [{ type: 'namespace', name: 'functions', tools: [WAIT] }],
    });
  });
  it('still refuses a non-function tool inside a namespace', () => {
    const bad = [{ type: 'namespace', name: 'functions', tools: [EXEC, { type: 'web_search' }] }];
    expect(refusal(run(req(bad)))).toMatch(/web_search/);
  });
  it('drops the internal message key and stream_options (an object only)', () => {
    const msg = {
      type: 'message',
      id: 'm1',
      role: 'user',
      content: [{ type: 'input_text', text: 'hi' }],
      internal_chat_message_metadata_passthrough: { a: 1 },
    };
    const r = run({
      model: 'gpt-6-sol',
      stream: true,
      stream_options: { include_obfuscation: false },
      input: [msg],
    });
    const b = ('body' in r ? r.body : {}) as Record<string, unknown>;
    expect(b.stream_options).toBeUndefined();
    expect(JSON.stringify(b.input)).not.toContain('internal_chat_message');
    expect(refusal(run({ model: 'm', stream_options: 'x', input: 'x' }))).toMatch(/stream_options/);
  });
  it('drops the internal passthrough key from tool calls and tool outputs too (the second request of a shift)', () => {
    const meta = { internal_chat_message_metadata_passthrough: { turn: 1 } };
    const items = [
      { type: 'function_call', call_id: 'f1', name: 'wait', arguments: '{}', ...meta },
      { type: 'function_call_output', call_id: 'f1', output: 'ok', ...meta },
      { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'text(1);', ...meta },
      { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok', ...meta },
    ];
    const r = run({ model: 'gpt-6-sol', stream: true, input: items });
    expect(r).toHaveProperty('body');
    const input = ('body' in r ? r.body : {}) as { input: Array<Record<string, unknown>> };
    expect(input.input).toHaveLength(4);
    for (const it of input.input) expect(it).not.toHaveProperty('internal_chat_message_metadata_passthrough');
    expect(input.input.map((i) => i.type)).toEqual(items.map((i) => i.type));
  });
  it('without the codex profile the passthrough key is still refused', () => {
    const call = {
      type: 'function_call',
      call_id: 'f1',
      name: 'wait',
      arguments: '{}',
      internal_chat_message_metadata_passthrough: {},
    };
    expect(refusal(run({ model: 'gpt-5', input: [call] }, {}))).not.toBe('');
  });
  it('a plain function-tool request (gpt-5) keeps its allowed tools and loses the others', () => {
    const r = run({
      model: 'gpt-5',
      tools: [fn('shell_command'), fn('apply_patch'), fn('weird')],
      input: 'x',
    });
    const t = ('body' in r ? r.body : {}) as { tools: Array<{ name: string }> };
    expect(t.tools.map((x) => x.name)).toEqual(['shell_command', 'apply_patch']);
  });
  it('a function call may carry a namespace string', () => {
    const call = {
      type: 'function_call',
      call_id: 'c',
      name: 'wait',
      arguments: '{}',
      namespace: 'functions',
    };
    expect(run({ model: 'm', input: [call] })).toHaveProperty('body');
    expect(refusal(run({ model: 'm', input: [{ ...call, namespace: 1 }] }))).toMatch(/namespace/);
  });
});

describe('codex profile: history items', () => {
  const hist = (items: unknown[]) => ({ model: 'm', input: items });
  it('accepts an exec call and its output, refuses another custom call', () => {
    const call = { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'text(1);' };
    const out = { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' };
    expect(run(hist([call, out]))).toHaveProperty('body');
    expect(refusal(run(hist([{ ...call, name: 'exec2' }])))).toMatch(/exec call/);
  });
  it('refuses a function call outside the list', () => {
    expect(
      refusal(run(hist([{ type: 'function_call', call_id: 'c', name: 'shell', arguments: '{}' }]))),
    ).toMatch(/allow list/);
  });
});

describe('codex profile: header, latch and the unchanged default', () => {
  it('forwards the Lite header only as true and only under the profile', () => {
    const h = 'x-openai-internal-codex-responses-lite';
    const body = { model: 'm', input: 'x' };
    const ok = run(body, { profile: 'codex' }, { [h]: 'true' });
    expect('headers' in ok && ok.headers[h]).toBe('true');
    const bad = run(body, { profile: 'codex' }, { [h]: 'false' });
    expect('headers' in bad && bad.headers[h]).toBeUndefined();
    const plain = run(body, {}, { [h]: 'true' });
    expect('headers' in plain && plain.headers[h]).toBeUndefined();
  });
  it('refuses every request once the latch is set', () => {
    const latch = new CodexLatch();
    const f = { profile: 'codex' as const, latch };
    expect(run({ model: 'm', input: 'x' }, f)).toHaveProperty('body');
    latch.reason = 'the runner refused a call';
    expect(refusal(run({ model: 'm', input: 'x' }, f))).toBe('the runner refused a call');
  });
  it('without the profile the same request is refused as before', () => {
    expect(refusal(run(req([EXEC, WAIT]), {}))).toMatch(/unknown input item "additional_tools"/);
    expect(refusal(run({ model: 'm', tools: [EXEC], input: 'x' }, {}))).toMatch(/never allowed/);
  });
});

describe('modelProxyPlan with the Codex profile', () => {
  const cred = {
    kind: 'provider',
    provider: 'openai',
    apiKey: 'K',
    baseUrl: 'https://api.openai.com',
    model: 'gpt-6-sol',
    source: 'workstation',
  } as const;
  it('adds the profile filter and the gate only when asked; the default route has neither', async () => {
    const { modelProxyPlan } = await import('../src/box/launch.ts');
    const { codexResponseGate } = await import('../src/box/codex-exec-gate.ts');
    const plain = modelProxyPlan(cred);
    expect(plain.route.responseGate).toBeUndefined();
    const f = plain.route.requestFilter as NonNullable<typeof plain.route.requestFilter>;
    expect('refuse' in f(parse(req([EXEC, WAIT])), {}, '/v1/responses')).toBe(true);
    const latch = new CodexLatch();
    const codex = modelProxyPlan(cred, undefined, {
      profile: 'codex',
      latch,
      responseGate: () => codexResponseGate({ ledger: { gated: () => {}, refused: () => {} }, latch }),
    });
    expect(codex.route.responseGate).toBeTypeOf('function');
    const g = codex.route.requestFilter as NonNullable<typeof codex.route.requestFilter>;
    expect('body' in g(parse(req([EXEC, WAIT])), {}, '/v1/responses')).toBe(true);
  });
  it('the Codex exit error and the instructions note name the gate and the form', async () => {
    const { CODEX_EXEC_FORM_NOTE } = await import('../src/adapters/codex.ts');
    expect(CODEX_DEVOPS_TOOL_FORM_REFUSED).toMatch(/refused a Codex tool call/);
    expect(CODEX_DEVOPS_TOOL_FORM_REFUSED).not.toMatch(/cannot read/);
    expect(CODEX_EXEC_FORM_NOTE).toContain('tools.exec_command');
    expect(CODEX_EXEC_FORM_NOTE).toContain('Any other script ends the shift');
  });
});

describe('GWP-650: codexDeclaredFunctions (the calls a request offered)', () => {
  it('the code-mode form: functions/<name> for the function tools in the functions namespace, nothing else', () => {
    const sent = parse({
      model: 'gpt-6-sol',
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'functions', tools: [EXEC, WAIT, fn('exec_command')] }],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    });
    expect([...codexDeclaredFunctions(sent)].sort()).toEqual(['functions/exec_command', 'functions/wait']);
  });
  it('the plain form: /<name> for top-level function tools; both forms together', () => {
    expect([
      ...codexDeclaredFunctions(parse({ model: 'gpt-5', tools: [fn('shell_command')], input: 'x' })),
    ]).toEqual(['/shell_command']);
    const both = parse({
      model: 'm',
      tools: [fn('shell_command'), { type: 'namespace', name: 'functions', tools: [WAIT] }],
      input: [{ type: 'additional_tools', role: 'developer', tools: [fn('wait')] }],
    });
    expect([...codexDeclaredFunctions(both)].sort()).toEqual(['/shell_command', '/wait', 'functions/wait']);
  });
  it('another namespace offers nothing; a body that is not an object offers nothing', () => {
    expect(
      codexDeclaredFunctions(
        parse({ model: 'm', tools: [{ type: 'namespace', name: 'clock', tools: [fn('sleep')] }] }),
      ).size,
    ).toBe(0);
    expect(codexDeclaredFunctions(null).size).toBe(0);
  });
});

describe('GWP-657: codexAomOnlyRequestFilter (the request side of an aom-only Codex session)', () => {
  it('forwards the body unchanged and drops credentials, cookies, encodings and hop-by-hop headers', () => {
    const body = { model: 'gpt-6-sol', tools: [{ type: 'web_search' }], stream: true, input: [] };
    const r = codexAomOnlyRequestFilter()(body, {
      authorization: 'Bearer secret',
      'x-api-key': 'k',
      cookie: 'c=1',
      'accept-encoding': 'zstd, gzip',
      connection: 'keep-alive',
      'proxy-authorization': 'p',
      upgrade: 'websocket',
      'content-length': '12',
      'content-type': 'text/plain',
      'chatgpt-account-id': 'acct-1',
      originator: 'codex_exec',
      'x-multi': ['a', 'b'],
      'x-bad': 'a\u0001b',
    });
    if ('refuse' in r) throw new Error(r.refuse);
    expect(r.body).toBe(body);
    expect(r.headers).toEqual({
      'content-type': 'application/json',
      'chatgpt-account-id': 'acct-1',
      originator: 'codex_exec',
    });
  });
});
