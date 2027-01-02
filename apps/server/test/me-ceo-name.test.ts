import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ceoNameOnMe = (cookie: string) =>
  ok<any>(w.t.req('GET', '/api/auth/me', { cookie, headers: { 'x-aom-org': orgId } })).then(
    (r) => r.activeOrg.ceoName as string | null,
  );

describe("the active organization carries the CEO's name for texts", () => {
  it('is null while the organization has no CEO', async () => {
    await q('DELETE FROM ceo_settings WHERE org_id=$1', [orgId]);
    expect(await ceoNameOnMe(w.owner.cookie)).toBeNull();
  });

  it("gives the CEO's chosen name to the owner and to a member", async () => {
    await appoint(w, 'Max');
    expect(await ceoNameOnMe(w.owner.cookie)).toBe('Max');
    const member = await w.t.userSession(uniqueEmail('ceo-name-member'));
    await w.t.addOrgMember(orgId, member.id, 'member');
    expect(await ceoNameOnMe(member.cookie)).toBe('Max');
  });
});
