import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPostAsPlan } from '../src/commands/post-as.ts';
import { closeAdminPool } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** "Sign off commits (DCO)": the project value, the per-repository override and the plan the runner reads. */

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const repoOf = async () =>
  (await ok<any>(owner('GET', `/api/projects/${w.projectId}`))).repos.find((x: any) => x.id === w.repoId);
const planSignOff = async () => (await loadPostAsPlan(w.t.app.ctx.pool, w.projectId, null))?.signOff ?? [];
const normalized = async () =>
  (await w.t.app.ctx.pool.query('SELECT remote_url_normalized FROM project_repos WHERE id=$1', [w.repoId]))
    .rows[0].remote_url_normalized as string;

describe('Sign off commits (DCO) setting', () => {
  it('is off for a new project and repository, and the plan stays null', async () => {
    const repo = await repoOf();
    expect(repo.signOff).toBeNull();
    expect(repo.signOffEffective).toBe(false);
    const res = await ok<any>(owner('GET', `/api/projects/${w.projectId}/commit-as`));
    expect(res.signOff).toBe(false);
    expect(res.signOffRepos).toEqual([
      expect.objectContaining({ repoId: w.repoId, override: null, effective: false, detected: null }),
    ]);
    expect(await loadPostAsPlan(w.t.app.ctx.pool, w.projectId, null)).toBeNull();
  });

  it('the owner turns the project value on; it persists, shows as effective and reaches the plan', async () => {
    const res = await ok<any>(owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: true }));
    expect(res.signOff).toBe(true);
    expect(res.signOffRepos[0]).toMatchObject({ override: null, effective: true });
    expect((await repoOf()).signOffEffective).toBe(true);
    expect(await planSignOff()).toEqual([await normalized()]);
  });

  it('project on + repository off: no sign-off for that repository (the override wins)', async () => {
    const res = await ok<any>(
      owner('PATCH', `/api/projects/${w.projectId}/repos/${w.repoId}`, { signOff: false }),
    );
    const repo = res.repos.find((x: any) => x.id === w.repoId);
    expect(repo).toMatchObject({ signOff: false, signOffEffective: false });
    expect(await planSignOff()).toEqual([]);
  });

  it('project off + repository on: the repository signs off', async () => {
    await ok(owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: false }));
    await ok(owner('PATCH', `/api/projects/${w.projectId}/repos/${w.repoId}`, { signOff: true }));
    expect((await repoOf()).signOffEffective).toBe(true);
    expect(await planSignOff()).toEqual([await normalized()]);
  });

  it('null inherits the project value again', async () => {
    await ok(owner('PATCH', `/api/projects/${w.projectId}/repos/${w.repoId}`, { signOff: null }));
    const repo = await repoOf();
    expect(repo.signOff).toBeNull();
    expect(repo.signOffEffective).toBe(false);
    expect(await planSignOff()).toEqual([]);
  });

  it('setting the same value again records nothing new', async () => {
    const count = async () =>
      Number(
        (await w.t.app.ctx.pool.query(`SELECT count(*)::int AS n FROM events WHERE type='ProjectSignOffSet'`))
          .rows[0].n,
      );
    await ok(owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: true }));
    const before = await count();
    await ok(owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: true }));
    expect(await count()).toBe(before);
    await ok(owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: false }));
  });

  it('a project member who is not the owner is refused and nothing changes', async () => {
    const m = await addMember(w, 'signoffmember');
    const put = await w.t.req('PUT', `/api/projects/${w.projectId}/sign-off`, {
      cookie: m.cookie,
      body: { signOff: true },
    });
    expect(put.status).toBe(403);
    const patch = await w.t.req('PATCH', `/api/projects/${w.projectId}/repos/${w.repoId}`, {
      cookie: m.cookie,
      body: { signOff: true },
    });
    expect(patch.status).toBe(403);
    expect((await repoOf()).signOffEffective).toBe(false);
  });

  it('refuses a body that is not a boolean, and an unknown repository', async () => {
    expect((await owner('PUT', `/api/projects/${w.projectId}/sign-off`, { signOff: 'yes' })).status).toBe(
      400,
    );
    expect(
      (
        await owner('PATCH', `/api/projects/${w.projectId}/repos/00000000-0000-4000-8000-000000000000`, {
          signOff: true,
        })
      ).status,
    ).toBe(404);
  });

  it('the migration default is off: a column default of false and NULL (inherit) on repositories', async () => {
    const p = await w.t.app.ctx.pool.query(
      `SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name='projects' AND column_name='sign_off'`,
    );
    expect(p.rows[0]).toMatchObject({ column_default: 'false', is_nullable: 'NO' });
    const r = await w.t.app.ctx.pool.query(
      `SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name='project_repos' AND column_name='sign_off'`,
    );
    expect(r.rows[0]).toMatchObject({ column_default: null, is_nullable: 'YES' });
  });
});
