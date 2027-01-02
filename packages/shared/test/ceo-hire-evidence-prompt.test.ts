import { describe, expect, it } from 'vitest';
import { CEO_CLI_HELP } from '../src/prompt/ceo.ts';

/** The CEO learns the hire evidence up front, not only from a refusal. */
describe('CEO help for hire evidence', () => {
  it('names gap:<role> and the add_to_role recommendation as evidence', () => {
    expect(CEO_CLI_HELP).toContain('gap:<role>');
    expect(CEO_CLI_HELP).toContain('hr:add_to_role:<project>:<role>');
  });

  it('says only a hire that completes the approved team stays outside the limits', () => {
    expect(CEO_CLI_HELP).toContain('only a hire that completes the team the owner approved');
  });
});
