import { describe, expect, it } from 'vitest';
import {
  type CodexCall,
  CodexLatch,
  checkCodexExecScript,
  checkCodexToolArgs,
  codexResponseGate,
} from '../src/box/codex-exec-gate.ts';

const ok = (src: string): CodexCall[] => {
  const r = checkCodexExecScript(src);
  if ('refuse' in r) throw new Error(`refused: ${r.refuse}`);
  return r.calls;
};
const no = (src: string): string => {
  const r = checkCodexExecScript(src);
  if (!('refuse' in r)) throw new Error(`accepted: ${src}`);
  return r.refuse;
};

describe('exec form: accepted scripts', () => {
  it('one command, as in codex-real.test.ts', () => {
    const calls = ok(
      'const r = await tools.exec_command({cmd: "ls -la", login: false});\ntext(typeof r === "string" ? r : JSON.stringify(r));',
    );
    expect(calls).toEqual([{ tool: 'exec_command', command: 'ls -la' }]);
  });
  it('Promise.all of two commands keeps the source order', () => {
    expect(
      ok(
        'const rs = await Promise.all([tools.exec_command({cmd: "a"}), tools.exec_command({cmd: `b`})]);\ntext(JSON.stringify(rs));',
      ),
    ).toEqual([
      { tool: 'exec_command', command: 'a' },
      { tool: 'exec_command', command: 'b' },
    ]);
  });
  it('a pragma comment, a poll, a patch, a plan and an image', () => {
    const calls = ok(
      [
        '// @exec: {"yield_time_ms": 1000}',
        'const a = await tools.exec_command({cmd: "bash", tty: false, yield_time_ms: 500});',
        'const b = await tools.write_stdin({session_id: a.session_id, chars: ""});',
        'await tools.apply_patch("*** Begin Patch\\n*** End Patch");',
        'await tools.update_plan({plan: [{step: "x", status: "pending"}]});',
        'await tools.view_image({path: "/tmp/x.png"});',
        'text(a.output.trim());',
      ].join('\n'),
    );
    expect(calls.map((c) => c.tool)).toEqual([
      'exec_command',
      'write_stdin',
      'apply_patch',
      'update_plan',
      'view_image',
    ]);
  });
});

describe('exec form: refused scripts', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['parse error', 'const = ;', /does not parse/],
    ['shell key', 'await tools.exec_command({cmd: "ls", shell: "/bin/sh"});', /"shell" is not allowed/],
    ['tty true', 'await tools.exec_command({cmd: "bash", tty: true});', /"tty" must be false/],
    ['login true', 'await tools.exec_command({cmd: "ls", login: true});', /"login" must be false/],
    ['prefix_rule', 'await tools.exec_command({cmd: "ls", prefix_rule: ["ls"]});', /prefix_rule/],
    [
      'escalation',
      'await tools.exec_command({cmd: "ls", sandbox_permissions: "require_escalated"});',
      /no sandbox escalation/,
    ],
    ['unknown key', 'await tools.exec_command({cmd: "ls", foo: 1});', /"foo"/],
    ['template cmd', 'const a = "x"; await tools.exec_command({cmd: `${a}`});', /literal string/],
    ['variable cmd', 'const a = "x"; await tools.exec_command({cmd: a});', /literal string/],
    [
      'stdin input',
      'await tools.write_stdin({session_id: 1, chars: "rm -rf x\\n"});',
      /input is not allowed/,
    ],
    ['computed tools', 'const n = "exec_command"; await tools[n]({cmd: "ls"});', /tools/],
    ['computed literal tools', 'await tools["exec_command"]({cmd: "ls"});', /tools/],
    ['alias tools', 'const t = tools;', /"tools" is not allowed/],
    ['nested exec', 'await tools.exec("x");', /not on the Codex DevOps allow list/],
    ['mcp tool', 'await tools.mcp__a__b({});', /not on the Codex DevOps allow list/],
    ['agent tool', 'await tools.spawn_agent({});', /not on the Codex DevOps allow list/],
    ['ALL_TOOLS', 'text(JSON.stringify(ALL_TOOLS));', /"ALL_TOOLS" is not allowed/],
    ['globalThis', 'text(globalThis);', /"globalThis"/],
    ['eval', 'eval("1");', /may not be called|not allowed/],
    ['Function', 'const f = Function("return 1");', /may not be called|not allowed/],
    ['constructor', 'const r = await tools.exec_command({cmd: "ls"}); text(r.constructor);', /"constructor"/],
    [
      'computed constructor',
      'const r = await tools.exec_command({cmd: "ls"}); text(r["constructor"]);',
      /number/,
    ],
    ['setTimeout', 'setTimeout(() => 1, 1);', /may not be called|not allowed|ArrowFunction/],
    ['loop', 'for (const x of [1]) { text(x); }', /ForOfStatement/],
    ['if', 'if (true) { text(1); }', /IfStatement/],
    ['function', 'function f() {}', /FunctionDeclaration/],
    ['arrow', 'const f = () => 1;', /ArrowFunctionExpression/],
    ['try', 'try { text(1); } catch (e) {}', /TryStatement/],
    ['dynamic import', 'const m = await import("x");', /tools/],
    ['new', 'const a = new Map();', /NewExpression/],
    ['assignment', 'let a = 1; a = 2;', /AssignmentExpression/],
    ['use before declaration', 'text(a); const a = 1;', /"a" is not allowed here/],
    ['redeclaration', 'const a = 1; const a = 2;', /does not parse/],
    ['var', 'var a = 1;', /"var"/],
    ['optional call', 'await tools.exec_command?.({cmd: "ls"});', /tools/],
    ['spread arg', 'await tools.exec_command(...[{cmd: "ls"}]);', /exactly one argument/],
    ['spread object', 'await tools.exec_command({...{cmd: "ls"}});', /plain "key: value"/],
    ['shorthand', 'const cmd = "ls"; await tools.exec_command({cmd});', /plain "key: value"/],
    ['call not awaited', 'const p = tools.exec_command({cmd: "ls"});', /not allowed/],
    ['await elsewhere', 'text(await tools.exec_command({cmd: "ls"}));', /AwaitExpression/],
    ['regex', 'const r = /a/;', /regular expressions/],
    ['tagged template', 'const a = String.raw`x`;', /may not be called|not allowed/],
    ['lone plan with a variable', 'const a = 1; await tools.update_plan({plan: a});', /literally/],
    ['patch variable', 'const a = "x"; await tools.apply_patch(a);', /literal string/],
  ];
  for (const [name, src, why] of cases)
    it(name, () => {
      expect(no(src)).toMatch(why);
    });
  it('names the line of the first offending construct', () => {
    expect(no('const a = 1;\nconst b = 2;\nif (a) {}')).toMatch(/^exec script line 3:/);
  });
  it('refuses a script over 1 MiB', () => {
    expect(no(`text("${'a'.repeat(1024 * 1024)}");`)).toMatch(/over 1 MiB/);
  });
});

