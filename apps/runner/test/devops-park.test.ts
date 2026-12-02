import { DEVOPS_PARK_FEATURE, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { FileAuthority } from '../src/policy/authority.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

cleanupTmp();

/**
 * A20: a DevOps shift refused for a missing grant carries a structured cause and the fix command (reason `devops_blocked`
 * when the server parks, `internal` for an older server), and the runner pushes its grants so parked work resumes.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
function ungranted() {
  const dir = tmp('aom-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  return { dir, store, authority: new FileAuthority(store) };
}
function devopsStart(agentId: string) {
  const m = makeDevopsStart({ agentId, summary: 'install Node 22' }) as Record<string, any>;
  m.orgId = ORG;
  return m;
}

describe('a DevOps shift without the local grant', () => {
  for (const [name, features, reason] of [
    ['a server that parks gets devops_blocked', [DEVOPS_PARK_FEATURE], 'devops_blocked'],
    ['an older server keeps the internal reason, with the same field', undefined, 'internal'],
  ] as const) {
    it(`${name}`, async () => {
      const a = ungranted();
      const agentId = uuidv7();
      h = await startHarness(features ? { features: [...features] } : {}, {
        authority: a.authority,
        policyDir: a.dir,
        approvalsPollMs: 50,
      });
      const start = devopsStart(agentId);
      h.server.send('shift.start', start);
      const rej = await h.server.waitFor('shift.rejected', (m) => m.shiftId === start.shiftId);
      expect(rej.reason).toBe(reason);
      expect(rej.detail).toContain('DevOps is not granted to this agent on this workstation');
      expect(rej.devopsBlocked).toMatchObject({ cause: 'grant', orgId: ORG, agentId });
      expect(rej.devopsBlocked?.command).toContain(`devops grant ${ORG} --agent ${agentId}`);
    });
  }

  it('pushes its grants once on welcome and again when the grant appears, nothing in between', async () => {
    const a = ungranted();
    const agentId = uuidv7();
    h = await startHarness(
      { features: [DEVOPS_PARK_FEATURE] },
      { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 },
    );
    const start = devopsStart(agentId);
    h.server.send('shift.start', start);
    await h.server.waitFor('shift.rejected', (m) => m.shiftId === start.shiftId);
    await h.server.waitFor('devops.state', (m) => m.grants.length === 0);
    await new Promise((r) => setTimeout(r, 400));
    const before = h.server.of('devops.state').length;
    expect(before).toBeLessThanOrEqual(2);
    a.store.update((p) => ({ ...p, devops: { ...p.devops, agents: { [ORG]: agentId } } }));
    await h.server.waitFor('devops.state', (m) =>
      m.grants.some((g) => g.orgId === ORG && g.agentId === agentId),
    );
    await new Promise((r) => setTimeout(r, 400));
    expect(h.server.of('devops.state').length).toBe(before + 1);
  });
});
