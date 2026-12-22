import { describe, expect, it } from 'vitest';
import { DomainEventSchema } from '../src/events/index.ts';
import { allowedOn, JourneyDefinitionSchema, validateJourney } from '../src/journeys/index.ts';

const U = '0190c1a2-0000-7000-8000-000000000001';
const def = (steps: unknown[], handoffs: unknown[], first = 'a') =>
  JourneyDefinitionSchema.parse({ name: 'J', recordType: 'client', firstStepId: first, steps, handoffs });
const wf = (id: string) => ({ kind: 'workflow', id, label: id, workflowKey: 'w' });
const review = (id: string, source?: unknown) => ({
  kind: 'pr_review',
  id,
  label: 'Review on GitHub',
  ...(source ? { source } : {}),
});
const codes = (d: ReturnType<typeof def>) => validateJourney(d).errors.map((e) => e.code);
const warnings = (d: ReturnType<typeof def>) => validateJourney(d).warnings.map((e) => e.code);

describe('Review on GitHub step', () => {
  it('defaults to the change of the previous card', () => {
    const d = def([wf('a'), review('r')], [{ id: 'h', from: 'a', to: 'r' }]);
    const s = d.steps[1];
    expect(s.kind).toBe('pr_review');
    if (s.kind === 'pr_review') expect(s.source).toEqual({ from: 'previous_card' });
  });

  it('parses a branch source with a repository and a branch, and a template with nulls', () => {
    const d = def([review('a', { from: 'branch', repoId: U, branch: 'main' })], []);
    const s = d.steps[0];
    if (s.kind === 'pr_review') expect(s.source).toEqual({ from: 'branch', repoId: U, branch: 'main' });
    const t = def([review('a', { from: 'branch' })], []);
    const ts = t.steps[0];
    if (ts.kind === 'pr_review') expect(ts.source).toEqual({ from: 'branch', repoId: null, branch: null });
  });

  it('refuses an unsafe branch name', () => {
    expect(() => def([review('a', { from: 'branch', repoId: U, branch: '../x' })], [])).toThrow();
  });

  it('a branch source needs its repository and branch', () => {
    const c = codes(def([review('a', { from: 'branch' })], []));
    expect(c).toContain('no_repo');
    expect(c).toContain('no_branch');
    expect(codes(def([review('a', { from: 'branch', repoId: U, branch: 'main' })], []))).not.toContain(
      'no_repo',
    );
  });

  it('the previous card needs a workflow step that reaches it', () => {
    expect(codes(def([review('a')], []))).toContain('no_previous_card');
    const d = def(
      [wf('a'), { kind: 'wait', id: 'w', label: 'w' }, review('r')],
      [
        { id: 'h1', from: 'a', to: 'w' },
        { id: 'h2', from: 'w', to: 'r' },
      ],
    );
    expect(codes(d)).not.toContain('no_previous_card');
  });

  it('ends done or failed, never approved; a missing failed handoff is a warning', () => {
    expect(allowedOn('pr_review')).toEqual(['done', 'failed', 'cancelled', 'any']);
    const bad = def(
      [wf('a'), review('r')],
      [
        { id: 'h1', from: 'a', to: 'r' },
        { id: 'h2', from: 'r', on: 'approved', to: 'end' },
      ],
    );
    expect(codes(bad)).toContain('handoff_on_invalid');
    const noFailed = def(
      [wf('a'), review('r')],
      [
        { id: 'h1', from: 'a', to: 'r' },
        { id: 'h2', from: 'r', on: 'done', to: 'end' },
      ],
    );
    expect(codes(noFailed)).toEqual([]);
    expect(warnings(noFailed)).toContain('no_failed_handoff');
  });

  it('a JourneyStepEntered event can name the step kind', () => {
    const e = DomainEventSchema.safeParse({
      type: 'JourneyStepEntered',
      payload: { instanceId: U, visit: 1, stepId: 'r', kind: 'pr_review' },
    });
    expect(e.success).toBe(true);
  });
});
