import { WorktreeSpecSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { worktreeStackOf } from '../src/runner-gateway/brief.ts';

// Build ahead: the conflict build of a stacked card names the base card's recorded head it merges, so the runner can
// trust that commit's end-to-end specs (they are the base card's tester's, not the builder's).
const STACK = { baseCardRef: 'GWP-1', baseBranch: 'card/gwp-1', baseSha: 'a'.repeat(40) };

describe('worktree stack spec', () => {
  it("carries the base card's head the conflict build merges", () => {
    const spec = worktreeStackOf({ ...STACK, mergeOnto: 'b'.repeat(40) });
    expect(spec).toEqual({ ...STACK, mergeOnto: 'b'.repeat(40) });
    expect(WorktreeSpecSchema.shape.stack.parse(spec)).toEqual(spec);
  });

  it("never sends 'working' (or nothing at all): that merge is trusted through origin's tips", () => {
    expect(worktreeStackOf({ ...STACK, mergeOnto: 'working' })).toEqual(STACK);
    expect(worktreeStackOf(STACK)).toEqual(STACK);
  });

  it('the protocol accepts only a full commit id', () => {
    expect(WorktreeSpecSchema.shape.stack.safeParse({ ...STACK, mergeOnto: 'working' }).success).toBe(false);
    expect(WorktreeSpecSchema.shape.stack.safeParse({ ...STACK, mergeOnto: 'b'.repeat(12) }).success).toBe(
      false,
    );
  });
});
