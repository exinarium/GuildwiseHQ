import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
  // An organization with no project yet: the setup is still open.
  await q(`UPDATE projects SET status='archived' WHERE id=$1`, [w.projectId]);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const headers = () => ({ 'x-aom-org': orgId });
const hub = (cookie: string) =>
  ok<any>(w.t.req('GET', '/api/setup-checklist', { cookie, headers: headers() })).then((c) => c.hub);
const seenOnMe = (cookie: string) =>
  ok<any>(w.t.req('GET', '/api/auth/me', { cookie })).then((r) => r.user.setupStartSeen);
const markSeen = (cookie: string) =>
  w.t.req('PUT', '/api/setup-checklist/start-seen', { cookie, headers: headers() });
const seenEvents = async (userId: string) =>
  (
    await q(
      `SELECT count(*)::int AS n FROM events WHERE type='UserSetupStartSeen' AND payload->>'userId' = $1`,
      [userId],
    )
  )[0]?.n as number;
const newMember = async (name: string) => {
  const u = await w.t.userSession(uniqueEmail(name));
  await w.t.addOrgMember(orgId, u.id, 'member');
  return u;
};

describe('the setup hub opens by itself once per person', () => {
  it('a new person is sent to /start once; after the mark the flag holds on the server, also in another session', async () => {
    const u = await newMember('start-new');
    expect((await hub(u.cookie)).landOnStart).toBe(true);
    expect(await seenOnMe(u.cookie)).toBe(false);

    const res = await ok<any>(markSeen(u.cookie));
    expect(res.hub.landOnStart).toBe(false);
    expect((await hub(u.cookie)).landOnStart).toBe(false);
    expect(await seenOnMe(u.cookie)).toBe(true);

    // signing in again (another browser) gives the same answer
    const again = await w.t.login(u.email);
    expect((await hub(again)).landOnStart).toBe(false);
    expect(await seenOnMe(again)).toBe(true);
  });

  it('marking twice appends one event only', async () => {
    const u = await newMember('start-twice');
    await ok(markSeen(u.cookie));
    await ok(markSeen(u.cookie));
    expect(await seenEvents(u.id)).toBe(1);
  });

  it("one person's flag does not touch another member of the same organization", async () => {
    const a = await newMember('start-a');
    const b = await newMember('start-b');
    await ok(markSeen(a.cookie));
    expect((await hub(b.cookie)).landOnStart).toBe(true);
    expect(await seenOnMe(b.cookie)).toBe(false);
  });

  it('needs a signed-in organization member', async () => {
    expect((await w.t.req('PUT', '/api/setup-checklist/start-seen', { headers: headers() })).status).toBe(
      401,
    );
    const outsider = await w.t.userSession(uniqueEmail('start-outsider'));
    expect((await markSeen(outsider.cookie)).status).not.toBe(200);
    expect(await seenEvents(outsider.id)).toBe(0);
  });

  it('survives a rebuild of the projections, also for a user marked seen by the migration', async () => {
    const u = await newMember('start-rebuild');
    await ok(markSeen(u.cookie));
    const old = await newMember('start-old');
    // what migration 3080 did to a user who existed before the flag (no event)
    await q('UPDATE users SET setup_start_seen_at = now() WHERE id=$1', [old.id]);
    const fresh = await newMember('start-fresh');
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);
    expect(await seenOnMe(u.cookie)).toBe(true);
    expect(await seenOnMe(old.cookie)).toBe(true);
    expect(await seenOnMe(fresh.cookie)).toBe(false);
  });
});
