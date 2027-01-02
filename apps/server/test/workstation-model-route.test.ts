import type { AgentRuntimeSpec } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { mainUsable, runtimeUsable } from '../src/dispatcher/accounts.ts';
import {
  chatExplicit,
  effectiveAgentRow,
  overrideBadge,
  routeFor,
  routeSpec,
  shiftRouteOf,
} from '../src/workstations/model-route.ts';

const now = new Date('2026-12-22T10:00:00Z');
const override = { backend: 'gateway' as const, model: 'qwen3-coder' };
// What a runner reports for Claude Code (ClaudeCodeAdapter.capabilities): the legacy `auth` says `ok` unless expired, the
// accounts carry the real login. `login: 'none'` is a workstation that was never signed in to Claude.
const claudeReport = (login: 'ok' | 'none' | 'expired') => [
  {
    id: 'claude-code',
    version: '2.1.300',
    available: true,
    capabilities: ['shell'],
    sandbox: 'ok',
    auth: login === 'expired' ? 'expired' : 'ok',
    usage: 'ok',
    accounts: [{ key: 'main', main: true, source: 'default', configDir: '~/.claude', login, usage: 'ok' }],
    backends: [
      {
        id: 'gateway',
        label: 'LLM gateway',
        models: [{ id: 'qwen3-coder', label: 'qwen3-coder' }],
        keySource: 'workstation',
      },
    ],
  },
];
// A workstation with a gateway credential and no Claude sign-in at all.
const noClaude = claudeReport('none');
const signedIn = claudeReport('ok');
const spec = {
  agentId: '0192f3a0-0000-7000-8000-0000000000a1',
  name: 'Ann',
  roleKey: 'builder',
  seniority: 'senior',
  runtime: 'claude-code',
  model: 'sonnet',
  effort: 'high',
  skills: [],
  permissions: {},
  isDevops: false,
} as unknown as AgentRuntimeSpec;

describe('routeSpec', () => {
  it('switch off: the agent own model, a card for its runtime wins', () => {
    const ctx = { override: null, runtimes: noClaude };
    expect(routeSpec(spec, null, ctx, now)).toMatchObject({
      runtime: 'claude-code',
      model: 'sonnet',
      effort: 'high',
    });
    expect(routeSpec(spec, { model: 'opus' }, ctx, now).model).toBe('opus');
    expect(routeSpec(spec, null, ctx, now).workstationOverride).toBeUndefined();
  });

  it('switch on: every agent runs on the backend and the spec says the switch chose it', () => {
    const out = routeSpec(spec, null, { override, runtimes: noClaude }, now);
    expect(out).toMatchObject({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
      workstationOverride: override,
    });
    expect(out.effort).toBeUndefined();
  });

  it('switch on: a card raised to Opus on a workstation with no Claude login runs on the switch', () => {
    expect(routeSpec(spec, { model: 'opus' }, { override, runtimes: noClaude }, now).model).toBe(
      'gateway:qwen3-coder',
    );
  });

  it('switch on: a card naming a backend this workstation reports wins over the switch', () => {
    const out = routeSpec(spec, { model: 'gateway:other' }, { override, runtimes: noClaude }, now);
    expect(out.model).toBe('gateway:other');
    expect(out.workstationOverride).toBeUndefined();
  });

  it('switch on: a card raised to Opus runs on Opus where Claude is signed in', () => {
    const out = routeSpec(spec, { model: 'opus' }, { override, runtimes: signedIn }, now);
    expect(out.model).toBe('opus');
    expect(out.workstationOverride).toBeUndefined();
  });

  it('switch on: an expired Claude login does not count as reachable', () => {
    expect(
      routeSpec(spec, { model: 'opus' }, { override, runtimes: claudeReport('expired') }, now).model,
    ).toBe('gateway:qwen3-coder');
  });

  it('the CEO own route is replaced too', () => {
    const ceo = { ...spec, roleKey: 'ceo' } as AgentRuntimeSpec;
    expect(
      routeSpec(ceo, null, { override, runtimes: noClaude }, now, { runtime: 'claude-code', model: 'opus' })
        .model,
    ).toBe('gateway:qwen3-coder');
  });
});

