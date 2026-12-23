import { ShiftDtoSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { toShiftDto } from '../src/queries/cards.ts';

// The shift view shows the model a shift was started with next to the model it was requested with (the agent's own
// model when claimed). A shift recorded before start_model existed has no started model.

const row = (over: Record<string, unknown>) =>
  ({
    id: '11111111-1111-4111-8111-111111111111',
    agent_id: '22222222-2222-4222-8222-222222222222',
    agent_name: 'Ben',
    workstation_id: '33333333-3333-4333-8333-333333333333',
    card_id: null,
    card_ref: null,
    kind: 'card',
    stage: null,
    status: 'ended',
    outcome: 'stopped',
    report_outcome: null,
    runtime: 'claude-code',
    model: 'claude-sonnet-4-5',
    start_model: null,
    overflow: false,
    effort: null,
    started_at: new Date('2026-12-20T10:00:00Z'),
    ended_at: new Date('2026-12-20T10:05:00Z'),
    duration_ms: 300000,
    tokens_input: 10,
    tokens_output: 5,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    progress_tail: [],
    mcp_calls: null,
    ...over,
  }) as never;

describe('toShiftDto: requested and started model', () => {
  it('a shift started with the requested model: model, startModel and requestedModel are the same', () => {
    const dto = toShiftDto(row({ model: 'claude-sonnet-4-5', start_model: 'claude-sonnet-4-5' }));
    expect(dto).toMatchObject({
      model: 'claude-sonnet-4-5',
      startModel: 'claude-sonnet-4-5',
      requestedModel: 'claude-sonnet-4-5',
    });
    expect(ShiftDtoSchema.parse(dto).requestedModel).toBe('claude-sonnet-4-5');
  });

  it('a shift started on another model (card override, switch or fallback): model is the started one, requestedModel the agent', () => {
    const dto = toShiftDto(row({ model: 'claude-sonnet-4-5', start_model: 'gateway:qwen3-coder' }));
    expect(dto).toMatchObject({
      model: 'gateway:qwen3-coder',
      startModel: 'gateway:qwen3-coder',
      requestedModel: 'claude-sonnet-4-5',
    });
    expect(ShiftDtoSchema.parse(dto)).toMatchObject({
      model: 'gateway:qwen3-coder',
      startModel: 'gateway:qwen3-coder',
      requestedModel: 'claude-sonnet-4-5',
    });
  });

  it('a shift recorded before start_model existed keeps its stored model and has no startModel', () => {
    const dto = toShiftDto(row({ model: 'claude-sonnet-4-5', start_model: null }));
    expect(dto).toMatchObject({
      model: 'claude-sonnet-4-5',
      startModel: null,
      requestedModel: 'claude-sonnet-4-5',
    });
    expect(ShiftDtoSchema.parse(dto).startModel).toBeNull();
  });

  it('the schema still accepts a DTO without requestedModel (an older server)', () => {
    const dto = toShiftDto(row({ start_model: 'x' }));
    const { requestedModel: _omitted, ...older } = dto;
    expect(ShiftDtoSchema.parse(older).requestedModel).toBeUndefined();
  });
});
