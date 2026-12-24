import { describe, expect, it } from 'vitest';
import { findOrderCycle } from '../src/commands/card-order.ts';
import { orderHoldsStage } from '../src/dispatcher/dependencies.ts';

const graph = (e: Record<string, string[]>) => new Map(Object.entries(e));

describe('findOrderCycle', () => {
  it('finds a card that waits for itself through others, with the path', () => {
    expect(findOrderCycle(graph({ A: ['A'] }), 'A')).toEqual(['A', 'A']);
    expect(findOrderCycle(graph({ A: ['B'], B: ['A'] }), 'A')).toEqual(['A', 'B', 'A']);
    expect(findOrderCycle(graph({ A: ['B'], B: ['C'], C: ['A'] }), 'A')).toEqual(['A', 'B', 'C', 'A']);
  });

  it('does not call a diamond or a chain a cycle', () => {
    expect(findOrderCycle(graph({ A: ['B', 'C'], B: ['D'], C: ['D'] }), 'A')).toBeNull();
    expect(findOrderCycle(graph({ A: ['B'], B: ['C'] }), 'A')).toBeNull();
    expect(findOrderCycle(graph({}), 'A')).toBeNull();
  });

  it('ignores a cycle that does not pass through the start card', () => {
    expect(findOrderCycle(graph({ A: ['B'], B: ['C'], C: ['B'] }), 'A')).toBeNull();
  });
});

describe('orderHoldsStage (the board mirror of the dispatcher rule)', () => {
  const card = (over: Record<string, unknown>) => ({
    stage: 'build',
    repo_id: 'r',
    worktree_path: null,
    worktree_card_id: null,
    ...over,
  });
  it('holds every stage but planning, and the design stage only while it would cut a branch', () => {
    expect(orderHoldsStage(card({ stage: 'planning' }))).toBe(false);
    expect(orderHoldsStage(card({ stage: 'build' }))).toBe(true);
    expect(orderHoldsStage(card({ stage: 'investigate' }))).toBe(true);
    expect(orderHoldsStage(card({ stage: 'investigate', worktree_path: '/w' }))).toBe(false);
    expect(orderHoldsStage(card({ stage: 'investigate', repo_id: null }))).toBe(false);
  });
});
