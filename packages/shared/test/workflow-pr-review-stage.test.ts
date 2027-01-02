import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLES,
  codeWorkflowV5,
  DomainEventSchema,
  explainIssues,
  getStage,
  validateWorkflow,
  type WorkflowDefinition,
} from '../src/index.ts';

/** The 'Review on GitHub' server stage: only after Finalize, with the outcomes posted and not_posted. */

const prCodes = (def: unknown) =>
  validateWorkflow(def, BUILTIN_ROLES)
    .map((i) => i.code)
    .filter((c) => c.startsWith('pr_review'));

/** The code workflow with a review stage between Finalize and wherever Finalize led. */
function withReviewStage(): WorkflowDefinition {
  const def = structuredClone(codeWorkflowV5);
  const fin = getStage(def, 'finalize');
  const finalized = fin?.outcomes.find((o) => o.id === 'finalized');
  if (!fin || !finalized) throw new Error('the code workflow has no finalized outcome');
  const after = finalized.to;
  const template = fin.outcomes[0];
  def.stages.push({
    ...structuredClone(getStage(def, 'finalize')),
    id: 'github_review',
    name: 'Review on GitHub',
    kind: 'server',
    server: { action: 'pr_review' },
    claimRole: null,
    worktree: 'none',
    when: undefined,
    outcomes: [
      {
        ...structuredClone(template),
        id: 'posted',
        label: 'Posted',
        kind: 'success',
        to: after,
        effect: 'none',
      },
      {
        ...structuredClone(template),
        id: 'not_posted',
        label: 'Not posted',
        kind: 'failure',
        to: after,
        effect: 'none',
      },
    ],
  } as WorkflowDefinition['stages'][number]);
  finalized.to = 'github_review';
  return def;
}

describe('Review on GitHub workflow stage', () => {
  it('after Finalize with both outcomes it is valid', () => {
    expect(prCodes(withReviewStage())).toEqual([]);
  });

  it('entered from any other stage or outcome it must follow Finalize', () => {
    const def = withReviewStage();
    const other = def.stages.find(
      (s) => s.id !== 'finalize' && s.id !== 'github_review' && s.outcomes.length,
    );
    const first = other?.outcomes[0];
    if (!first) throw new Error('no other stage');
    first.to = 'github_review';
    expect(prCodes(def)).toContain('pr_review_not_after_finalize');
    const text = explainIssues(validateWorkflow(def, BUILTIN_ROLES), def).find(
      (i) => i.code === 'pr_review_not_after_finalize',
    )?.text;
    expect(text).toMatch(/must follow Finalize/);
  });

  it('needs the outcomes posted and not_posted', () => {
    const def = withReviewStage();
    const st = getStage(def, 'github_review');
    if (!st) throw new Error('no stage');
    st.outcomes = st.outcomes.filter((o) => o.id !== 'not_posted');
    expect(prCodes(def)).toEqual(['pr_review_outcomes']);
  });

  it('a finalized card may move into a review stage', () => {
    const base = { cardId: '11111111-1111-4111-8111-111111111111', action: 'merge', resultRef: {} };
    const parse = (toStage: string) =>
      DomainEventSchema.safeParse({ type: 'CardFinalized', payload: { ...base, toStage } }).success;
    expect(parse('github_review')).toBe(true);
    expect(parse('manual_qa')).toBe(true);
  });
});
