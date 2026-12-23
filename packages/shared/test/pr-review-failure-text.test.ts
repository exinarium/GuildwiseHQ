import { describe, expect, it } from 'vitest';
import { prReviewFailureText, redactSecretShapes } from '../src/index.ts';

describe('redactSecretShapes', () => {
  it('masks forge tokens, credentials in a URL and keyed secrets', () => {
    const ghp = `ghp_${'a'.repeat(36)}`;
    const pat = `github_pat_${'B'.repeat(30)}`;
    const out = redactSecretShapes(
      `HTTP 403 with ${ghp} and ${pat} at https://user:pw@github.com/x token=abc123 password: hunter2`,
    );
    expect(out).not.toContain(ghp);
    expect(out).not.toContain(pat);
    expect(out).not.toContain('user:pw');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('HTTP 403');
    expect(out).toContain('https://***@github.com/x');
  });

  it('leaves text without secrets as it is', () => {
    expect(redactSecretShapes('the pull request could not be found')).toBe(
      'the pull request could not be found',
    );
    expect(redactSecretShapes('')).toBe('');
  });
});

describe('prReviewFailureText', () => {
  it.each([
    ['failed: not_found', 'the pull request could not be found on GitHub'],
    ['failed: forbidden', 'GitHub refused the review (no access)'],
    ['failed: unreachable', 'GitHub could not be reached'],
    ['timed_out: timeout', 'the review took too long and was stopped'],
    ['failed: no_token', 'no comment-only GitHub token is set for this repository'],
    ['failed: head_moved', 'the pull request changed while it was reviewed'],
    ['failed: stale_head', 'the pull request changed while it was reviewed'],
    ['failed: heads_differ', 'the pull request changed while it was reviewed'],
    ['failed: runtime_unavailable', 'no reviewer workstation could run the review'],
    ['failed: no_checkout', 'no reviewer workstation could run the review'],
    ['failed: post_unfinished', 'posting to GitHub did not finish'],
    ['failed: model_error', 'the reviewer model failed'],
    ['failed: bad_output', 'the reviewer model failed'],
    ['cancelled: cancelled', 'the review was cancelled'],
  ])('%s', (reason, text) => {
    expect(prReviewFailureText(reason)).toBe(text);
  });

  it('keeps an unknown reason in brackets, and says so when there is none', () => {
    expect(prReviewFailureText('skipped: daily cap')).toBe(
      'the review could not run or be posted (skipped: daily cap)',
    );
    expect(prReviewFailureText(null)).toBe('the review could not run or be posted (unknown reason)');
    expect(prReviewFailureText('failed: constructor')).toBe(
      'the review could not run or be posted (failed: constructor)',
    );
  });
});
