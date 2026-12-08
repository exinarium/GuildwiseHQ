import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEPLOY_TARGETS_SEEN_FILE,
  DeployTargetsSeen,
  deployTargetRows,
  type SeenTarget,
} from '../src/policy/deploy-targets-seen.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { PolicySchema } from '../src/policy/schema.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const T1 = '0190a000-0000-7000-8000-0000000000d1';
const T2 = '0190a000-0000-7000-8000-0000000000d2';
const STALE = '0190a000-0000-7000-8000-0000000000d3';
const target = (id: string | null, name: string) => ({
  env: 'production',
  projectKey: 'GWP',
  target: { id, name, kind: 'docker', host: null, appUrl: null },
});

describe('the deploy targets seen on this computer (display only)', () => {
  it('records each target once, newest first; a target without an id is not recorded', () => {
    const s = new DeployTargetsSeen(tmp());
    s.record(target(T1, 'Production'), new Date('2026-12-01T00:00:00Z'));
    s.record(target(T2, 'Test site'), new Date('2026-12-02T00:00:00Z'));
    s.record(target(T1, 'Production (renamed)'), new Date('2026-12-03T00:00:00Z'));
    s.record(target(null, 'No id'));
    expect(s.list().map((t) => [t.id, t.name])).toEqual([
      [T1, 'Production (renamed)'],
      [T2, 'Test site'],
    ]);
  });

  it('is sealed when a policy key exists; a file changed outside the runner lists nothing', () => {
    const dir = tmp();
    ensurePolicyKey(dir);
    const s = new DeployTargetsSeen(dir);
    s.record(target(T1, 'Production'));
    const file = join(dir, DEPLOY_TARGETS_SEEN_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8')).integrity).toMatch(/^[0-9a-f]{64}$/);
    expect(s.list()).toHaveLength(1);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Production', 'Test site'));
    expect(s.list()).toEqual([]);
  });

  it('a missing or broken file lists nothing', () => {
    const dir = tmp();
    expect(new DeployTargetsSeen(dir).list()).toEqual([]);
    writeFileSync(join(dir, DEPLOY_TARGETS_SEEN_FILE), '{not json');
    expect(new DeployTargetsSeen(dir).list()).toEqual([]);
  });

  it('rows: every seen target with its setting, then each listed id not seen here (a stale one)', () => {
    const s = new DeployTargetsSeen(tmp());
    s.record(target(T1, 'Production'), new Date('2026-12-02T00:00:00Z'));
    s.record(target(T2, 'Test site'), new Date('2026-12-01T00:00:00Z'));
    const p = PolicySchema.parse({ deployPinCommitTargets: [T1, STALE] });
    expect(deployTargetRows(p, s.list()).map((r) => [r.id, r.pinCommit, r.seen])).toEqual([
      [T2, false, true],
      [T1, true, true],
      [STALE, true, false],
    ]);
    const all = PolicySchema.parse({ deployPinCommitTargets: ['*'] });
    expect(deployTargetRows(all, s.list()).every((r) => r.pinCommit)).toBe(true);
  });

  it('records and lists ids lowercase; rows match listed and seen ids in any case', () => {
    const s = new DeployTargetsSeen(tmp());
    s.record(target(T1.toUpperCase(), 'Production'), new Date('2026-12-01T00:00:00Z'));
    s.record(target(T1, 'Production (again)'), new Date('2026-12-02T00:00:00Z'));
    expect(s.list().map((t) => [t.id, t.name])).toEqual([[T1, 'Production (again)']]);
    const seenUpper = [{ ...(s.list()[0] as SeenTarget), id: T1.toUpperCase() }];
    // a target seen in uppercase shows as pinned when it is listed, in one row
    const p = PolicySchema.parse({ deployPinCommitTargets: [T1] });
    expect(deployTargetRows(p, seenUpper).map((r) => [r.id, r.pinCommit, r.seen])).toEqual([
      [T1, true, true],
    ]);
    // a listed uppercase entry matches the seen target (one row) and a stale uppercase entry shows lowercase
    const upper = PolicySchema.parse({ deployPinCommitTargets: [T1.toUpperCase(), STALE.toUpperCase()] });
    expect(deployTargetRows(upper, s.list()).map((r) => [r.id, r.pinCommit, r.seen])).toEqual([
      [T1, true, true],
      [STALE, true, false],
    ]);
    // unlisted, in any case
    expect(deployTargetRows(PolicySchema.parse({}), seenUpper).map((r) => r.pinCommit)).toEqual([false]);
  });

  it('an older file holding an uppercase id lists it lowercase', () => {
    const dir = tmp();
    const entry = {
      id: T2.toUpperCase(),
      name: 'Test site',
      kind: 'docker',
      env: 'test',
      projectKey: 'GWP',
      seenAt: '2026-12-01T00:00:00.000Z',
    };
    writeFileSync(join(dir, DEPLOY_TARGETS_SEEN_FILE), JSON.stringify({ targets: [entry] }));
    expect(new DeployTargetsSeen(dir).list().map((t) => t.id)).toEqual([T2]);
  });
});
