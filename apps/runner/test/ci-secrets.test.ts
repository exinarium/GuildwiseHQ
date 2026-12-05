import type { CiJob } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { type CiSecretsDeps, ciJobSecrets } from '../src/ci/secrets.ts';
import { redact, unregisterSecret } from '../src/secrets/redact.ts';

const SHA = 'a'.repeat(64);
const job: CiJob = {
  name: 'test',
  services: [],
  secrets: ['NPM_TOKEN'],
  steps: [{ name: 'a', run: 'true' }],
};

function deps(over: Partial<CiSecretsDeps> = {}): CiSecretsDeps & { hold: ReturnType<typeof vi.fn> } {
  const hold = vi.fn();
  return {
    projectId: 'p1',
    repoName: 'acme/web',
    path: 'ci/acme__web.yml',
    sha256: SHA,
    computer: 'box-1',
    grants: [{ job: 'test', secret: 'NPM_TOKEN' }],
    approvals: { get: () => SHA },
    valuesFor: () => ({ NPM_TOKEN: 'npm-value-xyz' }),
    ...over,
    hold,
  } as CiSecretsDeps & { hold: ReturnType<typeof vi.fn> };
}

describe('ciJobSecrets', () => {
  it('not granted on the server: not supplied, the job still runs', async () => {
    const r = await ciJobSecrets(deps({ grants: [] }), job);
    expect(r.env).toEqual({});
    expect(r.blocked).toBeUndefined();
    expect(r.report).toEqual([{ name: 'NPM_TOKEN', supplied: false, reason: 'not granted' }]);
  });

  it('a grant for another job does not count', async () => {
    const r = await ciJobSecrets(deps({ grants: [{ job: 'build', secret: 'NPM_TOKEN' }] }), job);
    expect(r.env).toEqual({});
  });

  it('granted but not released here: the hold is raised and the job is blocked', async () => {
    const d = deps({ approvals: { get: () => undefined } });
    const r = await ciJobSecrets(d, job);
    expect(r.blocked).toContain('waiting for your yes on box-1');
    expect(r.env).toEqual({});
    expect(d.hold).toHaveBeenCalledTimes(1);
    const h = d.hold.mock.calls[0]?.[0];
    expect(h.kind).toBe('ci.secret_release');
    expect(h.replay).toEqual({
      type: 'ci.secret',
      body: { projectId: 'p1', path: 'ci/acme__web.yml', job: 'test', secret: 'NPM_TOKEN', sha256: SHA },
    });
  });

  it('released for another CI checks version: blocked again', async () => {
    const d = deps({ approvals: { get: () => 'b'.repeat(64) } });
    const r = await ciJobSecrets(d, job);
    expect(r.blocked).toBeDefined();
    expect(d.hold).toHaveBeenCalled();
  });

  it('released but no value stored here: blocked', async () => {
    const r = await ciJobSecrets(deps({ valuesFor: () => ({}) }), job);
    expect(r.blocked).toBe('NPM_TOKEN is not stored on box-1');
  });

  it('granted, released for this version and stored: supplied and registered for masking', async () => {
    const r = await ciJobSecrets(deps(), job);
    try {
      expect(r.env).toEqual({ NPM_TOKEN: 'npm-value-xyz' });
      expect(r.report).toEqual([{ name: 'NPM_TOKEN', supplied: true }]);
      expect(redact('x npm-value-xyz y')).toBe('x *** y');
    } finally {
      unregisterSecret('npm-value-xyz');
    }
  });
});
