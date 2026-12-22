import type { AgentRuntimeSpec } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  effectiveAgentRow,
  overrideBadge,
  routeSpec,
  shiftRouteOf,
} from '../src/workstations/model-route.ts';

const now = new Date('2026-12-22T10:00:00Z');
const override = { backend: 'gateway' as const, model: 'qwen3-coder' };
// A workstation with a gateway credential and no Claude login.
const noClaude = [
  {
    id: 'claude-code',
    available: true,
    capabilities: ['shell'],
    auth: 'none',
    accounts: [{ key: 'main', auth: 'none' }],
    backends: [{ id: 'gateway', label: 'Gateway', models: ['qwen3-coder'] }],
  },
];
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
