import type { CiJob } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  CI_SECRET_RELEASE_KIND,
  type CiSecretHold,
  type CiSecretRelease,
  type CiSecretsDeps,
  ciJobSecrets,
  ciSecretHeldIn,
  ciSecretHoldKey,
  ciSecretHoldKeyOf,
} from '../src/ci/secrets.ts';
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
    isHeld: () => false,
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

describe('one hold per secret', () => {
  /** An in-memory held list, as the runner keeps it: a hold is pending until it is approved, denied or expires. */
  function desk() {
    const held: CiSecretHold[] = [];
    const approved = new Map<string, string>();
    const slot = (r: Pick<CiSecretRelease, 'projectId' | 'path' | 'job' | 'secret'>) =>
      [r.projectId, r.path, r.job, r.secret].join('|');
    const run = (sha256: string) => {
      const d: CiSecretsDeps = deps({
        sha256,
        approvals: { get: (r) => approved.get(slot(r)) },
        isHeld: (k) => held.some((h) => h.requestKey === k),
      });
      d.hold = (h) => {
        held.push(h);
      };
      return ciJobSecrets(d, job);
    };
    // the passkey click: the release is stored and the held item goes
    const approve = (h: CiSecretHold) => {
      approved.set(slot(h.replay.body), h.replay.body.sha256);
      held.splice(held.indexOf(h), 1);
    };
    return { held, run, approve };
  }

  it('two runs of the same job and secret raise one hold, and the second run still waits', async () => {
    const { held, run } = desk();
    await run(SHA);
    const second = await run(SHA);
    expect(held).toHaveLength(1);
    expect(held[0]?.requestKey).toBe(
      ciSecretHoldKey({
        projectId: 'p1',
        path: 'ci/acme__web.yml',
        job: 'test',
        secret: 'NPM_TOKEN',
        sha256: SHA,
      }),
    );
    expect(second.blocked).toContain('waiting for your yes on box-1');
  });

  it('ten runs while the hold waits: still one hold', async () => {
    const { held, run } = desk();
    for (let i = 0; i < 10; i++) await run(SHA);
    expect(held).toHaveLength(1);
  });

  it('an approved secret raises no new hold and is supplied', async () => {
    const { held, run, approve } = desk();
    await run(SHA);
    approve(held[0] as CiSecretHold);
    const r = await run(SHA);
    try {
      expect(held).toHaveLength(0);
      expect(r.env).toEqual({ NPM_TOKEN: 'npm-value-xyz' });
    } finally {
      unregisterSecret('npm-value-xyz');
    }
  });

  it('a changed CI checks version raises exactly one new hold', async () => {
    const { held, run, approve } = desk();
    await run(SHA);
    approve(held[0] as CiSecretHold);
    const S2 = 'c'.repeat(64);
    await run(S2);
    await run(S2);
    expect(held).toHaveLength(1);
    expect(held[0]?.replay.body.sha256).toBe(S2);
    // a pending hold of the old version and one of the new: two identities
    const fresh = desk();
    await fresh.run(SHA);
    await fresh.run(S2);
    await fresh.run(S2);
    expect(fresh.held).toHaveLength(2);
  });

  it('the key differs per project, file, job, secret and version', () => {
    const base: CiSecretRelease = { projectId: 'p1', path: 'ci/a.yml', job: 'j', secret: 'S', sha256: SHA };
    const keys = new Set(
      [
        base,
        { ...base, projectId: 'p2' },
        { ...base, path: 'ci/b.yml' },
        { ...base, job: 'k' },
        { ...base, secret: 'T' },
        { ...base, sha256: 'b'.repeat(64) },
      ].map(ciSecretHoldKey),
    );
    expect(keys.size).toBe(6);
  });

  it('reads the identity from a held record: only a waiting CI secret release counts', () => {
    const body: CiSecretRelease = { projectId: 'p1', path: 'ci/a.yml', job: 'j', secret: 'S', sha256: SHA };
    const key = ciSecretHoldKey(body);
    const rec = (over: Record<string, unknown> = {}) => ({
      state: 'held',
      kind: CI_SECRET_RELEASE_KIND,
      replay: { type: 'ci.secret', body },
      ...over,
    });
    expect(ciSecretHoldKeyOf(rec())).toBe(key);
    expect(ciSecretHeldIn([rec()], key)).toBe(true);
    expect(ciSecretHeldIn([rec({ state: 'approved' })], key)).toBe(false);
    expect(
      ciSecretHeldIn(
        [rec({ replay: { type: 'ci.secret', body: { ...body, sha256: 'b'.repeat(64) } } })],
        key,
      ),
    ).toBe(false);
    expect(ciSecretHeldIn([rec({ kind: 'shift.start' })], key)).toBe(false);
    expect(
      ciSecretHoldKeyOf(rec({ replay: { type: 'ci.secret', body: { projectId: 'p1' } } })),
    ).toBeUndefined();
  });
});
