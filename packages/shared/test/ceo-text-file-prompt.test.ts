import { describe, expect, it } from 'vitest';
import { CEO_CLI_HELP, CEO_RULES_TEXT, renderCeoChatSection } from '../src/prompt/ceo.ts';

/**
 * GWP-751: the CEO is told to write a long text, or one with shell examples, to a scratch file and pass it with
 * `--text-file` (or `--reason-file`), and that a command's text can match a permission rule.
 */
describe('CEO instructions for texts from a file (GWP-751)', () => {
  it('the rules tell the CEO to use a scratch file and --text-file, and say that a text can match a permission rule', () => {
    expect(CEO_RULES_TEXT).toContain('scratch folder');
    expect(CEO_RULES_TEXT).toContain('--text-file');
    expect(CEO_RULES_TEXT).toContain('--reason-file');
    expect(CEO_RULES_TEXT).toContain('permission rules');
    expect(CEO_RULES_TEXT).toContain('shell examples');
  });

  it('the chat section (the owner chat) carries the same rule', () => {
    const chat = renderCeoChatSection('');
    expect(chat).toContain('--text-file');
    expect(chat).toContain('permission rules');
  });

  it('the help of `aom ceo act` shows the --text-file and --reason-file forms with an example', () => {
    expect(CEO_CLI_HELP).toContain('--text-file <path>');
    expect(CEO_CLI_HELP).toContain('--reason-file <path>');
    expect(CEO_CLI_HELP).toContain('aom ceo act intake --project GWP --text-file');
  });
});
