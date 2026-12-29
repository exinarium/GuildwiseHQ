import { describe, expect, it } from 'vitest';
import {
  GitHubAccessRequestDtoSchema,
  GitHubAccessStatusDtoSchema,
  githubAccessRefusal,
} from '../src/index.ts';

describe('githubAccessRefusal', () => {
  it('maps each sentence the runner sends for a refused access change to its code', () => {
    expect(githubAccessRefusal('GitHub is not connected on this computer.')).toBe('not_connected');
    expect(githubAccessRefusal('nobody is not an account or organisation this sign-in can see.')).toBe(
      'unknown_owner',
    );
    expect(githubAccessRefusal('the GitHub limit could not be read: Unexpected token')).toBe('unreadable');
    expect(githubAccessRefusal('command github.access is not supported by this Guildwise app version')).toBe(
      'unsupported',
    );
  });

  it('still maps the unsupported answer of an older runner, in its old wording', () => {
    expect(githubAccessRefusal('command github.access is not supported by this runner version')).toBe(
      'unsupported',
    );
  });

  it('reads the sentence without caring about case', () => {
    expect(githubAccessRefusal('GITHUB IS NOT CONNECTED ON THIS COMPUTER.')).toBe('not_connected');
  });

  it('gives other for a payload error, an unknown text or no text, and never throws', () => {
    expect(githubAccessRefusal('[{"code":"invalid_type","path":["limit"]}]')).toBe('other');
    expect(githubAccessRefusal('something new')).toBe('other');
    expect(githubAccessRefusal(null)).toBe('other');
    expect(githubAccessRefusal(undefined)).toBe('other');
    expect(githubAccessRefusal('')).toBe('other');
  });
});

describe('GitHub access answers', () => {
  it('the request answer works with and without a command id (an older server)', () => {
    expect(GitHubAccessRequestDtoSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(GitHubAccessRequestDtoSchema.parse({ ok: true, commandId: 'c1' }).commandId).toBe('c1');
  });

  it('the status carries only a known code, never the raw error', () => {
    expect(GitHubAccessStatusDtoSchema.parse({ state: 'refused', reason: 'unknown_owner' }).reason).toBe(
      'unknown_owner',
    );
    expect(
      GitHubAccessStatusDtoSchema.safeParse({ state: 'refused', reason: 'boom at line 3' }).success,
    ).toBe(false);
    expect(GitHubAccessStatusDtoSchema.parse({ state: 'pending', reason: null }).state).toBe('pending');
  });
});
