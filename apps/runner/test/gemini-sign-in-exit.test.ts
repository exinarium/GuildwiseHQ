import { describe, expect, it } from 'vitest';
import { geminiSignInExit } from '../src/adapters/gemini-stream-parser.ts';

const SKIPPED =
  "Security Warning: Skipping system defaults file '/d/agents/a/gemini/aom-sessions/c1/settings.json': Parent directory /d/agents/a/gemini/aom-sessions/c1 is not owned by root (uid 0)";

describe('GWP-698: exit code 41 names the sign-in as the cause', () => {
  it('an auth type the CLI cannot use (gateway): the sign-in, not the security warnings; a configuration error', () => {
    const r = geminiSignInExit(41, `${SKIPPED}\nInvalid auth method selected.\n`, 'gemini-api-key');
    expect(r?.text).toMatch(
      /^Gemini sign-in failed \(exit code 41\): the Gemini CLI did not accept the Google Gemini key sign-in/,
    );
    expect(r?.text).toContain('gateway');
    expect(r?.text).toContain('skipped its settings file');
    expect(r?.text).not.toMatch(/^Security Warning/);
    expect(r?.stderr).toBe('Invalid auth method selected.');
    expect(r?.configError).toBe(true);
  });

  it('no auth type at all (a Google account session): a configuration error', () => {
    const r = geminiSignInExit(
      41,
      `${SKIPPED}\nPlease set an Auth method in your /g/.gemini/settings.json or specify one of the following environment variables before running: GEMINI_API_KEY\n`,
      'oauth-personal',
    );
    expect(r?.text).toContain('Google account sign-in: the CLI found no auth type');
    expect(r?.configError).toBe(true);
  });

  it('a real sign-in problem keeps its message and is not a configuration error', () => {
    const r = geminiSignInExit(41, 'Warning: x\nFailed to login. Message: invalid_grant\n', 'oauth-personal');
    expect(r?.text).toContain('Failed to login. Message: invalid_grant');
    expect(r?.configError).toBe(false);
  });

  it('any other exit is not a sign-in exit', () => {
    expect(geminiSignInExit(1, 'Invalid auth method selected.', 'gemini-api-key')).toBeUndefined();
    expect(geminiSignInExit(null, '', 'gemini-api-key')).toBeUndefined();
    expect(geminiSignInExit(41, '', 'gemini-api-key')?.text).toContain('no reason given');
  });
});