describe('direct function calls', () => {
  it('checks the same rules on JSON arguments', () => {
    expect(checkCodexToolArgs('exec_command', { cmd: 'ls' }, 'direct')).toEqual({
      call: { tool: 'exec_command', command: 'ls' },
    });
    expect(checkCodexToolArgs('exec_command', { cmd: 'ls', shell: '/bin/sh' }, 'direct')).toHaveProperty(
      'refuse',
    );
    expect(checkCodexToolArgs('wait', { cell_id: '1', terminate: true }, 'direct')).toEqual({
      call: { tool: 'wait' },
    });
    expect(checkCodexToolArgs('wait', { cell_id: '1' }, 'nested')).toHaveProperty('refuse');
    expect(checkCodexToolArgs('shell', { command: ['ls'] }, 'direct')).toHaveProperty('refuse');
    expect(checkCodexToolArgs('apply_patch', { input: 'x' }, 'direct')).toEqual({
      call: { tool: 'apply_patch' },
    });
  });
});

const sse = (type: string, d: object): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
const mk = () => {
  const gated: Array<[string, CodexCall[], boolean | undefined]> = [];
  const refused: Array<[string, string, string]> = [];
  const latch = new CodexLatch();
  const gate = codexResponseGate({
    ledger: {
      gated: (id, calls, direct) => {
        gated.push([id, calls, direct]);
      },
      refused: (id, what, why) => {
        refused.push([id, what, why]);
      },
    },
    latch,
  });
  return { gate, gated, refused, latch };
};
const feed = (g: ReturnType<typeof mk>, text: string): string | { refuse: string } => {
  const r = g.gate.write(Buffer.from(text));
  return 'refuse' in r ? r : Buffer.concat(r.forward).toString();
};
const execItem = (input: string, id = 'call_1') => ({
  type: 'custom_tool_call',
  call_id: id,
  name: 'exec',
  input,
});

