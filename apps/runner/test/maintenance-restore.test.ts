import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESTORE_POINTS_FILE, RestorePoints } from '../src/box/restore-points.ts';
import { DigestCache, rootTreeHash } from '../src/box/tree-hash.ts';
import { MaintenanceService } from '../src/maintenance/handler.ts';
import type { MaintenanceLogEvent } from '../src/maintenance/log.ts';
import { MAINTENANCE_DEVOPS_WORDS } from '../src/maintenance/words.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { tmp } from './helpers.ts';

/** Tool-folder restore under the maintenance permission: record, change, restore, hash matches; refusals; the log. */

const ORG = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const OTHER = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';

const hashOf = (dir: string, exclude: string[] = []) => {
  const h = rootTreeHash(dir, {
    cache: new DigestCache(),
    budgetBytes: Number.POSITIVE_INFINITY,
    exclude,
    racyMs: 0,
  });
  return h.kind === 'ok' ? h.hash : h.kind;
};

function setup(o: { on?: boolean; maxBytes?: number } = {}) {
  const root = tmp();
  const policyDir = join(root, 'policy');
  const dataDir = join(root, 'data');
  mkdirSync(policyDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  ensurePolicyKey(policyDir);
  const tool = join(root, 'tools', 'dotnet');
  mkdirSync(join(tool, 'bin'), { recursive: true });
  writeFileSync(join(tool, 'bin', 'run'), '#!/bin/sh\necho 1\n');
  chmodSync(join(tool, 'bin', 'run'), 0o755);
  writeFileSync(join(tool, 'readme'), 'v1');
  symlinkSync('bin/run', join(tool, 'link'));
  const state = { on: o.on ?? true, busy: null as string | null };
  const logs: MaintenanceLogEvent[] = [];
  const points = new RestorePoints({ policyDir, dataDir, ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}) });
  const excludes: Record<string, string[]> = {};
  const svc = new MaintenanceService({
    allowed: (org) => state.on && org === ORG,
    log: (e) => logs.push(e),
    benchmark: { enforceGrant: () => {}, markStale: () => {} } as never,
    points,
    busy: () => state.busy,
    withNoWriter: (fn) => fn(),
    excludeOf: (f) => excludes[f] ?? [],
    afterRestore: () => {},
  });
  const shift = { shiftId: SHIFT, orgId: ORG, requestId: 'r1', remoteNormalized: '' };
  return { root, policyDir, dataDir, tool, state, logs, points, svc, shift, excludes };
}

function change(tool: string) {
  writeFileSync(join(tool, 'readme'), 'v2 changed');
  writeFileSync(join(tool, 'new-file'), 'added');
  rmSync(join(tool, 'link'));
  symlinkSync('readme', join(tool, 'link'));
  chmodSync(join(tool, 'bin', 'run'), 0o700);
}

