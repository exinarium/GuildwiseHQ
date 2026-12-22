import { describe, expect, it } from 'vitest';
import {
  overrideLabel,
  overrideModelId,
  parseWorkstationOverride,
  resolveRoute,
  splitBackendModel,
  WorkstationModelOverrideSchema,
} from '../src/index.ts';

const own = { runtime: 'claude-code', model: 'sonnet', effort: 'high' };
const ws = { backend: 'gateway' as const, model: 'qwen3-coder' };
const yes = () => true;
const no = () => false;

describe('workstation model override value', () => {
  it.each(['qwen3-coder', 'us.anthropic.claude:0', 'org/model@v2', 'a:b:c'])('round-trips %s', (model) => {
    expect(splitBackendModel(overrideModelId({ backend: 'gateway', model }))).toEqual({
      backend: 'gateway',
      model,
    });
  });

  it('labels it with the backend name', () => {
    expect(overrideLabel(ws)).toMatch(/\/ qwen3-coder$/);
  });

  it('rejects an empty model and an unknown backend', () => {
    expect(WorkstationModelOverrideSchema.safeParse({ backend: 'gateway', model: ' ' }).success).toBe(false);
    expect(WorkstationModelOverrideSchema.safeParse({ backend: 'openai', model: 'x' }).success).toBe(false);
  });

  it('reads a stored value back, null when off or unreadable', () => {
    expect(parseWorkstationOverride(null)).toBeNull();
    expect(parseWorkstationOverride({ backend: 'nope', model: 'x' })).toBeNull();
    expect(parseWorkstationOverride(ws)).toEqual(ws);
  });
});

describe('resolveRoute', () => {
  it('switch off: the agent runs on its own model', () => {
    expect(resolveRoute(own, null, null, no)).toEqual({ ...own, source: 'own' });
  });

  it('switch off: a card for the same runtime wins, one for another runtime does not (the old rule)', () => {
    expect(resolveRoute(own, { model: 'opus' }, null, no)).toMatchObject({
      model: 'opus',
      effort: 'high',
      source: 'card',
    });
    expect(resolveRoute(own, { model: 'gpt-5', runtime: 'codex' }, null, yes)).toMatchObject({
      model: 'sonnet',
      source: 'own',
    });
  });

  it('switch on: every agent runs on the backend, own effort dropped', () => {
    expect(resolveRoute(own, null, ws, yes)).toEqual({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
      source: 'workstation',
    });
    expect(resolveRoute({ runtime: 'codex', model: 'gpt-5' }, null, { ...ws, effort: 'low' }, yes)).toEqual({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
      effort: 'low',
      source: 'workstation',
    });
  });

  it('switch on: a card the workstation can reach wins', () => {
    expect(resolveRoute(own, { model: 'opus' }, ws, yes)).toMatchObject({ model: 'opus', source: 'card' });
  });

  it('switch on: a card the workstation cannot reach loses to the switch (never a Claude login)', () => {
    const seen: unknown[] = [];
    const r = resolveRoute(own, { model: 'opus', runtime: 'claude-code' }, ws, (x) => {
      seen.push(x);
      return false;
    });
    expect(r).toMatchObject({ model: 'gateway:qwen3-coder', source: 'workstation' });
    expect(seen).toEqual([{ runtime: 'claude-code', model: 'opus', effort: 'high' }]);
  });

  it('the CEO own route is replaced by the switch too', () => {
    expect(resolveRoute({ runtime: 'claude-code', model: 'opus' }, null, ws, no).model).toBe(
      'gateway:qwen3-coder',
    );
  });
});
