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
  hasVerdictStages,
  isClassicVerdictWorkflow,
  LEGACY_CODE_V6_KEY,
  materialiseVariant,
  researchWorkflowV1,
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
