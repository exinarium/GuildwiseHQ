import { randomUUID } from 'node:crypto';
import {
  DEPLOY_COMMIT_PROBE_CAPABILITY,
  DeliverySetupSchema,
  localAdoptEnv,
  RECIPE_FILES_CAPABILITY,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepIntegrations } from '../src/commands/integrations.ts';
import { RECIPE_FILES_TTL_MS } from '../src/delivery/recipe-review.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok, until } from './helpers/world.ts';

// A recipe written by hand (no setup.json) on the Environments page: its files for review, its dry run bound to the version
// the Owner looked at, and its card state. Approval itself is the existing route (Owner, exact hash, no dry run required).

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let d: DeliveryWorld;
let r: FakeRunner;
// connectRunner advertises the commit probe for a deploying runner; withFilesCap must not strip it.
const CAPS = ['ceo:1', 'delivery:1', DEPLOY_COMMIT_PROBE_CAPABILITY, 'runs:1', 'runs:2'];

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({ capabilities: CAPS });
  await keepOnline(d.w);
});
afterAll(async () => {
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const withFilesCap = (on = true) =>
  q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    on ? [...CAPS, RECIPE_FILES_CAPABILITY] : CAPS,
  ]);

beforeEach(async () => {
  await q(`DELETE FROM delivery_recipes WHERE project_id=$1`, [d.w.projectId]);
  await q(`DELETE FROM delivery_setup_drafts WHERE project_id=$1`, [d.w.projectId]);
  await q(`DELETE FROM deploy_runs WHERE project_id=$1`, [d.w.projectId]);
  await q(`DELETE FROM runner_commands WHERE type IN ('recipe.files','deploy.exec')`);
  await withFilesCap();
});

const base = () => `/api/projects/${d.w.projectId}`;
const req = (method: string, url: string, body?: unknown, cookie = d.w.owner.cookie) =>
  d.w.t.req(method, url, {
    cookie,
    headers: { 'x-aom-org': d.orgId },
    ...(body === undefined ? {} : { body }),
  });
const call = (method: string, url: string, body?: unknown, status = 200, cookie = d.w.owner.cookie) =>
  ok<any>(req(method, url, body, cookie), status);

const commands = (type: string) => r.of('command').filter((c) => c.command === type);

async function projectMember(kind: 'admin' | 'member') {
  const s = kind === 'admin' ? await d.admin() : await d.member();
  await q(
    `INSERT INTO project_members (project_id, user_id, role, status, joined_at) VALUES ($1,$2,'manager','active',now())
     ON CONFLICT DO NOTHING`,
    [d.w.projectId, s.id],
  );
  return s;
}

async function dryRunRow(env: string, hash: string, status = 'succeeded', logTail = 'dry-run flag: 1') {
  await q(
    `INSERT INTO deploy_runs (id, org_id, project_id, recipe_id, env, target_name, hash, trigger, requested_by, status, trial, dry_run,
       released_by_policy, summary, log_tail, created_at, finished_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,'p5-local',$6,'request','{"kind":"owner","id":null}',$7,true,true,'owner','dry run ok',$8,now(),now(),now())`,
    [randomUUID(), d.orgId, d.w.projectId, randomUUID(), env, hash, status, logTail],
  );
}

const status = async (cookie = d.w.owner.cookie) =>
  (await call('GET', `${base()}/environments/status`, undefined, 200, cookie)).environments as any[];

