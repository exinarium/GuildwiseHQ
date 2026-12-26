import { describe, expect, it } from 'vitest';
import { BASELINE_PROMPT } from '../src/review/benchmark/baseline-prompt.ts';
import { PROMPT_HASH_INPUT, promptFingerprint } from '../src/review/benchmark/fingerprint.ts';

describe('the baseline prompt', () => {
  it('is pinned by its hash (a verbatim copy of the prompt before intent review)', () => {
    expect(promptFingerprint(BASELINE_PROMPT.renderers).combinedHash).toBe(BASELINE_PROMPT.combinedHash);
  });

  it('differs from the current prompt and shows none of the intent context', () => {
    expect(promptFingerprint().combinedHash).not.toBe(BASELINE_PROMPT.combinedHash);
    const prompt = BASELINE_PROMPT.renderers.prompt(PROMPT_HASH_INPUT);
    expect(prompt).toContain('<TITLE>');
    expect(prompt).not.toContain('<BODY>');
    expect(prompt).not.toContain('<C1>');
    expect(BASELINE_PROMPT.renderers.instructions()).not.toMatch(/criteri|scope|bloat/i);
  });
});
