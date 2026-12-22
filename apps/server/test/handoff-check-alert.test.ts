import { describe, expect, it } from 'vitest';
import { brokenCheckAlertBody } from '../src/commands/handoff-checks.ts';

describe('brokenCheckAlertBody', () => {
  it('names the timeout, both limits and the time-limit field of a check', () => {
    const body = brokenCheckAlertBody(
      {
        name: 'typecheck',
        kind: 'check',
        status: 'timeout',
        summary: 'timed out after 5 minutes, retried with 10 minutes, timed out again',
      },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('"typecheck" timed out on devbox');
    expect(body).toContain('timed out after 5 minutes, retried with 10 minutes, timed out again');
    expect(body).toContain('Tests and settings > Checks');
    expect(body).toContain('Longest run (minutes)');
    expect(body).toContain('GWP-1');
  });

  it("names a unit suite's handoff limit field", () => {
    const body = brokenCheckAlertBody(
      { name: 'unit', kind: 'unit', status: 'timeout', summary: 'timed out after 5 minutes' },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('Longest handoff run (minutes)');
  });

  it('keeps the tool-or-command text for an error', () => {
    const body = brokenCheckAlertBody(
      { name: 'lint', kind: 'check', status: 'error', summary: 'missing tool: spawn x ENOENT' },
      'devbox',
      'GWP-1',
    );
    expect(body).toContain('"lint" cannot run on devbox: missing tool: spawn x ENOENT.');
    expect(body).toContain('Fix the tool or the command');
    expect(body).not.toContain('Longest run');
  });
});