describe('the status of a recipe written by hand', () => {
  it('one card per environment of the recipe, waiting for approval, a dry run optional', async () => {
    await d.observe();
    const envs = await status();
    expect(envs.map((e) => e.env)).toEqual(['local', 'production']);
    for (const e of envs) {
      expect(e).toMatchObject({
        handWritten: true,
        dryRunRequired: false,
        dryRuns: [],
        state: 'waiting_approval',
        triedState: 'needs_try',
        approvalState: 'unapproved',
      });
      expect(e.stateText).toContain('A dry run is optional');
    }
  });

  it('a recipe with one environment gives one card', async () => {
    const one = parseFixture();
    one.environments = one.environments.filter((e) => e.name === 'local');
    await d.observe(one);
    expect((await status()).map((e) => e.env)).toEqual(['local']);
  });

  it('a dry run of this version shows on the card; its log only for an Owner or Admin', async () => {
    const { hash } = await d.observe();
    await dryRunRow('local', hash);
    const owner = (await status()).find((e) => e.env === 'local');
    expect(owner.state).toBe('waiting_approval');
    expect(owner.triedState).toBe('tried');
    expect(owner.stateText).toContain('Dry run of this version succeeded');
    expect(owner.dryRuns).toHaveLength(1);
    expect(owner.dryRuns[0]).toMatchObject({
      current: true,
      status: 'succeeded',
      logTail: 'dry-run flag: 1',
    });
    const admin = await projectMember('admin');
    expect((await status(admin.cookie)).find((e) => e.env === 'local').dryRuns[0].logTail).toBe(
      'dry-run flag: 1',
    );
    const member = await projectMember('member');
    const seen = (await status(member.cookie)).find((e) => e.env === 'local');
    expect(seen.dryRuns[0].logTail).toBeNull();
    expect(seen.dryRuns[0].status).toBe('succeeded');
  });

  it('a dry run of an older version is not "current"; a succeeded dry run never counts as a release', async () => {
    const { hash } = await d.observe();
    await dryRunRow('local', hash);
    await d.observe(parseFixture(), { salt: '7' });
    const e = (await status()).find((x) => x.env === 'local');
    expect(e.dryRuns[0].current).toBe(false);
    expect(e.triedState).toBe('needs_try');
    expect(e.current).toBeNull();
    expect(e.lastRun).toBeNull();
  });

  it('approved: Owner with the exact hash and no dry run; the card then says approved', async () => {
    const { hash } = await d.observe();
    const member = await projectMember('member');
    expect((await d.approve(hash, member.cookie)).status).toBe(403);
    const wrong = await d.approve('c'.repeat(64));
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('recipe_changed');
    expect((await d.approve(hash)).status).toBe(200);
    const e = (await status()).find((x) => x.env === 'local');
    expect(e.approvalState).toBe('approved');
    expect(e.state).not.toBe('waiting_approval');
  });
});

