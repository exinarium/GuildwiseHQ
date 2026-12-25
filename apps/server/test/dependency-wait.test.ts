import { describe, expect, it } from 'vitest';
import { awaitedOf, type CardFacts, type EdgeFacts } from '../src/queries/dependency-wait.ts';

// What a card awaits from each dependency: the dispatcher's rules (dependencyHoldsStage, stackExempt, stackFreshSql).

const A = '00000000-0000-4000-8000-00000000000a';
const edge = (over: Partial<EdgeFacts> = {}): EdgeFacts => ({
  id: A,
  ref: 'GWP-1',
  title: 'base',
  kind: 'code',
  landed: false,
  passedReview: false,
  headSha: 'h1',
  ...over,
});
const card = (over: Partial<CardFacts> = {}): CardFacts => ({
  stage: 'build',
  repo_id: 'r',
  worktree_path: null,
  worktree_card_id: null,
  stackBaseCardId: null,
  stackBaseSha: null,
  stackChain: [],
  restackPendingAt: null,
  top: null,
  ...over,
});

describe('awaitedOf', () => {
  it("'only the order' holds only at Finalize on a workflow that builds ahead, else it acts as 'needs the code'", () => {
    expect(awaitedOf(edge({ kind: 'order' }), card({ stage: 'review' }), 'reviewer', true)).toBeNull();
    expect(awaitedOf(edge({ kind: 'order' }), card({ stage: 'finalize' }), 'builder', true)).toBe('landed');
    expect(awaitedOf(edge({ kind: 'order' }), card({ stage: 'review' }), 'reviewer', false)).toBe('landed');
  });
  it('a landed dependency and planning hold nothing', () => {
    expect(awaitedOf(edge({ landed: true }), card(), 'builder', true)).toBeNull();
    expect(awaitedOf(edge(), card({ stage: 'planning' }), 'ba', true)).toBeNull();
  });
  it("'needs the code' at Build with no branch: review while its stack top has not passed review, none once it has", () => {
    const top = { id: A, chain: [], passedReview: false, home: true };
    expect(awaitedOf(edge(), card({ top }), 'builder', true)).toBe('review');
    expect(
      awaitedOf(edge({ passedReview: true }), card({ top: { ...top, passedReview: true } }), 'builder', true),
    ).toBeNull();
    // built ahead is not possible (the card has its own branch): it waits until the other card lands
    expect(awaitedOf(edge(), card({ top, worktree_path: '/w' }), 'builder', true)).toBe('landed');
    // nor when the other card has no branch on a workstation
    expect(awaitedOf(edge(), card({ top: { ...top, home: false } }), 'builder', true)).toBe('landed');
  });
  it('a stacked card waits for its base card to pass review again, or for an update', () => {
    const stacked = card({ stage: 'review', stackBaseCardId: A, stackBaseSha: 'h1', stackChain: [A] });
    expect(awaitedOf(edge({ passedReview: false }), stacked, 'reviewer', true)).toBe('review');
    expect(awaitedOf(edge({ passedReview: true }), stacked, 'reviewer', true)).toBeNull();
    expect(awaitedOf(edge({ passedReview: true, headSha: 'h2' }), stacked, 'reviewer', true)).toBe('update');
    expect(
      awaitedOf(edge({ passedReview: true }), { ...stacked, restackPendingAt: new Date() }, 'reviewer', true),
    ).toBe('update');
    // never to Finalize while stacked: it waits for the base card to land
    expect(awaitedOf(edge({ passedReview: true }), { ...stacked, stage: 'finalize' }, 'builder', true)).toBe(
      'landed',
    );
  });
});
