import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok, pairWorkstation, worksFor } from './helpers/world.ts';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

interface Person {
  id: string;
  email: string;
  cookie: string;
  workstationId: string;
}

/** An organization with an Owner, an Admin and a Member whose own workstation the DevOps work happens on. */
async function acme() {
  const mk = async (label: string): Promise<Person> => {
    const s = await t.userSession(uniqueEmail(label));
    const ws = await pairWorkstation(t, s, `${label}-box`);
    return { ...s, workstationId: ws.workstationId };
  };
  const owner = await mk('owner');
  const admin = await mk('admin');
  const member = await mk('member');
  const org = await t.createOrg(owner.id, 'Acme');
  await t.addOrgMember(org, admin.id, 'admin');
  await t.addOrgMember(org, member.id, 'member');
  await worksFor(t, member, member.workstationId, org); // R9: DevOps work happens there with the member's consent
  const as = (who: Person, method: string, url: string, body?: unknown) =>
    t.req(method, url, { cookie: who.cookie, headers: { 'x-aom-org': org }, body });
  return { owner, admin, member, org, as };
}

/** A request on the member's workstation that waits for approval (the shift report path is covered elsewhere). */
async function waitingRequest(a: Awaited<ReturnType<typeof acme>>) {
  const created = await ok<any>(
    a.as(a.member, 'POST', '/api/devops/requests', {
      workstationId: a.member.workstationId,
      summary: 'install docker',
      origin: 'app',
      context: { route: '/projects' },
    }),
    201,
  );
  const id = created.request.id as string;
  await q(
    `UPDATE devops_requests SET status='needs_approval',
       approval = jsonb_build_object('deskItemId', gen_random_uuid()::text, 'action', 'install docker', 'reason', 'tests', 'commands', '[]'::jsonb, 'resolution', null)
     WHERE id=$1`,
    [id],
  );
  return id;
}
const statusOf = async (id: string) =>
  (await q('SELECT status FROM devops_requests WHERE id=$1', [id]))[0]?.status as string;

describe('DevOps approvals on a member workstation (G-Q8)', () => {
  it('stores the origin and context of an "Ask DevOps" request', async () => {
    const a = await acme();
    const id = await waitingRequest(a);
    const row = (await q('SELECT origin, context FROM devops_requests WHERE id=$1', [id]))[0];
    expect(row).toMatchObject({ origin: 'app', context: { route: '/projects' } });
  });

  it('an Admin approving is not enough: the workstation user must agree too', async () => {
    const a = await acme();
    const id = await waitingRequest(a);
    const first = await ok<any>(
      a.as(a.admin, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' }),
    );
    expect(first.request.status).toBe('needs_approval');
    expect(first.request.approval).toMatchObject({ resolution: null, managerApproved: true });
    expect(first.messages.at(-1).body).toContain('the person whose computer it is');
    // the same person cannot approve twice
    expect(
      (await a.as(a.admin, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' })).status,
    ).toBe(409);
    // the workstation's user agrees: now it runs
    const second = await ok<any>(
      a.as(a.member, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' }),
    );
    expect(second.request.approval.resolution).toBe('approved');
    expect(await statusOf(id)).toBe('queued');
  });

  it('the workstation user alone cannot approve; an Owner/Admin must as well', async () => {
    const a = await acme();
    const id = await waitingRequest(a);
    const first = await ok<any>(
      a.as(a.member, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' }),
    );
    expect(first.request.status).toBe('needs_approval');
    expect(first.request.approval).toMatchObject({ workstationUserAgreed: true, resolution: null });
    await ok(a.as(a.owner, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' }));
    expect(await statusOf(id)).toBe('queued');
  });

  it('either party can reject, and a plain member of another workstation sees nothing', async () => {
    const a = await acme();
    const id = await waitingRequest(a);
    const stranger = await t.userSession(uniqueEmail('stranger'));
    await t.addOrgMember(a.org, stranger.id, 'member');
    expect(
      (
        await a.as(stranger as Person, 'POST', `/api/devops/requests/${id}/resolve`, {
          resolution: 'approved',
        })
      ).status,
    ).toBe(404);
    expect((await a.as(stranger as Person, 'GET', `/api/devops/requests/${id}`)).status).toBe(404);
    // an Admin can see the member's request
    expect((await a.as(a.admin, 'GET', `/api/devops/requests/${id}`)).status).toBe(200);
    await ok(
      a.as(a.member, 'POST', `/api/devops/requests/${id}/resolve`, {
        resolution: 'rejected',
        note: 'not now',
      }),
    );
    expect(await statusOf(id)).toBe('failed');
  });

  it('an Owner on their own workstation is both parties: one answer is enough', async () => {
    const a = await acme();
    const created = await ok<any>(
      a.as(a.owner, 'POST', '/api/devops/requests', { workstationId: a.owner.workstationId, summary: 'x' }),
      201,
    );
    const id = created.request.id as string;
    await q(
      `UPDATE devops_requests SET status='needs_approval',
         approval = jsonb_build_object('deskItemId', gen_random_uuid()::text, 'action', 'a', 'reason', 'r', 'commands', '[]'::jsonb, 'resolution', null)
       WHERE id=$1`,
      [id],
    );
    await ok(a.as(a.owner, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved' }));
    expect(await statusOf(id)).toBe('queued');
  });
});

describe('runner-authority-fixes T10: "Always allow" under G-Q8 needs every required approver', () => {
  /** A request blocked by Install off (the runner checked the switch), waiting on the member's workstation. */
  async function blocked(a: Awaited<ReturnType<typeof acme>>) {
    const id = await waitingRequest(a);
    await q(
      `UPDATE devops_requests SET approval = approval || '{"blockedBy":"allowInstall","commands":["pipx install yt-dlp"]}'::jsonb WHERE id=$1`,
      [id],
    );
    return id;
  }
  const installOn = async (ws: string) =>
    (await q('SELECT devops_access FROM workstations WHERE id=$1', [ws]))[0]?.devops_access?.allowInstall ===
    true;
  const resolve = (a: Awaited<ReturnType<typeof acme>>, who: Person, id: string, scope: 'once' | 'always') =>
    ok<any>(a.as(who, 'POST', `/api/devops/requests/${id}/resolve`, { resolution: 'approved', scope }));

  it('Admin "always" then workstation user "once": Allow once (the switch stays off)', async () => {
    const a = await acme();
    const id = await blocked(a);
    await resolve(a, a.admin, id, 'always');
    await resolve(a, a.member, id, 'once');
    expect(await statusOf(id)).toBe('queued');
    expect(await installOn(a.member.workstationId)).toBe(false);
  });

  it('workstation user "once" then Admin "always": Allow once', async () => {
    const a = await acme();
    const id = await blocked(a);
    await resolve(a, a.member, id, 'once');
    await resolve(a, a.admin, id, 'always');
    expect(await statusOf(id)).toBe('queued');
    expect(await installOn(a.member.workstationId)).toBe(false);
  });

  it('both choose "always": the switch goes on', async () => {
    const a = await acme();
    const id = await blocked(a);
    await resolve(a, a.member, id, 'always');
    await resolve(a, a.admin, id, 'always');
    expect(await statusOf(id)).toBe('queued');
    expect(await installOn(a.member.workstationId)).toBe(true);
  });
});
