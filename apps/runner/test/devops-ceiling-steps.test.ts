import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Approvals } from '../src/policy/approvals.ts';
import { beyondCeiling, beyondCeilingItems } from '../src/policy/gate.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';

/**
 * A12.3: what a server switch asks beyond the local ceiling is one local step per folder (or Docker), whatever the number
 * of requests that ask, and the step drops by itself once the ceiling covers it.
 */
const CLI = '/home/guildwise-runner/.local/bin/guildwise-runner';
const policyOf = (over: Partial<Policy> = {}): Policy =>
  PolicySchema.parse({ ...DEFAULT_POLICY, setupDone: true, ...over });
const access = (over = {}) => ({
  allowInstall: false,
  allowDocker: false,
  sudo: false,
  allowedPaths: [] as string[],
  ...over,
});
const inRoots = (p: string, roots: readonly string[]) => roots.some((r) => p === r || p.startsWith(`${r}/`));

describe('beyondCeilingItems', () => {
  it('names Docker and each folder the ceiling does not cover, and beyondCeiling keeps its strings', () => {
    const p = policyOf({ ceiling: { docker: false, mountRoots: ['/srv'], containerEgress: false } });
    const a = access({ allowDocker: true, allowedPaths: ['/srv/app', '/etc', '/opt/x'] });
    expect(beyondCeilingItems(p, a, inRoots)).toEqual([
      { kind: 'docker' },
      { kind: 'folder', path: '/etc' },
      { kind: 'folder', path: '/opt/x' },
    ]);
    expect(beyondCeiling(p, a, inRoots)).toEqual(['Docker', 'the folder /etc', 'the folder /opt/x']);
  });

  it('nothing is beyond when the ceiling covers everything', () => {
    const p = policyOf({ ceiling: { docker: true, mountRoots: ['/srv'], containerEgress: false } });
    expect(beyondCeilingItems(p, access({ allowDocker: true, allowedPaths: ['/srv/a'] }), inRoots)).toEqual(
      [],
    );
  });
});

function env(covers?: (path: string, p: Policy) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-ceil-'));
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  const approvals = new Approvals({
    policy: store,
    held: new HeldStore(dir),
    passkeys: new PasskeyStore(dir),
    pairing: '/data/pairing-1',
    serverOrigin: 'https://hq.example',
    send: () => undefined,
    execute: async () => undefined,
    refuse: () => undefined,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    cli: CLI,
    ...(covers ? { ceilingCovers: covers } : {}),
  });
  const step = (key: string, match: string[]) =>
    approvals.needStep({ key, kind: 'devops.ceiling', summary: 'x', verb: 'setup', match });
  return { store, approvals, step };
}

describe('the devops.ceiling local step', () => {
  it('two requests for the same folder leave one step, with the unchanged `setup` command', () => {
    const t = env();
    expect(t.step('devops.ceiling:folder:abc', ['folder', '/srv/app'])).toBe(`${CLI} setup`);
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    t.step('devops.ceiling:folder:def', ['folder', '/srv/other']);
    expect(t.approvals.listSteps().map((s) => s.key)).toEqual([
      'devops.ceiling:folder:abc',
      'devops.ceiling:folder:def',
    ]);
  });

  it('a folder step drops once the ceiling covers it; the others stay', () => {
    let covered = false;
    const t = env((path) => covered && path === '/srv/app');
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    t.step('devops.ceiling:folder:def', ['folder', '/srv/other']);
    expect(t.approvals.listSteps()).toHaveLength(2);
    covered = true;
    expect(t.approvals.listSteps().map((s) => s.key)).toEqual(['devops.ceiling:folder:def']);
  });

  it('a folder step stays while nothing can say the ceiling covers it (today)', () => {
    const t = env();
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    expect(t.approvals.listSteps()).toHaveLength(1);
  });

  it('the Docker step drops once the ceiling allows Docker', () => {
    const t = env();
    t.store.write({ ...t.store.get(), ceiling: { ...t.store.get().ceiling, docker: false } });
    t.step('devops.ceiling:docker', ['docker']);
    expect(t.approvals.listSteps()).toHaveLength(1);
    t.store.write({ ...t.store.get(), ceiling: { ...t.store.get().ceiling, docker: true } });
    expect(t.approvals.listSteps()).toHaveLength(0);
  });
});
