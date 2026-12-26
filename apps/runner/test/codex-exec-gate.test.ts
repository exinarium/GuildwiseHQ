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
const mk = (declared?: ReadonlySet<string>) => {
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
    ...(declared ? { declared } : {}),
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
      {
        type: 'function_call',
        call_id: 'a',
        name: 'exec_command',
        arguments: '{"cmd":"ls","tty":true}',
        namespace: 'functions',
      },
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
        item: {
          type: 'function_call',
          call_id: 'd1',
          name: 'exec_command',
          arguments: '{"cmd":"pwd"}',
          namespace: 'functions',
        },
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
          namespace: 'functions',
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

describe('GWP-650: function_call.namespace against what the request offered', () => {
  const CODE_MODE = new Set(['functions/exec_command', 'functions/wait']);
  const PLAIN = new Set(['/exec_command', '/shell_command']);
  const call = (namespace?: unknown, name = 'exec_command') => ({
    type: 'function_call',
    call_id: 'n1',
    name,
    arguments: '{"cmd":"pwd"}',
    ...(namespace === undefined ? {} : { namespace }),
  });
  const done = (item: object) => sse('response.output_item.done', { output_index: 0, item });
  const added = sse('response.output_item.added', { output_index: 0, item: { type: 'function_call' } });

  it('code-mode form: a call in functions to an offered, allowed tool passes and is recorded', () => {
    const g = mk(CODE_MODE);
    expect(feed(g, added)).toBe('');
    expect(feed(g, done(call('functions')))).toBe(added + done(call('functions')));
    expect(g.gated).toEqual([['n1', [{ tool: 'exec_command', command: 'pwd' }], true]]);
  });

  it.each([
    [undefined, /names no namespace, and the request offered it only in functions/],
    ['clock', /namespace "clock", which the request did not offer/],
    ['collaboration', /namespace "collaboration"/],
    ['', /namespace "", which the request did not offer/],
    [1, /bad namespace/],
    [null, /bad namespace/],
  ])('code-mode form: namespace %s is refused; the held call never reaches the box', (ns, why) => {
    const g = mk(CODE_MODE);
    expect(feed(g, added)).toBe('');
    const r = feed(g, done(call(ns)));
    expect(r).toMatchObject({ refuse: expect.stringMatching(why) });
    expect(g.gated).toEqual([]);
    expect(g.refused).toHaveLength(1);
    expect(g.latch.reason).toMatch(why);
    // nothing more passes once refused
    expect(g.gate.write(Buffer.from(sse('response.completed', { response: {} })))).toHaveProperty('refuse');
  });

  it('plain form: a call without a namespace to an offered top-level tool passes; one in functions is refused', () => {
    const g = mk(PLAIN);
    feed(g, done(call()));
    expect(g.gated).toEqual([['n1', [{ tool: 'exec_command', command: 'pwd' }], true]]);
    expect(feed(mk(PLAIN), done(call('functions')))).toMatchObject({
      refuse: expect.stringContaining('namespace "functions", which the request did not offer'),
    });
  });

  it('a tool the request did not offer is refused, even when the gate allows its name', () => {
    expect(feed(mk(PLAIN), done(call(undefined, 'wait')))).toMatchObject({
      refuse: expect.stringContaining('was not offered in this request'),
    });
    expect(feed(mk(new Set()), done(call('functions')))).toHaveProperty('refuse');
  });

  it('without the request the literal rule holds: functions only, a missing namespace is refused', () => {
    expect(feed(mk(), done(call()))).toHaveProperty('refuse');
    const g = mk();
    feed(g, done(call('functions')));
    expect(g.gated).toHaveLength(1);
  });

  it('an exec custom call in another namespace is refused; without one, or in functions, it passes', () => {
    const exec = { ...execItem('await tools.exec_command({cmd: "ls"});', 'e1') };
    expect(feed(mk(CODE_MODE), done({ ...exec, namespace: 'clock' }))).toMatchObject({
      refuse: expect.stringContaining('another namespace'),
    });
    for (const item of [exec, { ...exec, namespace: 'functions' }]) {
      const g = mk(CODE_MODE);
      feed(g, done(item));
      expect(g.gated).toHaveLength(1);
    }
  });
});

// ------------------------------------------------------------------------------------------------ GWP-657: aom-only mode

describe('GWP-657: the gate in a session that may only run aom', () => {
  const ESCAPES: Array<[string, string]> = [
    ['shell /usr/bin/python3', '{cmd: "open(\'/tmp/p\',\'w\')", shell: "/usr/bin/python3"}'],
    ['shell python3', '{cmd: "print(1)", shell: "python3"}'],
    ['shell sh', '{cmd: "touch /tmp/s", shell: "sh"}'],
    ['shell /bin/sh', '{cmd: "touch /tmp/s", shell: "/bin/sh"}'],
    ['shell /bin/dash', '{cmd: "touch /tmp/d", shell: "/bin/dash"}'],
    ['login true', '{cmd: "aom card", login: true}'],
  ];
  const aomNo = (src: string): string => {
    const r = checkCodexExecScript(src, 'aom-only');
    if (!('refuse' in r)) throw new Error(`accepted: ${src}`);
    return r.refuse;
  };
  const mkAom = (declared?: ReadonlySet<string>) => {
    const gated: Array<[string, CodexCall[], boolean | undefined]> = [];
    const refused: Array<[string, string, string]> = [];
    const latch = new CodexLatch();
    const gate = codexResponseGate({
      mode: 'aom-only',
      ledger: {
        gated: (id, calls, direct) => {
          gated.push([id, calls, direct]);
        },
        refused: (id, what, why) => {
          refused.push([id, what, why]);
        },
      },
      latch,
      ...(declared ? { declared } : {}),
    });
    return { gate, gated, refused, latch };
  };
  const events = (out: string): Array<Record<string, unknown>> =>
    out
      .split('\n\n')
      .filter((b) => b.includes('data:'))
      .map((b) => JSON.parse((b.split('\n').find((l) => l.startsWith('data:')) as string).slice(6)));

  describe('exec form (checkCodexExecScript)', () => {
    for (const [name, args] of ESCAPES)
      it(`refuses ${name}, naming the argument`, () => {
        const why = aomNo(`const r = await tools.exec_command(${args});\ntext(JSON.stringify(r));`);
        expect(why).toMatch(
          name.startsWith('login')
            ? /"login" must be false \(no login shell\)/
            : /the "shell" argument is not allowed/,
        );
        expect(why).toContain('exec_command');
      });
    it('refuses a shell call inside Promise.all with an allowed call', () => {
      expect(
        aomNo(
          'await Promise.all([tools.exec_command({cmd: "aom card"}), tools.exec_command({cmd: "x", shell: "sh"})]);',
        ),
      ).toContain('"shell" argument');
    });
    it('passes aom commands with the default shell and no login', () => {
      for (const src of [
        'const r = await tools.exec_command({cmd: "aom card", login: false});\ntext(JSON.stringify(r));',
        'const r = await tools.exec_command({cmd: "aom file read x"});\ntext(r.output);',
      ])
        expect(checkCodexExecScript(src, 'aom-only')).toMatchObject({ calls: [{ tool: 'exec_command' }] });
    });
    it('names the aom-only tools in the allow-list refusal; the DevOps texts stay without a mode', () => {
      expect(aomNo('await tools.spawn_agent({x: 1});')).toContain(
        'the tools of a session that may only run aom',
      );
      expect(no('await tools.spawn_agent({x: 1});')).toContain('the Codex DevOps allow list');
      expect(no('await tools.exec_command({cmd: "x", shell: "sh"});')).toContain(
        'argument "shell" is not allowed in a DevOps box',
      );
      expect(no('await tools.exec_command({cmd: "x", login: true});')).toMatch(/"login" must be false$/);
    });
    it('refuses an unparseable script in both modes', () => {
      expect(aomNo('while (true) {')).toContain('does not parse');
    });
  });

  describe('plain function-tool form (checkCodexToolArgs, direct)', () => {
    const direct = (args: Parameters<typeof checkCodexToolArgs>[1]) =>
      checkCodexToolArgs('exec_command', args, 'direct', 'aom-only');
    it.each([['/usr/bin/python3'], ['python3'], ['sh'], ['/bin/dash']])('refuses shell %s', (shell) => {
      expect(direct({ cmd: 'touch /tmp/x', shell })).toMatchObject({
        refuse: expect.stringContaining('"shell" argument'),
      });
    });
    it('refuses login: true, also on shell_command; passes an aom command', () => {
      expect(direct({ cmd: 'aom card', login: true })).toMatchObject({
        refuse: expect.stringContaining('no login shell'),
      });
      expect(
        checkCodexToolArgs('shell_command', { command: 'x', shell: 'sh' }, 'direct', 'aom-only'),
      ).toMatchObject({ refuse: expect.stringContaining('"shell" argument') });
      expect(direct({ cmd: 'aom card', login: false })).toEqual({
        call: { tool: 'exec_command', command: 'aom card' },
      });
    });
  });

  /** Codex 0.163.0 and 0.180.0 with gpt-6-sol: the custom `exec` in the `functions` namespace; a call carries `namespace`. */
  for (const version of ['0.163.0', '0.180.0'])
    describe(`the response gate rewrites a refused call (exec form, Codex ${version})`, () => {
      const item = (input: string, id: string) => ({
        type: 'custom_tool_call',
        id: `ctc_${id}`,
        call_id: id,
        namespace: 'functions',
        name: 'exec',
        status: 'completed',
        input,
      });
      for (const [name, args] of ESCAPES)
        it(`${name}: reaches Codex as text(<refusal>), no delta, no latch, the answer goes on`, () => {
          const g = mkAom();
          const bad = item(
            `const r = await tools.exec_command(${args});\ntext(JSON.stringify(r));`,
            'call_bad',
          );
          const good = item(
            'const r = await tools.exec_command({cmd: "aom card"});\ntext(r.output);',
            'call_ok',
          );
          const text =
            sse('response.created', { response: { id: 'r' } }) +
            sse('response.output_item.added', {
              output_index: 0,
              sequence_number: 2,
              item: { ...bad, input: '', status: 'in_progress' },
            }) +
            sse('response.custom_tool_call_input.delta', {
              output_index: 0,
              item_id: bad.id,
              delta: bad.input,
            }) +
            sse('response.custom_tool_call_input.done', {
              output_index: 0,
              item_id: bad.id,
              input: bad.input,
            }) +
            sse('response.output_item.done', { output_index: 0, item: bad }) +
            sse('response.output_item.added', { output_index: 1, item: { ...good, input: '' } }) +
            sse('response.output_item.done', { output_index: 1, item: good }) +
            sse('response.completed', { response: { id: 'r', output: [bad, good] } });
          const out = feed(g, text);
          if (typeof out !== 'string') throw new Error(`stopped: ${out.refuse}`);
          expect(g.gate.end()).toEqual({ forward: [] });
          const evs = events(out);
          expect(evs.map((e) => e.type)).toEqual([
            'response.created',
            'response.output_item.added',
            'response.output_item.done',
            'response.output_item.added',
            'response.output_item.done',
            'response.completed',
          ]);
          expect(out).not.toContain('custom_tool_call_input');
          expect(out).toContain('event: response.output_item.added');
          const added = evs[1] as { sequence_number: number; item: { input: string } };
          const done = evs[2] as { item: { input: string; call_id: string } };
          expect(added.sequence_number).toBe(2);
          expect(added.item.input).toBe(done.item.input);
          expect(done.item.call_id).toBe('call_bad');
          expect(done.item.input).toMatch(/^text\("refused by the runner: this session may only run aom: /);
          expect(done.item.input).toMatch(name.startsWith('login') ? /\\"login\\"/ : /\\"shell\\"/);
          // the rewritten script itself is one the gate accepts, and it calls no tool
          expect(checkCodexExecScript(done.item.input, 'aom-only')).toEqual({ calls: [] });
          const completed = evs[5] as { response: { output: Array<{ call_id: string; input: string }> } };
          expect(completed.response.output[0]?.input).toBe(done.item.input);
          expect(completed.response.output[1]?.input).toBe(good.input);
          expect(g.latch.reason).toBeUndefined();
          expect(g.refused).toHaveLength(1);
          expect(g.refused[0]?.[0]).toBe('call_bad');
          expect(g.gated.map((x) => x[0])).toEqual(['call_ok']);
        });
    });

  describe('the response gate rewrites a refused call (plain function tools, gpt-5)', () => {
    const declared = new Set(['/exec_command', 'functions/exec_command']);
    for (const ns of [undefined, 'functions'])
      for (const [name, args] of [
        ['shell /usr/bin/python3', { cmd: 'x', shell: '/usr/bin/python3' }],
        ['shell sh', { cmd: 'touch /tmp/s', shell: 'sh' }],
        ['shell /bin/dash', { cmd: 'touch /tmp/d', shell: '/bin/dash' }],
        ['login true', { cmd: 'aom card', login: true }],
        ['arguments not JSON', '{"cmd":'],
      ] as const)
        it(`${ns ?? 'no namespace'}: ${name} reaches Codex as a JSON string of the refusal`, () => {
          const g = mkAom(declared);
          const raw = typeof args === 'string' ? args : JSON.stringify(args);
          const it0 = {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_f',
            name: 'exec_command',
            ...(ns ? { namespace: ns } : {}),
            arguments: raw,
          };
          const out = feed(
            g,
            sse('response.output_item.added', { output_index: 0, item: { ...it0, arguments: '' } }) +
              sse('response.function_call_arguments.delta', {
                output_index: 0,
                item_id: 'fc_1',
                delta: raw,
              }) +
              sse('response.output_item.done', { output_index: 0, item: it0 }) +
              sse('response.completed', { response: { output: [it0] } }),
          );
          if (typeof out !== 'string') throw new Error(`stopped: ${out.refuse}`);
          expect(out).not.toContain('function_call_arguments');
          const evs = events(out);
          const done = evs[1] as { item: { arguments: string } };
          const parsed = JSON.parse(done.item.arguments) as unknown;
          expect(typeof parsed).toBe('string');
          expect(parsed as string).toMatch(/^refused by the runner: this session may only run aom: /);
          expect(parsed as string).toContain('Nothing was run.');
          expect((parsed as string).length).toBeLessThanOrEqual(1000);
          expect(
            (evs[2] as { response: { output: Array<{ arguments: string }> } }).response.output[0]?.arguments,
          ).toBe(done.item.arguments);
          expect(g.latch.reason).toBeUndefined();
          expect(g.refused).toHaveLength(1);
        });
    it('an aom command passes unchanged', () => {
      const g = mkAom(declared);
      const it0 = {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'c',
        name: 'exec_command',
        arguments: '{"cmd":"aom card"}',
      };
      const text =
        sse('response.output_item.added', { output_index: 0, item: it0 }) +
        sse('response.output_item.done', { output_index: 0, item: it0 }) +
        sse('response.completed', { response: { output: [it0] } });
      expect(feed(g, text)).toBe(text);
      expect(g.gated).toEqual([['c', [{ tool: 'exec_command', command: 'aom card' }], true]]);
    });
  });

  describe('what still ends the answer, and what passes', () => {
    const one = (g: ReturnType<typeof mkAom>, item: Record<string, unknown>) =>
      feed(
        g,
        sse('response.output_item.added', { output_index: 0, item }) +
          sse('response.output_item.done', { output_index: 0, item }) +
          sse('response.completed', { response: { output: [item] } }),
      );
    it('hard stops stay: a call not offered, local_shell_call, an unknown custom tool (naming the type), a bare CR', () => {
      expect(
        one(mkAom(new Set(['/exec_command'])), {
          type: 'function_call',
          call_id: 'c',
          name: 'spawn_agent',
          arguments: '{}',
        }),
      ).toEqual({ refuse: 'the call to spawn_agent was not offered in this request' });
      expect(one(mkAom(), { type: 'local_shell_call', call_id: 'c' })).toEqual({
        refuse: 'output item "local_shell_call" is not allowed in a session that may only run aom',
      });
      expect(one(mkAom(), { type: 'custom_tool_call', call_id: 'c', name: 'js', input: 'x' })).toEqual({
        refuse: 'custom tool "js" is not allowed in a session that may only run aom',
      });
      expect(feed(mkAom(), 'data: {"type":"x"}\rdata: {}\n\n')).toEqual({
        refuse: 'the model answer has a line ending the runner cannot read',
      });
    });
    it('web search, image generation and compaction items pass in aom-only mode and still stop a DevOps box', () => {
      for (const type of [
        'web_search_call',
        'image_generation_call',
        'compaction',
        'compaction_trigger',
        'context_compaction',
        'compaction_summary',
      ]) {
        const item = { type, id: `x_${type}` };
        expect(typeof one(mkAom(), item)).toBe('string');
        expect(one(mk(), item)).toEqual({ refuse: `output item "${type}" is not allowed from a DevOps box` });
      }
    });
    it('freeform apply_patch passes in aom-only mode and still stops a DevOps box', () => {
      const item = {
        type: 'custom_tool_call',
        call_id: 'p',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
      };
      expect(typeof one(mkAom(), item)).toBe('string');
      expect(one(mk(), item)).toEqual({
        refuse: 'custom tool "apply_patch" is not allowed from a DevOps box',
      });
    });
    it('DevOps mode (no mode) is unchanged: a shell argument stops the answer and sets the latch', () => {
      const g = mk();
      const r = one(g, {
        type: 'custom_tool_call',
        call_id: 'c',
        name: 'exec',
        input: 'await tools.exec_command({cmd: "x", shell: "sh"});',
      });
      expect(r).toEqual({
        refuse: 'exec script line 1: exec_command: argument "shell" is not allowed in a DevOps box',
      });
      expect(g.latch.reason).toBe(
        'exec script line 1: exec_command: argument "shell" is not allowed in a DevOps box',
      );
    });
  });
});
