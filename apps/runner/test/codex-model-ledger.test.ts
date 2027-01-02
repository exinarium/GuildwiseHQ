import type { DevopsAuditEntry } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ModelLedger } from '../src/box/model-ledger.ts';

/** GWP-622: the ledger of the Codex route: `gated()` / `refused()` entries beside the Claude Code `Bash` entry shape. */

const NOW = () => new Date('2026-12-24T10:00:00.000Z');
const make = (o: { gatedCalls?: boolean; dialect?: 'openai-responses' | 'anthropic' } = {}) => {
  const got: DevopsAuditEntry[] = [];
  const ledger = new ModelLedger({
    audit: (e) => got.push(...e),
    sessionRef: 's1',
    shiftKind: 'devops',
    now: NOW,
    dialect: o.dialect ?? 'openai-responses',
    shellTools: o.dialect === 'anthropic' ? ['Bash'] : ['exec_command', 'shell_command'],
    ...(o.gatedCalls ? { gatedCalls: true } : {}),
  });
  return { ledger, got };
};
const sse = (e: object) => Buffer.from(`data: ${JSON.stringify(e)}\n\n`);
const stream = (ledger: ModelLedger, events: object[]) => {
  const sink = ledger.observer().response?.(200, { 'content-type': 'text/event-stream' });
  for (const e of events) sink?.write(sse(e));
  sink?.end();
};

describe('ModelLedger.gated / refused', () => {
  it('writes one proxy:requested <id>#n entry per shell command, in script order', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger.gated('c1', [
      { tool: 'exec_command', command: 'ls' },
      { tool: 'write_stdin' },
      { tool: 'exec_command', command: 'git status' },
    ]);
    expect(got.map((e) => [e.rule, e.command, e.decision])).toEqual([
      ['proxy:requested c1#1', 'ls', 'allowed'],
      ['proxy:requested c1#2', 'git status', 'allowed'],
    ]);
  });
  it('has the same fields as a Claude Code Bash entry', () => {
    const cc = make({ dialect: 'anthropic' });
    stream(cc.ledger, [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      },
      { type: 'content_block_stop', index: 0 },
    ]);
    const codex = make({ gatedCalls: true });
    codex.ledger.gated('t1', [{ tool: 'exec_command', command: 'ls' }]);
    expect(Object.keys(codex.got[0] ?? {}).sort()).toEqual(Object.keys(cc.got[0] ?? {}).sort());
    expect(codex.got[0]).toMatchObject({
      kind: 'shift',
      shiftKind: 'devops',
      sessionRef: 's1',
      decision: 'allowed',
    });
  });
  it('a direct call keeps the plain id', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger.gated('d1', [{ tool: 'exec_command', command: 'pwd' }], true);
    expect(got[0]?.rule).toBe('proxy:requested d1');
  });
  it('redacts the command like every entry', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger.gated('c1', [
      { tool: 'exec_command', command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnop" x' },
    ]);
    expect(got[0]?.command).not.toContain('sk-abcdefghijklmnop');
  });
  it('refused() writes decision refused and sets the session refusal', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger.refused('c2', 'exec await tools.exec_command({cmd: "x", shell: "sh"})', 'a shell is not allowed');
    expect(got[0]).toMatchObject({ decision: 'refused', rule: 'proxy:refused c2' });
    expect(ledger.refusal).toBe('a shell is not allowed');
    ledger.refused('c3', 'y', 'second');
    expect(ledger.refusal).toBe('a shell is not allowed');
  });
  it('a custom_tool_call_output for a gated call adds result-seen for each command', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger.gated('c1', [
      { tool: 'exec_command', command: 'a' },
      { tool: 'exec_command', command: 'b' },
    ]);
    ledger
      .observer()
      .request?.(
        { input: [{ type: 'custom_tool_call_output', call_id: 'c1', output: 'x' }] } as never,
        '/v1/responses',
      );
    expect(got.map((e) => e.rule)).toEqual([
      'proxy:requested c1#1',
      'proxy:requested c1#2',
      'proxy:result-seen c1#1',
      'proxy:result-seen c1#2',
    ]);
  });
  it('no result-seen for a call that was never gated', () => {
    const { ledger, got } = make({ gatedCalls: true });
    ledger
      .observer()
      .request?.(
        { input: [{ type: 'custom_tool_call_output', call_id: 'zz', output: 'x' }] } as never,
        '/v1/responses',
      );
    expect(got).toEqual([]);
  });
});

describe('the stream reader with gatedCalls', () => {
  const call = {
    type: 'response.output_item.done',
    item: { type: 'function_call', call_id: 'f1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
  };
  it('records a plain shell function call by default (unchanged)', () => {
    const { ledger, got } = make();
    stream(ledger, [call]);
    expect(got.map((e) => e.rule)).toEqual(['proxy:requested f1']);
  });
  it('leaves it to gated() when gatedCalls is on: no double entry', () => {
    const { ledger, got } = make({ gatedCalls: true });
    stream(ledger, [call]);
    ledger.gated('f1', [{ tool: 'exec_command', command: 'ls' }], true);
    expect(got.map((e) => e.rule)).toEqual(['proxy:requested f1']);
  });
  it('ignores a custom_tool_call exec item in both modes', () => {
    const { ledger, got } = make();
    stream(ledger, [
      {
        type: 'response.output_item.done',
        item: { type: 'custom_tool_call', call_id: 'x', name: 'exec', input: 'text(1);' },
      },
    ]);
    expect(got).toEqual([]);
  });
});