describe('tool-folder restore under the maintenance permission', () => {
  it('records before the run, keeps the point when the folder changed, and puts it back to the recorded hash', async () => {
    const t = setup();
    const before = hashOf(t.tool);
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    expect(t.logs.at(-1)?.text).toContain('Tool folder state recorded under the maintenance permission');
    change(t.tool);
    const changed = hashOf(t.tool);
    expect(changed).not.toBe(before);
    await t.svc.endOutsideRun(SHIFT);
    const list = await t.svc.handle(t.shift, 'maintenance.restore.list', {});
    expect(list).toMatchObject({ ok: true });
    expect((list as { result: { points: unknown[] } }).result.points).toHaveLength(1);
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r.ok).toBe(true);
    expect(hashOf(t.tool)).toBe(before);
    const replaced = (r as { result: { replaced: string } }).result.replaced;
    expect(readFileSync(join(replaced, 'readme'), 'utf8')).toBe('v2 changed');
    const last = t.logs.at(-1);
    expect(last).toMatchObject({ orgId: ORG, kind: 'tool.folder.restore', decision: 'allowed' });
    expect(last?.text).toContain('Tool folder put back under the maintenance permission');
    expect(last?.text).toContain('result done');
    expect(last?.text).toContain(replaced);
    // the log names the changed folder's hash before the restore and an after hash equal to the recorded one
    expect(last?.text).toContain(
      `tree hash before ${changed.slice(0, 12)}, after ${before.slice(0, 12)}, recorded ${before.slice(0, 12)}`,
    );
    expect((r as { result: { before: string; after: string; hash: string } }).result).toMatchObject({
      before: changed,
      after: before,
      hash: before,
    });
  });

  it('keeps an excluded folder (the live devops/ of the tool folder) as it is', async () => {
    const t = setup();
    const devops = join(t.tool, 'devops');
    mkdirSync(join(devops, 'x', '1'), { recursive: true });
    writeFileSync(join(devops, 'x', '1', 'tool'), 'live');
    t.excludes[t.tool] = [devops];
    const before = hashOf(t.tool, [devops]);
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    writeFileSync(join(devops, 'x', '1', 'tool'), 'live, newer');
    const changed = hashOf(t.tool, [devops]);
    await t.svc.endOutsideRun(SHIFT);
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r.ok).toBe(true);
    expect(hashOf(t.tool, [devops])).toBe(before);
    expect(t.logs.at(-1)?.text).toContain(
      `tree hash before ${changed.slice(0, 12)}, after ${before.slice(0, 12)}, recorded ${before.slice(0, 12)}`,
    );
    expect(readFileSync(join(devops, 'x', '1', 'tool'), 'utf8')).toBe('live, newer');
  });

  it('drops a point whose folder did not change, so a restore is refused', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    await t.svc.endOutsideRun(SHIFT);
    expect(t.points.all()).toEqual([]);
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r).toEqual({ ok: false, error: MAINTENANCE_DEVOPS_WORDS.noPoint });
    expect(t.logs.at(-1)).toMatchObject({ decision: 'refused', kind: 'tool.folder.restore' });
  });

  it('refuses a folder with no recorded state, and a point of another organization', async () => {
    const t = setup();
    const other = join(t.root, 'other');
    mkdirSync(other);
    expect(await t.svc.handle(t.shift, 'maintenance.restore', { folder: other })).toEqual({
      ok: false,
      error: MAINTENANCE_DEVOPS_WORDS.noPoint,
    });
    t.state.on = true;
    await t.points.record(t.tool, { orgId: OTHER, shiftId: 'x', requestId: 'r' });
    change(t.tool);
    await t.points.markEnd('x');
    expect(await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool })).toEqual({
      ok: false,
      error: MAINTENANCE_DEVOPS_WORDS.noPoint,
    });
  });

  it('records nothing over the size limit and refuses with the plain limit text', async () => {
    const t = setup({ maxBytes: 4 });
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    expect(t.logs.at(-1)?.text).toContain('not recorded');
    expect(existsSync(join(t.dataDir, 'maintenance', 'restore', 'objects'))).toBe(false);
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r).toEqual({ ok: false, error: MAINTENANCE_DEVOPS_WORDS.overCap('4 bytes') });
    expect(MAINTENANCE_DEVOPS_WORDS.overCap('2 GiB')).toBe(
      'This folder was larger than the 2 GiB the runner copies before a DevOps change, so no copy was kept and it cannot be put back.',
    );
  });

  it('a tampered index means no points', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    await t.svc.endOutsideRun(SHIFT);
    const file = join(t.policyDir, RESTORE_POINTS_FILE);
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.points[0].orgId = OTHER;
    writeFileSync(file, JSON.stringify(j));
    expect(t.points.all()).toEqual([]);
  });

  it('a corrupted stored copy fails the restore and leaves the folder as it was', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    await t.svc.endOutsideRun(SHIFT);
    const changed = hashOf(t.tool);
    const objects = join(t.dataDir, 'maintenance', 'restore', 'objects');
    for (const f of readdirSync(objects)) {
      chmodSync(join(objects, f), 0o600);
      writeFileSync(join(objects, f), 'tampered');
    }
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r.ok).toBe(false);
    expect(hashOf(t.tool)).toBe(changed);
    expect(t.logs.at(-1)?.text).toContain('result failed');
    expect(t.logs.at(-1)?.text).toContain(`tree hash before ${changed.slice(0, 12)}`);
  });

  it('refuses while a DevOps run or a tool install is writing', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    await t.svc.endOutsideRun(SHIFT);
    t.state.busy = 'a DevOps run outside the box is active now; try again when it ends';
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r).toEqual({ ok: false, error: t.state.busy });
  });

  it('a DevOps run that starts while the recorded tree is built is seen at the swap: refused, the folder stays', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    await t.svc.endOutsideRun(SHIFT);
    const changed = hashOf(t.tool);
    // free at the first look, busy at the swap
    const busy = 'a DevOps run outside the box is active now; try again when it ends';
    let looks = 0;
    Object.defineProperty(t.state, 'busy', { get: () => (looks++ === 0 ? null : busy) });
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r).toEqual({ ok: false, error: busy });
    expect(looks).toBe(2);
    expect(hashOf(t.tool)).toBe(changed);
    expect(readdirSync(join(t.root, 'tools')).sort()).toEqual(['dotnet']);
  });

  it('with the permission off: no restore point, no copy, no log line', async () => {
    const t = setup({ on: false });
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    expect(t.logs).toEqual([]);
    expect(t.points.all()).toEqual([]);
    expect(existsSync(join(t.dataDir, 'maintenance'))).toBe(false);
  });

  it('switching off between two calls refuses the second', async () => {
    const t = setup();
    await t.svc.recordOutsideRun({ shiftId: SHIFT, orgId: ORG, requestId: 'r1', folders: [t.tool] });
    change(t.tool);
    await t.svc.endOutsideRun(SHIFT);
    expect((await t.svc.handle(t.shift, 'maintenance.restore.list', {})).ok).toBe(true);
    t.state.on = false;
    const r = await t.svc.handle(t.shift, 'maintenance.restore', { folder: t.tool });
    expect(r.ok).toBe(false);
  });
});