describe('response gate', () => {
  it('streams text through unchanged', () => {
    const g = mk();
    const text =
      sse('response.created', { response: { id: 'r' } }) +
      sse('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'm' } }) +
      sse('response.output_text.delta', { delta: 'hi' }) +
      sse('response.output_item.done', { output_index: 0, item: { type: 'message', id: 'm' } }) +
      sse('response.completed', { response: { output: [{ type: 'message', id: 'm' }] } });
    expect(feed(g, text)).toBe(text);
    expect(g.gate.end()).toEqual({ forward: [] });
  });
  it('holds an allowed exec call until its done event, records it, then flushes in order', () => {
    const g = mk();
    const added = sse('response.output_item.added', {
      output_index: 0,
      item: { type: 'custom_tool_call', name: 'exec' },
    });
    const delta = sse('response.custom_tool_call_input.delta', { output_index: 0, delta: 'x' });
    const done = sse('response.output_item.done', {
      output_index: 0,
      item: execItem('await tools.exec_command({cmd: "ls"});'),
    });
    expect(feed(g, added)).toBe('');
    expect(feed(g, delta.slice(0, 20))).toBe('');
    expect(feed(g, delta.slice(20))).toBe('');
    expect(g.gated).toEqual([]);
    expect(feed(g, done)).toBe(added + delta + done);
    expect(g.gated).toEqual([['call_1', [{ tool: 'exec_command', command: 'ls' }], false]]);
    const completed = sse('response.completed', { response: { output: [execItem('x')] } });
    expect(feed(g, completed)).toBe(completed);
  });
  it('refuses a script outside the form: nothing is forwarded, the latch is set, the ledger hears it', () => {
    const g = mk();
    feed(g, sse('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call' } }));
    const r = feed(
      g,
      sse('response.output_item.done', {
        output_index: 0,
        item: execItem('await tools.exec_command({cmd: "ls", shell: "/bin/sh"});', 'c9'),
      }),
    );
    expect(r).toMatchObject({ refuse: expect.stringContaining('"shell"') });
    expect(g.latch.reason).toContain('"shell"');
    expect(g.refused[0]?.[0]).toBe('c9');
    expect(g.gated).toEqual([]);
    expect(g.gate.write(Buffer.from('x'))).toHaveProperty('refuse');
  });
  it('refuses other item types and unknown custom tools', () => {
    for (const item of [
      { type: 'local_shell_call', call_id: 'a' },
      { type: 'web_search_call', id: 'a' },
      { type: 'custom_tool_call', call_id: 'a', name: 'exec2', input: '' },
      { type: 'function_call', call_id: 'a', name: 'shell', arguments: '{"command":["ls"]}' },
      { type: 'function_call', call_id: 'a', name: 'exec_command', arguments: '{"cmd":"ls","tty":true}' },
    ]) {
      const g = mk();
      expect(feed(g, sse('response.output_item.done', { output_index: 0, item }))).toHaveProperty('refuse');
    }
  });
  it('records a direct exec_command call as direct', () => {
    const g = mk();
    feed(
      g,
      sse('response.output_item.done', {
        output_index: 0,
        item: { type: 'function_call', call_id: 'd1', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
      }),
    );
    expect(g.gated).toEqual([['d1', [{ tool: 'exec_command', command: 'pwd' }], true]]);
  });
  it('refuses a tool-input delta with no open item, an unapproved completed item, and an end while holding', () => {
    expect(feed(mk(), sse('response.custom_tool_call_input.delta', { delta: 'x' }))).toHaveProperty('refuse');
    expect(
      feed(mk(), sse('response.completed', { response: { output: [execItem('text(1);', 'zz')] } })),
    ).toHaveProperty('refuse');
    const g = mk();
    feed(g, sse('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call' } }));
    expect(g.gate.end()).toHaveProperty('refuse');
  });
  it('refuses an event with a bare CR line ending (it would hide a data line)', () => {
    const ev = `event: response.output_item.done\rdata: ${JSON.stringify({
      type: 'response.output_item.done',
      item: execItem('await tools.exec_command({cmd: "ls", shell: "/bin/sh"});'),
    })}\r\r`;
    expect(feed(mk(), `${ev}\n\n`)).toHaveProperty('refuse');
  });
  it('reads CRLF framing like LF', () => {
    const g = mk();
    const text = sse('response.created', { response: { id: 'r' } }).replaceAll('\n', '\r\n');
    expect(feed(g, text)).toBe(text);
  });
  it('sees a __proto__ key in a direct call as an unknown argument', () => {
    const g = mk();
    const r = feed(
      g,
      sse('response.output_item.done', {
        output_index: 0,
        item: {
          type: 'function_call',
          call_id: 'p1',
          name: 'exec_command',
          arguments: '{"cmd":"ls","__proto__":{"shell":"/bin/sh"}}',
        },
      }),
    );
    expect(r).toHaveProperty('refuse');
  });
  it('refuses an unreadable event and an oversized held call', () => {
    expect(feed(mk(), 'data: {nope\n\n')).toHaveProperty('refuse');
    const g = mk();
    feed(g, sse('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call' } }));
    const big = sse('response.custom_tool_call_input.delta', {
      output_index: 0,
      delta: 'a'.repeat(6 * 1024 * 1024),
    });
    feed(g, big);
    expect(feed(g, big)).toHaveProperty('refuse');
  });
});
