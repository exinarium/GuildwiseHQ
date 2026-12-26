import { BUSINESS_WORKFLOWS } from '../business.ts';
import { canonicalWorkflowKey } from '../legacy.ts';
import type { WorkflowDefinition } from '../schema.ts';
import { codeWorkflowV1, codeWorkflowV2 } from './code.ts';
import { codeWorkflowV3 } from './code-v3.ts';
import { codeWorkflowV4 } from './code-v4.ts';
import { codeWorkflowV5 } from './code-v5.ts';
import { codeWorkflowV6 } from './code-v6.ts';
import { codeWorkflowV7, DESIGN_GATE_STAGE } from './code-v7.ts';
import { codeWorkflowV8 } from './code-v8.ts';
import {
  codeWorkflowV9,
  DESIGN_REVIEW_AGENT_OUTCOMES,
  DESIGN_REVIEW_STAGE,
  DESIGN_REVIEW_TO_ADA,
} from './code-v9.ts';
import { feedWorkflowV1 } from './feed.ts';
import { researchWorkflowV1 } from './research.ts';

export {
  codeWorkflowV1,
  codeWorkflowV2,
  codeWorkflowV3,
  codeWorkflowV4,
  codeWorkflowV5,
  codeWorkflowV6,
  codeWorkflowV7,
  codeWorkflowV8,
  codeWorkflowV9,
  DESIGN_GATE_STAGE,
  DESIGN_REVIEW_AGENT_OUTCOMES,
  DESIGN_REVIEW_STAGE,
  DESIGN_REVIEW_TO_ADA,
  feedWorkflowV1,
  researchWorkflowV1,
};

/** Every built-in definition, all versions. Registered at server boot if missing. Old versions are never removed. */
export const BUILTIN_WORKFLOWS: readonly WorkflowDefinition[] = [
  codeWorkflowV1,
  codeWorkflowV2,
  codeWorkflowV3,
  codeWorkflowV4,
  codeWorkflowV5,
  codeWorkflowV6,
  codeWorkflowV7,
  codeWorkflowV8,
  codeWorkflowV9,
  researchWorkflowV1,
  feedWorkflowV1,
  ...BUSINESS_WORKFLOWS,
];

/** Built-in keys that were retired: no organization may take them. Their stored rows stay so pinned cards render. */
export const RETIRED_BUILTIN_WORKFLOW_KEYS: readonly string[] = ['code-bugfix'];

export function getBuiltinWorkflow(key: string, version?: number): WorkflowDefinition | undefined {
  const matches = BUILTIN_WORKFLOWS.filter(
    (w) => w.key === canonicalWorkflowKey(key) && (version === undefined || w.version === version),
  );
  return matches.sort((a, b) => b.version - a.version)[0];
}
