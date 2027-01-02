import { describe, expect, it } from 'vitest';
import { SpecCardSplitChildSchema, splitDependsOn } from '../src/intake/spec-card.ts';

const child = (dependsOn: unknown) =>
  SpecCardSplitChildSchema.parse({ title: 'Web part', repo: 'web', dependsOn });

describe('split child dependsOn with a kind', () => {
  it('a number needs the code; { child, kind } carries the kind; a missing kind is code', () => {
    expect(splitDependsOn(child([1, { child: 2, kind: 'order' }, { child: 3 }]))).toEqual([
      { child: 1, kind: 'code' },
      { child: 2, kind: 'order' },
      { child: 3, kind: 'code' },
    ]);
  });

  it('a child named twice keeps the stricter kind (code)', () => {
    expect(splitDependsOn(child([{ child: 1, kind: 'order' }, 1]))).toEqual([{ child: 1, kind: 'code' }]);
    expect(splitDependsOn(child([1, { child: 1, kind: 'order' }]))).toEqual([{ child: 1, kind: 'code' }]);
    expect(
      splitDependsOn(
        child([
          { child: 1, kind: 'order' },
          { child: 1, kind: 'order' },
        ]),
      ),
    ).toEqual([{ child: 1, kind: 'order' }]);
  });

  it('refuses an unknown kind and an out-of-range child', () => {
    expect(
      SpecCardSplitChildSchema.safeParse({
        title: 'x',
        repo: 'web',
        dependsOn: [{ child: 1, kind: 'later' }],
      }).success,
    ).toBe(false);
    expect(
      SpecCardSplitChildSchema.safeParse({ title: 'x', repo: 'web', dependsOn: [{ child: 0 }] }).success,
    ).toBe(false);
  });

  it('no dependsOn gives no orders', () => {
    expect(splitDependsOn({})).toEqual([]);
  });
});
