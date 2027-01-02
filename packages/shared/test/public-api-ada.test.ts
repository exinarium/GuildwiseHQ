import { describe, expect, it } from 'vitest';
import {
  ADA_AUTHORITY_FIELDS,
  ADA_MESSAGE_RATE,
  DEFAULT_CEO_POLICY,
  DENIED_ACTIONS,
  evaluatePolicy,
  isNeverByKeyCode,
  OWNER_RESERVED_KEYS,
  PostAdaMessageRequestSchema,
  PUBLIC_API_OPERATIONS,
  withDelegation,
} from '../src/index.ts';

describe('POST /api/v1/ada/messages contract', () => {
  it('lists every authority field in the body schema, so the never-list sees it before validation fails', () => {
    for (const field of Object.keys(ADA_AUTHORITY_FIELDS))
      expect(PostAdaMessageRequestSchema.shape, field).toHaveProperty(field);
    for (const code of Object.values(ADA_AUTHORITY_FIELDS)) expect(isNeverByKeyCode(code)).toBe(true);
    expect(ADA_AUTHORITY_FIELDS.permission).toBe('security_approval');
    expect(Object.isFrozen(ADA_AUTHORITY_FIELDS)).toBe(true);
  });

  it('defaults the intent to chat, trims the text and refuses unknown fields', () => {
    const ok = PostAdaMessageRequestSchema.parse({ text: '  hi  ' });
    expect(ok).toEqual({ text: 'hi', intent: 'chat' });
    expect(PostAdaMessageRequestSchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(PostAdaMessageRequestSchema.safeParse({ text: 'x'.repeat(4001) }).success).toBe(false);
    expect(PostAdaMessageRequestSchema.safeParse({ text: 'x', intent: 'order' }).success).toBe(false);
    expect(PostAdaMessageRequestSchema.safeParse({ text: 'x', extra: 1 }).success).toBe(false);
    expect(PostAdaMessageRequestSchema.safeParse({ text: 'x', subject: { other: 1 } }).success).toBe(false);
  });

  it('declares the operation with the chat scope and the authority fields', () => {
    const op = PUBLIC_API_OPERATIONS['ada.message.post'];
    expect(op).toMatchObject({
      method: 'POST',
      path: '/api/v1/ada/messages',
      scope: 'ada:chat',
      rateClass: 'write',
    });
    expect(op?.never?.forbiddenFields).toBe(ADA_AUTHORITY_FIELDS);
    expect(PUBLIC_API_OPERATIONS['ada.messages.list']).toMatchObject({ method: 'GET', scope: 'ada:chat' });
    expect(ADA_MESSAGE_RATE).toEqual({ limit: 20, windowMs: 3_600_000 });
  });

  it('denies the Ada-authority actions of API-1 5.1', () => {
    for (const a of ['ceo.tasks', 'ceo.turn.confirm', 'ceo.owner_turn', 'ceo.queue.decide'])
      expect(DENIED_ACTIONS[a], a).toBe('ada_authority');
    expect(DENIED_ACTIONS['ceo.permissions']).toBe('security_approval');
  });
});

describe('policy for a message from an API key', () => {
  it('keeps every owner-reserved matter a recommendation, whatever is delegated to Ada or covered by an order', () => {
    for (const key of OWNER_RESERVED_KEYS) {
      const delegated = withDelegation(DEFAULT_CEO_POLICY, key, true);
      const base = { confidence: 0.99, reservedKey: key };
      expect(evaluatePolicy(delegated, 'desk.answer_question', base).verdict, key).not.toBe('recommend');
      const fromKey = evaluatePolicy(delegated, 'desk.answer_question', { ...base, keyOrigin: true });
      expect(fromKey.verdict, key).toBe('recommend');
      expect(fromKey.cause).toBe('reserved');
      const order = evaluatePolicy(delegated, 'desk.answer_question', {
        ...base,
        keyOrigin: true,
        origin: { kind: 'order', covers: [key] },
      });
      expect(order.verdict, key).toBe('recommend');
    }
  });
});