describe('the files of the recipe', () => {
  it('any project member asks; the vault computer reads the observed commit; the answer is current', async () => {
    const { hash } = await d.observe(parseFixture(), { commit: 'abcdef1234567' });
    const member = await projectMember('member');
    const started = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202, member.cookie);
    expect(started.hash).toBe(hash);
    await until(
      async () => commands('recipe.files').some((c) => c.commandId === started.commandId),
      5000,
      'sent',
    );
    const cmd = commands('recipe.files').find((c) => c.commandId === started.commandId) as any;
    expect(cmd.payload).toMatchObject({
      projectId: d.w.projectId,
      expectHash: hash,
      vault: { folder: d.folder },
    });
    const pending = await call(
      'GET',
      `${base()}/delivery/recipe/files/${started.commandId}`,
      undefined,
      200,
      member.cookie,
    );
    expect(pending).toMatchObject({ status: 'pending', current: false, observedHash: hash });
    // a second ask while the first is on its way gets the same read
    const again = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    expect(again.commandId).toBe(started.commandId);
    const result = {
      ok: true,
      vaultCommit: null,
      hash,
      files: [
        { path: 'recipe.yaml', mode: '644', sha256: 'a'.repeat(64), size: 11, content: 'version: 1\n' },
      ],
    };
    r.send('command.result', { commandId: started.commandId, ok: true, result });
    await until(
      async () =>
        (await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`)).status === 'done',
      4000,
      'stored',
    );
    const done = await call(
      'GET',
      `${base()}/delivery/recipe/files/${started.commandId}`,
      undefined,
      200,
      member.cookie,
    );
    expect(done).toMatchObject({ status: 'done', current: true, result });
    // answered in the last five minutes: no new read
    expect((await call('POST', `${base()}/delivery/recipe/files`, undefined, 202)).commandId).toBe(
      started.commandId,
    );
  });

  it('files of another version are not current', async () => {
    const { hash } = await d.observe();
    const started = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    r.send('command.result', {
      commandId: started.commandId,
      ok: true,
      result: { ok: true, vaultCommit: null, hash: 'd'.repeat(64), files: [] },
    });
    await until(
      async () =>
        (await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`)).status === 'done',
      4000,
      'stored',
    );
    const done = await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`);
    expect(done.current).toBe(false);
    expect(done.observedHash).toBe(hash);
  });

  it('a read that expired before the vault computer took it is asked again', async () => {
    await d.observe();
    // the vault computer never answers: the read stays on its way until it expires
    const started = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    d.w.t.clock.advance(RECIPE_FILES_TTL_MS + 60_000);
    expect(['expired', 'failed']).toContain(
      (await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`)).status,
    );
    const again = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    expect(again.commandId).not.toBe(started.commandId);
  });

  it('the sweep empties old reads and fails reads that expired unread', async () => {
    const { hash } = await d.observe();
    const started = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    r.send('command.result', {
      commandId: started.commandId,
      ok: true,
      result: { ok: true, vaultCommit: null, hash, files: [] },
    });
    await until(
      async () =>
        (await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`)).status === 'done',
      4000,
      'stored',
    );
    d.w.t.clock.advance(61 * 60_000);
    await sweepIntegrations(d.w.t.app.ctx);
    const [row] = await q(`SELECT status, result FROM runner_commands WHERE id=$1`, [started.commandId]);
    expect(row).toMatchObject({ status: 'failed', result: null });
  });

  it('a failed read is not reused: Load again reads again', async () => {
    await d.observe();
    const started = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    r.send('command.result', {
      commandId: started.commandId,
      ok: true,
      result: { ok: false, error: 'could not pull the vault' },
    });
    await until(
      async () =>
        (await call('GET', `${base()}/delivery/recipe/files/${started.commandId}`)).status === 'done',
      4000,
      'stored',
    );
    const again = await call('POST', `${base()}/delivery/recipe/files`, undefined, 202);
    expect(again.commandId).not.toBe(started.commandId);
  });

  it('an older runner is refused with a clear reason; no recipe is 404', async () => {
    expect((await req('POST', `${base()}/delivery/recipe/files`)).status).toBe(404);
    await d.observe();
    await withFilesCap(false);
    const old = await req('POST', `${base()}/delivery/recipe/files`);
    expect(old.status).toBe(409);
    expect(old.body.error.code).toBe('runner_outdated');
  });
});

describe('the dry run of a recipe written by hand', () => {
  it('Owner only, bound to the hash; the run is a trial dry run', async () => {
    const { hash } = await d.observe();
    const admin = await projectMember('admin');
    expect(
      (await req('POST', `${base()}/delivery/recipe/dry-run`, { env: 'local', hash }, admin.cookie)).status,
    ).toBe(403);
    const member = await projectMember('member');
    expect(
      (await req('POST', `${base()}/delivery/recipe/dry-run`, { env: 'local', hash }, member.cookie)).status,
    ).toBeGreaterThanOrEqual(403);
    const wrong = await req('POST', `${base()}/delivery/recipe/dry-run`, {
      env: 'local',
      hash: 'e'.repeat(64),
    });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('recipe_changed');
    const res = await req('POST', `${base()}/delivery/recipe/dry-run`, { env: 'local', hash });
    expect(res.status).toBe(200);
    const runs = await q(
      `SELECT status, trial, dry_run, hash FROM deploy_runs WHERE project_id=$1 AND env='local'`,
      [d.w.projectId],
    );
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      expect(run).toMatchObject({ trial: true, dry_run: true, hash });
      expect(run.status).not.toBe('refused');
    }
    await until(async () => commands('deploy.exec').length > 0, 5000, 'the dry run reaches the runner');
    for (const cmd of commands('deploy.exec'))
      expect(cmd.payload).toMatchObject({ trial: true, dryRun: true, hash });
  });

  it('a Try the runner cannot take is still recorded as a dry run, and shows on the card', async () => {
    const { hash } = await d.observe();
    await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
      d.w.workstationId,
      [...CAPS, RECIPE_FILES_CAPABILITY].filter((c) => c !== 'deploy-commit-probe:1'),
    ]);
    const res = await req('POST', `${base()}/delivery/recipe/dry-run`, { env: 'local', hash });
    expect(res.status).toBe(200);
    const runs = await q(
      `SELECT status, refusal, trial, dry_run, hash FROM deploy_runs WHERE project_id=$1 AND env='local'`,
      [d.w.projectId],
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'refused',
      refusal: 'commit_unresolved',
      trial: true,
      dry_run: true,
      hash,
    });
    const card = (await status()).find((x) => x.env === 'local');
    expect(card.dryRuns?.[0]).toMatchObject({ status: 'refused' });
  });

  it('a project with a setup.json uses the setup screen dry run', async () => {
    const { hash } = await d.observe();
    const setup = DeliverySetupSchema.parse({
      environments: [
        localAdoptEnv({
          name: 'local',
          label: 'Test site',
          target: 'p5-local',
          composeFile: '~/uat/docker-compose.yml',
          composeProject: 'uat',
          service: 'app',
          imageName: 'uat-app',
          appUrl: 'http://localhost:5500',
        }),
      ],
    });
    await q(`UPDATE delivery_recipes SET setup=$2::jsonb WHERE project_id=$1`, [
      d.w.projectId,
      JSON.stringify(setup),
    ]);
    const res = await req('POST', `${base()}/delivery/recipe/dry-run`, { env: 'local', hash });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('use_setup_dry_run');
    // and the environment is a guided one again: no hand-written fields on its card
    const e = (await status()).find((x) => x.env === 'local');
    expect(e.handWritten).toBeUndefined();
  });
});
