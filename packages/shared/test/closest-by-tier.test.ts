import { describe, expect, it } from 'vitest';
import { closestByTier, MODEL_CHOICES } from '../src/index.ts';

describe('closestByTier', () => {
  const claude = MODEL_CHOICES['claude-code'] ?? [];

  it('takes the option of the wanted size', () => {
    expect(closestByTier(claude, 'small')?.id).toBe('haiku');
    expect(closestByTier(claude, 'medium')?.id).toBe('sonnet');
    expect(closestByTier(claude, 'large')?.id).toBe('opus');
  });

  it('takes the nearest size when the wanted one is missing, and reads a missing tier as medium', () => {
    expect(
      closestByTier(
        [
          { id: 'm', tier: 'medium' as const },
          { id: 'l', tier: 'large' as const },
        ],
        'small',
      )?.id,
    ).toBe('m');
    expect(closestByTier([{ id: 'x' }, { id: 's', tier: 'small' as const }], 'medium')?.id).toBe('x');
  });

  it('keeps the first of equals and gives nothing for no options', () => {
    expect(
      closestByTier(
        [
          { id: 'a', tier: 'large' as const },
          { id: 'b', tier: 'large' as const },
        ],
        'large',
      )?.id,
    ).toBe('a');
    expect(closestByTier([], 'medium')).toBeUndefined();
  });
});
