import { describe, expect, it } from 'vitest';
import {
  CARD_GOVERNANCE_FIELDS,
  governanceInFields,
  NOT_PUBLIC_FIELDS,
  notPublicFieldsOf,
  outsideFieldsOf,
  PUBLIC_API_OPERATIONS,
  PublicCommentRequestSchema,
  PublicCreateCardRequestSchema,
  PublicPatchCardRequestSchema,
  toInternalCreate,
  toInternalPatch,
} from '../src/index.ts';

const P = '00000000-0000-4000-8000-000000000001';

describe('public card write bodies', () => {
  it('maps the public names onto the web create request and never sets governance or internals', () => {
    const body = PublicCreateCardRequestSchema.parse({
      projectId: P,
      title: 'T',
      description: 'ctx',
      acceptanceCriteria: ['a'],
      testPlan: null,
      fields: { externalRef: 'X-1' },
      priority: 2,
      repoId: P,
    });
    const req = toInternalCreate(body as never);
    expect(req).toEqual({
      projectId: P,
      title: 'T',
      cardType: 'feature',
      fields: { externalRef: 'X-1', context: 'ctx', acceptanceCriteria: ['a'] },
      priority: 2,
      repoId: P,
    });
    expect(req).not.toHaveProperty('completionAction');
    expect(req).not.toHaveProperty('interestId');
  });

  it('maps a patch: null removes a text field, absent stays absent, repoId null clears', () => {
    expect(toInternalPatch({ description: null, repoId: null })).toEqual({
      repoId: null,
      fields: { context: null },
    });
    expect(toInternalPatch({ title: 'x' })).toEqual({ title: 'x' });
  });

  it('names the outside text a body writes', () => {
    expect(
      outsideFieldsOf({ title: 'x', testPlan: 'p', description: null, fields: { externalRef: 'e' } }),
    ).toEqual({ fields: ['externalRef', 'testPlan'], title: true });
    expect(outsideFieldsOf({ priority: 3 })).toEqual({ fields: [], title: false });
  });

  it('finds governance keys inside fields and nowhere else', () => {
    for (const k of Object.keys(CARD_GOVERNANCE_FIELDS))
      expect(governanceInFields({ fields: { [k]: 1 } }), k).toBe('card_governance');
    expect(governanceInFields({ fields: { externalRef: 'x' } })).toBeNull();
    expect(governanceInFields({ riskTier: 'large' })).toBeNull();
    expect(governanceInFields(null)).toBeNull();
  });

  it('lets governance keys through the schema so the never-list answers, and refuses unknown keys', () => {
    for (const k of Object.keys(CARD_GOVERNANCE_FIELDS)) {
      expect(PublicCreateCardRequestSchema.safeParse({ projectId: P, title: 't', [k]: 'x' }).success).toBe(
        true,
      );
      expect(PublicPatchCardRequestSchema.safeParse({ [k]: null }).success).toBe(true);
    }
    for (const k of ['stage', 'status', 'risk', 'interestId'])
      expect(PublicPatchCardRequestSchema.safeParse({ [k]: 'x' }).success, k).toBe(false);
    expect(PublicCommentRequestSchema.safeParse({ body: '' }).success).toBe(false);
  });

  it('lists the not-public field keys', () => {
    expect(notPublicFieldsOf({ mock: {}, context: 'x', externalRef: 'y', linkedDocIds: [] }).sort()).toEqual([
      'context',
      'linkedDocIds',
      'mock',
    ]);
    expect(NOT_PUBLIC_FIELDS.has('reportPath')).toBe(false);
  });

  it('declares the three operations with their scopes and the governance never-list', () => {
    expect(PUBLIC_API_OPERATIONS['cards.create']).toMatchObject({ method: 'POST', scope: 'cards:write' });
    expect(PUBLIC_API_OPERATIONS['cards.update']).toMatchObject({ method: 'PATCH', scope: 'cards:write' });
    expect(PUBLIC_API_OPERATIONS['cards.comment']).toMatchObject({ method: 'POST', scope: 'cards:comment' });
    for (const id of ['cards.create', 'cards.update']) {
      expect(PUBLIC_API_OPERATIONS[id]?.never?.forbiddenFields).toBe(CARD_GOVERNANCE_FIELDS);
      expect(PUBLIC_API_OPERATIONS[id]?.never?.targetCodes).toEqual(['card_governance']);
    }
  });
});
