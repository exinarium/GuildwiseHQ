import { describe, expect, it } from 'vitest';
import { DomainEventSchema } from '../src/events/index.ts';
import { JourneyDefinitionSchema } from '../src/journeys/schema.ts';

const base = {
  name: 'J',
  description: '',
  recordType: 'client',
  firstStepId: 'a',
  steps: [{ kind: 'workflow', id: 'a', label: 'A', workflowKey: 'w', fieldsIn: [] }],
  handoffs: [],
};

describe('journey step: may read the form submission', () => {
  it('parses an old definition to the identical object (no flag, no requires)', () => {
    const only = { ...base, steps: [base.steps[0]] };
    const parsed = JourneyDefinitionSchema.parse(only);
    expect(parsed).toEqual(only);
    expect('readsSubmission' in (parsed.steps[0] as object)).toBe(false);
    expect('requires' in parsed).toBe(false);
  });

  it('round-trips the flag on and off', () => {
    const only = { ...base, steps: [base.steps[0]] };
    for (const flag of [true, false]) {
      const d = JourneyDefinitionSchema.parse({
        ...only,
        steps: [{ ...only.steps[0], readsSubmission: flag }],
      });
      const again = JourneyDefinitionSchema.parse(JSON.parse(JSON.stringify(d)));
      expect(again.steps[0]).toMatchObject({ kind: 'workflow', readsSubmission: flag });
    }
  });

  it('accepts a journey that requires the upload scanner', () => {
    const only = { ...base, steps: [base.steps[0]] };
    expect(JourneyDefinitionSchema.parse({ ...only, requires: { uploadScan: true } }).requires).toEqual({
      uploadScan: true,
    });
    expect(JourneyDefinitionSchema.parse({ ...only, requires: {} }).requires).toEqual({});
    expect(() => JourneyDefinitionSchema.parse({ ...only, requires: { uploadScan: 'yes' } })).toThrow();
  });
});

describe('FormSubmissionOpened event', () => {
  const ev = (payload: Record<string, unknown>) =>
    DomainEventSchema.safeParse({ type: 'FormSubmissionOpened', payload });
  const ids = {
    submissionId: '0190a000-0000-7000-8000-000000000002',
    instanceId: '0190a000-0000-7000-8000-000000000003',
  };

  it('accepts ids, action and outcome', () => {
    const r = ev({ ...ids, action: 'view', outcome: 'ok', fileId: 'a'.repeat(32), fieldId: 'cv' });
    expect(r.success).toBe(true);
  });

  it('refuses an unknown action, outcome or a file id that is not derived', () => {
    expect(ev({ ...ids, action: 'rank', outcome: 'ok' }).success).toBe(false);
    expect(ev({ ...ids, action: 'view', outcome: 'rejected' }).success).toBe(false);
    expect(ev({ ...ids, action: 'view', outcome: 'ok', fileId: 'cv.pdf' }).success).toBe(false);
  });
});
