import { describe, expect, it } from 'vitest';
import {
  CONTINUE_COMMAND_LINE,
  ClaimReleaseReason,
  isTerminalReport,
  renderInstructions,
  STILL_BLOCKED_WITH_CONTINUE,
  ShiftBriefSchema,
  ShiftReportSchema,
} from '../src/index.ts';
import { buildBrief } from './fixtures.ts';

const withContinue = () => {
  const brief = buildBrief();
  return { ...brief, shift: { ...brief.shift, continueAllowed: true } };
};

const howToReport = (text: string): string => text.slice(text.indexOf('# How to report'));

describe('aom continue in the build prompt', () => {
  it('offers aom continue and the changed blocked sentence when the server takes it', () => {
    const out = renderInstructions(withContinue());
    expect(out).toContain(CONTINUE_COMMAND_LINE);
    expect(out).toContain('`aom continue --note "<what is done, what is next>"`');
    expect(out).toContain(STILL_BLOCKED_WITH_CONTINUE);
    expect(out).not.toContain('run the question command (or the handoff command if the work is done)');
  });

  it('keeps the How to report text unchanged without the flag', () => {
    const plain = howToReport(renderInstructions(buildBrief()));
    expect(plain).not.toContain('aom continue');
    expect(plain).toContain(
      'and never apply an entry you did not create. If you are still blocked, commit what you have and run the question command (or the handoff command if the work is done) with a note that says what is finished, what is uncommitted and which command you could not run.',
    );
    const explicitFalse = buildBrief();
    explicitFalse.shift = { ...explicitFalse.shift, continueAllowed: false };
    expect(howToReport(renderInstructions(explicitFalse))).toBe(plain);
  });

  it('the flag is optional in the brief schema', () => {
    expect(ShiftBriefSchema.shape.shift.parse(buildBrief().shift).continueAllowed).toBeUndefined();
    expect(ShiftBriefSchema.shape.shift.parse(withContinue().shift).continueAllowed).toBe(true);
  });
});

describe('the continue report', () => {
  it('parses and is terminal', () => {
    const report = ShiftReportSchema.parse({ kind: 'continue', note: 'batch 2 done; next: batch 3' });
    expect(report).toEqual({ kind: 'continue', note: 'batch 2 done; next: batch 3' });
    expect(isTerminalReport(report)).toBe(true);
  });

  it('needs a note', () => {
    expect(ShiftReportSchema.safeParse({ kind: 'continue', note: '' }).success).toBe(false);
    expect(ShiftReportSchema.safeParse({ kind: 'continue' }).success).toBe(false);
  });

  it('is a claim release reason', () => {
    expect(ClaimReleaseReason.parse('continue')).toBe('continue');
  });
});
