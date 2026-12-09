import { type WorkflowDefinition, WorkflowDefinitionSchema } from '../schema.ts';
import { codeWorkflowV7 } from './code-v7.ts';

/**
 * `code` version 8: version 7 with one change. A failed test sends the card itself back to Build as rework, with the
 * failure evidence in the rework note. No bug child card is opened (the `code-bugfix` workflow is retired). Shipped as a
 * new version because built-ins register once per (key, version).
 */
export const codeWorkflowV8: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  ...codeWorkflowV7,
  version: 8,
  stages: codeWorkflowV7.stages.map((s) =>
    s.id !== 'test'
      ? s
      : {
          ...s,
          outcomes: s.outcomes.map((o) => {
            if (o.id !== 'fail') return o;
            const { effect: _legacy, ...rest } = o;
            return { ...rest, label: 'Tests fail: back to Build', to: 'build', rework: true };
          }),
        },
  ),
});
