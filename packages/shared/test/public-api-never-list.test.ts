import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  CARD_GOVERNANCE_FIELDS,
  DENIED_ACTIONS,
  IDEMPOTENCY_TTL_MS,
  IdempotencyKeySchema,
  isNeverByKeyCode,
  NEVER_BY_KEY,
  NEVER_BY_KEY_CODES,
  NEVER_BY_KEY_MESSAGE,
  type NeverByKeyCode,
  type NeverReason,
  PUBLIC_API_ERROR,
  PUBLIC_API_OPERATIONS,
  toRouterPath,
} from '../src/index.ts';

const DESIGN = fileURLToPath(
  new URL(
    '../../../docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md',
    import.meta.url,
  ),
);

/** The rows of the API-1 section 5.1 table, as written in the design. */
function designRows(): Array<{ code: string; never: string; enforced: string }> {
  const text = readFileSync(DESIGN, 'utf8');
  const start = text.indexOf('### 5.1 The list');
  const end = text.indexOf('### 5.2', start);
  return text
    .slice(start, end)
    .split('\n')
    .filter((l) => l.startsWith('| `'))
    .map((l) => {
      const cells = l.slice(2, -2).split(' | ');
      return { code: (cells[0] ?? '').replace(/`/g, ''), never: cells[1] ?? '', enforced: cells[2] ?? '' };
    });
}

describe('the never-list', () => {
  it('is the API-1 5.1 table word for word, in order', () => {
    const rows = designRows();
    expect(rows).toHaveLength(10);
    expect(NEVER_BY_KEY.map((n) => ({ ...n }))).toEqual(rows);
  });

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(NEVER_BY_KEY)).toBe(true);
    expect(Object.isFrozen(DENIED_ACTIONS)).toBe(true);
    expect(Object.isFrozen(CARD_GOVERNANCE_FIELDS)).toBe(true);
  });

  it('covers every code of the Desk gate except not_environment', () => {
    expectTypeOf<Exclude<NeverReason, 'not_environment'>>().toExtend<NeverByKeyCode>();
    expect(isNeverByKeyCode('not_environment')).toBe(false);
    for (const c of NEVER_BY_KEY_CODES) {
      expect(isNeverByKeyCode(c)).toBe(true);
      expect(NEVER_BY_KEY_MESSAGE[c]).toMatch(/^Only the owner can do this, in Guildwise/);
    }
  });

  it('maps denied actions and governance fields onto list codes', () => {
    for (const code of [...Object.values(DENIED_ACTIONS), ...Object.values(CARD_GOVERNANCE_FIELDS)])
      expect(isNeverByKeyCode(code)).toBe(true);
    expect(DENIED_ACTIONS['delivery.recipe.approve']).toBe('recipe_approval');
    expect(DENIED_ACTIONS['deploy.release']).toBe('production');
    expect(DENIED_ACTIONS['ceo.corrections']).toBe('ada_authority');
    expect(DENIED_ACTIONS['keys.create']).toBe('security_approval');
  });
});

describe('operations and errors', () => {
  it('has no write operation without an action', () => {
    for (const op of Object.values(PUBLIC_API_OPERATIONS))
      if (op.method !== 'GET') expect(op.action, op.id).toBeTruthy();
  });

  it('converts path templates', () => {
    expect(toRouterPath('/api/v1/cards/{card}/comments')).toBe('/api/v1/cards/:card/comments');
  });

  it('validates idempotency keys', () => {
    expect(IdempotencyKeySchema.safeParse('abc-123_x.y:z').success).toBe(true);
    expect(IdempotencyKeySchema.safeParse('a'.repeat(128)).success).toBe(true);
    expect(IdempotencyKeySchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(IdempotencyKeySchema.safeParse('').success).toBe(false);
    expect(IdempotencyKeySchema.safeParse('has space').success).toBe(false);
    expect(IDEMPOTENCY_TTL_MS).toBe(86_400_000);
    expect(PUBLIC_API_ERROR.neverByKey).toBe('never_by_key');
    expect(PUBLIC_API_ERROR.idempotencyKeyReused).toBe('idempotency_key_reused');
  });
});