describe('effectiveAgentRow', () => {
  it('leaves the row alone while the switch is off', () => {
    const row = { runtime: 'codex', model: 'gpt-5', ws_model_override: null };
    expect(effectiveAgentRow(row)).toBe(row);
  });

  it('shows the gates the switch runtime and model, keeps the own ones aside, never mutates the row', () => {
    const row = { runtime: 'codex', model: 'gpt-5', ws_model_override: override };
    const eff = effectiveAgentRow(row);
    expect(eff).toMatchObject({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
      own_runtime: 'codex',
      own_model: 'gpt-5',
    });
    expect(row).toEqual({ runtime: 'codex', model: 'gpt-5', ws_model_override: override });
    expect(effectiveAgentRow(eff)).toBe(eff);
  });

  it('the endpoint cap counts the route the shift starts with', () => {
    const eff = effectiveAgentRow({
      runtime: 'claude-code',
      model: 'sonnet',
      ws_model_override: override,
      runtimes: noClaude,
    });
    expect(shiftRouteOf(eff, { model: 'opus' }, now)).toEqual({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
    });
    expect(shiftRouteOf({ runtime: 'claude-code', model: 'sonnet' }, { model: 'opus' }, now).model).toBe(
      'opus',
    );
  });
});

describe('overrideBadge', () => {
  it('labels an override, null when off', () => {
    expect(overrideBadge(null)).toBeNull();
    expect(overrideBadge(override)).toMatchObject({ backend: 'gateway', model: 'qwen3-coder' });
  });
});

describe('chat turns under the switch', () => {
  const chatDefault = { runtime: 'claude-code', model: 'sonnet', effort: 'medium' };

  it('a turn on the default choice is not explicit, so it follows the switch even where Claude is signed in', () => {
    expect(chatExplicit(chatDefault, chatDefault)).toBeNull();
    const r = routeFor(
      chatDefault,
      chatExplicit(chatDefault, chatDefault),
      { override, runtimes: signedIn },
      now,
    );
    expect(r).toMatchObject({ model: 'gateway:qwen3-coder', source: 'workstation' });
  });

  it('a message choice is explicit: it wins where reachable, the switch wins on a workstation with no Claude sign-in', () => {
    const opus = { runtime: 'claude-code', model: 'opus' };
    expect(chatExplicit(opus, chatDefault)).toBe(opus);
    expect(routeFor(chatDefault, opus, { override, runtimes: signedIn }, now)).toMatchObject({
      model: 'opus',
      source: 'card',
    });
    expect(routeFor(chatDefault, opus, { override, runtimes: noClaude }, now)).toMatchObject({
      model: 'gateway:qwen3-coder',
      source: 'workstation',
    });
  });

  it('a thread choice is explicit even when it equals the default', () => {
    expect(chatExplicit(chatDefault, chatDefault, chatDefault)).toBe(chatDefault);
  });

  it('switch off: the default choice runs as it is', () => {
    expect(routeFor(chatDefault, null, { override: null, runtimes: noClaude }, now)).toMatchObject({
      model: 'sonnet',
      source: 'own',
    });
  });
});

describe('dispatch gates on a workstation with no Claude sign-in', () => {
  it('a plain Claude model is not usable there', () => {
    expect(runtimeUsable(noClaude, 'claude-code', now)).toBe(false);
    expect(runtimeUsable(noClaude, 'claude-code', now, 'sonnet')).toBe(false);
    expect(mainUsable(noClaude, 'claude-code', now, 'opus')).toBe(false);
  });

  it('the switch backend model is: an agent on the switch is offered work and the CEO and DevOps can run', () => {
    const eff = effectiveAgentRow({ runtime: 'claude-code', model: 'sonnet', ws_model_override: override });
    expect(runtimeUsable(noClaude, eff.runtime, now, eff.model)).toBe(true);
    expect(mainUsable(noClaude, eff.runtime, now, eff.model)).toBe(true);
  });

  it('a backend model still needs the runtime there', () => {
    const off = [{ ...noClaude[0], available: false }];
    expect(runtimeUsable(off, 'claude-code', now, 'gateway:qwen3-coder')).toBe(false);
  });

  it('a signed-in workstation is unchanged', () => {
    expect(runtimeUsable(signedIn, 'claude-code', now, 'sonnet')).toBe(true);
    expect(mainUsable(signedIn, 'claude-code', now)).toBe(true);
  });
});
