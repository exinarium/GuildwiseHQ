import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vaultForProject } from '../src/commands/vaults.ts';
import { appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * A CEO shift with a project reads the same vaults as a question shift of that project: the organization vault and the
 * project's own vault (git or local). `vault` stays the one vault writes go to, so an older runner sees no change.
 */
let w: World;
let r: FakeRunner;
let current: string | null = null;
beforeAll(async () => {
  // no automatic local project vault: each test decides which vaults exist
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_PROJECT_GRAPHS: 'false' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const db = () => w.t.app.ctx.pool;
const ids = (vs: Array<{ vaultId: string }> | undefined) => vs?.map((v) => v.vaultId);
const addVault = async (body: Record<string, unknown>) =>
  (
    await ok<any>(
      w.t.req('POST', '/api/vaults', {
        cookie: w.owner.cookie,
        body: { remoteUrl: `git@example.test:srv/${randomUUID().slice(0, 8)}.git`, ...body },
      }),
      201,
    )
  ).id as string;
/** A project vault kept on one workstation, with no remote (the automatic local vault). */
const addLocalProjectVault = async () => {
  const id = await addVault({ kind: 'project', projectId: w.projectId });
  await q(`UPDATE vaults SET storage='local', remote_url='', local_workstation_id=$2 WHERE id=$1`, [
    id,
    w.workstationId,
  ]);
  return id;
};

/** Ends the running CEO shift (if any), wakes the CEO and returns the next CEO `shift.start`. */
async function nextCeoStart(): Promise<any> {
  if (current) {
    r.ended(current, 'reported');
    await r.barrier();
    w.t.clock.advance(6 * 60_000);
  }
  await wakeNow(w);
  const start = await startCeoShift(w, r, r.received.length);
  current = start.shiftId;
  return start;
}

describe('the vaults a CEO shift reads', () => {
  it('a project with its own local vault, on an Owner workstation with the organization vault: both', async () => {
    await q('DELETE FROM vaults');
    const orgVault = await addVault({ kind: 'org' });
    const localVault = await addLocalProjectVault();
    const start = await nextCeoStart();
    const write = await vaultForProject(db(), w.projectId, w.owner.id);
    // the write target is unchanged: the single vault the shift got before
    expect(write?.id).toBe(orgVault);
    expect(start.vault).toEqual({ vaultId: orgVault, kind: 'org', folder: write?.folder });
    expect(ids(start.vaults)).toEqual([orgVault, localVault]);
    expect(start.vaults.find((v: any) => v.vaultId === localVault).kind).toBe('project');
  });

  it('a project with no vault of its own: the organization vault only, as before', async () => {
    await q('DELETE FROM vaults');
    const orgVault = await addVault({ kind: 'org' });
    const start = await nextCeoStart();
    expect(start.vault).toMatchObject({ vaultId: orgVault, kind: 'org' });
    expect(ids(start.vaults) ?? [orgVault]).toEqual([orgVault]);
  });

  it('no project: no vault and no list', async () => {
    await q('DELETE FROM vaults');
    await addVault({ kind: 'org' });
    await q(`UPDATE projects SET status='archived' WHERE id=$1`, [w.projectId]);
    try {
      const start = await nextCeoStart();
      expect(start.vault ?? null).toBeNull();
      expect(start.vaults).toBeUndefined();
    } finally {
      await q(`UPDATE projects SET status='active' WHERE id=$1`, [w.projectId]);
    }
  });
});
