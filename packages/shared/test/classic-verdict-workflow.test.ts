import { describe, expect, it } from 'vitest';
import {
  BUSINESS_WORKFLOWS,
  codeWorkflowV1,
  codeWorkflowV2,
  codeWorkflowV3,
  codeWorkflowV4,
  codeWorkflowV5,
  codeWorkflowV6,
  codeWorkflowV7,
  codeWorkflowV8,
  feedWorkflowV1,
  hasReviewVerdict,
  hasVerdictStages,
  isClassicVerdictWorkflow,
  LEGACY_CODE_V6_KEY,
  materialiseVariant,
  REVIEW_STAGES,
  researchWorkflowV1,
  verdictKindOf,
  verdictKindOfStage,
  WorkflowVariantSpecSchema,
} from '../src/index.ts';

describe('isClassicVerdictWorkflow', () => {
  it('is true for built-in code v1 to v5', () => {
    for (const w of [codeWorkflowV1, codeWorkflowV2, codeWorkflowV3, codeWorkflowV4, codeWorkflowV5]) {
      expect(hasVerdictStages(w)).toBe(true);
      expect(isClassicVerdictWorkflow(w)).toBe(true);
    }
  });

  it('is false for the lean team flow (code v6 to v8 and the legacy key)', () => {
    for (const w of [codeWorkflowV6, codeWorkflowV7, codeWorkflowV8]) {
      expect(hasVerdictStages(w)).toBe(true);
      expect(isClassicVerdictWorkflow(w)).toBe(false);
    }
    expect(isClassicVerdictWorkflow({ ...codeWorkflowV5, key: LEGACY_CODE_V6_KEY })).toBe(false);
  });

  it('is false for workflows without review or test verdicts', () => {
    for (const w of [researchWorkflowV1, feedWorkflowV1, ...BUSINESS_WORKFLOWS]) {
      expect(isClassicVerdictWorkflow(w)).toBe(false);
    }
  });

  it('follows the base of a project variant', () => {
    const spec = WorkflowVariantSpecSchema.parse({
      key: 'code-toy',
      name: 'Code (Toy)',
      projectId: '0191a3b2-0000-7000-8000-000000000001',
      base: { key: 'code', version: 5 },
      insertions: [
        {
          after: 'build',
          stage: {
            id: 'security_check',
            label: 'Security check',
            claimRole: 'reviewer',
            doneCriteria: 'done',
          },
        },
      ],
    });
    expect(isClassicVerdictWorkflow(materialiseVariant(codeWorkflowV5, spec))).toBe(true);
    expect(
      isClassicVerdictWorkflow(
        materialiseVariant(codeWorkflowV8, { ...spec, base: { key: 'code', version: 8 } }),
      ),
    ).toBe(false);
  });
});

describe('verdict kinds by stage and outcome (not by role)', () => {
  it('hasReviewVerdict: the code family has a review approval, workflows without verdicts do not', () => {
    for (const w of [codeWorkflowV1, codeWorkflowV5, codeWorkflowV6, codeWorkflowV7, codeWorkflowV8])
      expect(hasReviewVerdict(w)).toBe(true);
    for (const w of [researchWorkflowV1, feedWorkflowV1, ...BUSINESS_WORKFLOWS])
      expect(hasReviewVerdict(w)).toBe(false);
  });

  it('verdictKindOfStage: review stages, the test stage, nothing else', () => {
    for (const stage of ['pre_review', 'review', 'merge_review'])
      expect(verdictKindOfStage(stage)).toBe('review');
    expect(verdictKindOfStage('test')).toBe('test');
    for (const stage of ['build', 'spec', 'docs', 'finalize', 'test_deploy', 'custom_stage'])
      expect(verdictKindOfStage(stage)).toBeNull();
    expect([...REVIEW_STAGES].sort()).toEqual(['merge_review', 'pre_review', 'review']);
  });

  it('verdictKindOf: by stage or event on a workflow with verdicts, never on one without', () => {
    expect(verdictKindOf(codeWorkflowV8, 'review', 'StageCompleted')).toBe('review');
    expect(verdictKindOf(codeWorkflowV8, 'qa', 'ReviewApproved')).toBe('review');
    expect(verdictKindOf(codeWorkflowV8, 'qa', 'TestPassed')).toBe('test');
    expect(verdictKindOf(codeWorkflowV8, 'build', 'StageCompleted')).toBeNull();
    expect(verdictKindOf(researchWorkflowV1, 'review', 'StageCompleted')).toBeNull();
  });
});
