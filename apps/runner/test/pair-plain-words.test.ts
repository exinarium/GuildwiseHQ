import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  serverCaOptions,
  serverFetch,
  unreachableReason,
  unreachableWords,
} from '../src/health/instance-ca.ts';
import { pairNextStep, serviceRunsHere } from '../src/pair-request.ts';
import { addPairing } from '../src/pairings.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const coded = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) });

describe('unreachableReason', () => {
  it('reads the cause undici puts under fetch failed', () => {
    expect(unreachableReason(coded('ENOTFOUND'))).toBe('name');
    expect(unreachableReason(coded('EAI_AGAIN'))).toBe('name');
    expect(unreachableReason(coded('ECONNREFUSED'))).toBe('refused');
    expect(unreachableReason(coded('UND_ERR_CONNECT_TIMEOUT'))).toBe('timeout');
    expect(unreachableReason(coded('ETIMEDOUT'))).toBe('timeout');
    expect(unreachableReason(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))).toBe('timeout');
    expect(unreachableReason(coded('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toBe('certificate');
    expect(unreachableReason(coded('SELF_SIGNED_CERT_IN_CHAIN'))).toBe('certificate');
    expect(unreachableReason(coded('ERR_TLS_CERT_ALTNAME_INVALID'))).toBe('certificate');
    expect(unreachableReason(new Error('unable to verify the first certificate'))).toBe('certificate');
    expect(unreachableReason(coded('EPIPE'))).toBe('other');
    expect(unreachableReason('boom')).toBe('other');
  });

  it('says each reason in plain words', () => {
    const missing = { kind: 'missing' as const, path: '/etc/x/ca.pem' };
    expect(unreachableWords('certificate', missing)).toBe(
      'its certificate is not trusted (no usable certificate authority file at /etc/x/ca.pem)',
    );
    expect(unreachableWords('certificate', { kind: 'ok', path: '/etc/x/ca.pem', pem: 'P' })).toBe(
      'its certificate is not trusted',
    );
    expect(unreachableWords('certificate')).toBe('its certificate is not trusted');
    expect(unreachableWords('name', missing)).toBe('the name was not found');
    expect(unreachableWords('refused', missing)).toBe('the connection was refused');
    expect(unreachableWords('timeout', missing)).toBe('it did not answer in time');
    expect(unreachableWords('other', missing)).toBe('the connection failed');
  });
});

describe('serverFetch and serverCaOptions', () => {
  it('add nothing without an instance CA', async () => {
    expect(serverCaOptions(undefined)).toEqual({});
    const sf = serverFetch(undefined);
    await expect(sf.close()).resolves.toBeUndefined();
  });

  it('trust the system roots plus the instance CA', () => {
    const o = serverCaOptions('PEM');
    expect(o.ca?.at(-1)).toBe('PEM');
    expect((o.ca?.length ?? 0) > 1).toBe(true);
  });
});

describe('pairNextStep', () => {
  const cmd = (s: string) => `guildwise-runner ${s}`;
  it('says the service connects by itself, without repos add or start', () => {
    for (const office of [true, false]) {
      const t = pairNextStep({ office, serviceRuns: true, cmd });
      expect(t).toContain('connects by itself within a minute');
      expect(t).not.toContain('repos add');
      expect(t).not.toContain('start');
    }
  });

  it('keeps the old next steps without a running service', () => {
    expect(pairNextStep({ office: false, serviceRuns: false, cmd })).toBe(
      'Next: `guildwise-runner repos add <path>` for your code folders, then `guildwise-runner start`.',
    );
    expect(pairNextStep({ office: true, serviceRuns: false, cmd })).toBe(
      'Office work only: business agents on an AI API key, no files and no shell. Next: `guildwise-runner start`, then enter the key on the page it opens.',
    );
  });
});

describe('serviceRunsHere', () => {
  /** An install root as the installer lays it out: <root>/<version>/aom-runner/dist/cli.js, `current` and `service-mode`. */
  const install = (mode: string | null): string => {
    const root = tmp();
    const dist = join(root, '1.12.0', 'aom-runner', 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'cli.js'), '');
    symlinkSync(join(root, '1.12.0', 'aom-runner'), join(root, 'current'));
    if (mode) writeFileSync(join(root, 'service-mode'), `${mode}\n`);
    return join(dist, 'cli.js');
  };
  const never = () => false;

  it('is true for a systemd or launchd install', () => {
    expect(serviceRunsHere(tmp(), never, install('systemd'))).toBe(true);
    expect(serviceRunsHere(tmp(), never, install('launchd'))).toBe(true);
  });

  it('is false for a background install or none, unless a pairing runner is alive', () => {
    expect(serviceRunsHere(tmp(), never, install('background'))).toBe(false);
    expect(serviceRunsHere(tmp(), never, undefined)).toBe(false);
    const data = tmp();
    addPairing(data, {
      serverUrl: 'https://gw.example.com',
      label: 'vm',
      workstationId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      runnerToken: `aomr_${'x'.repeat(43)}`,
      mock: false,
    });
    expect(serviceRunsHere(data, () => true, undefined)).toBe(true);
  });
});
