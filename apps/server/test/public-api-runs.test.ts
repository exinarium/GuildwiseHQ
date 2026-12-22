import { randomUUID } from 'node:crypto';
import { API_SCOPES, deployOutcomeError, PUBLIC_API_OPERATIONS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { releaseDecision, requestDeployRun } from '../src/delivery/runs.ts';
import { assertWriteOperation } from '../src/routes/public-api-write.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import {
  type DeliveryWorld,
  deliveryWorld,
  mergeLanded,
  P5_RECIPE_YAML,
  parseFixture,
  setWeekday,
} from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { ok, until } from './helpers/world.ts';

/**
 * Regression runs and test deploys started by an organization API key: the same server commands as the web app, one start
 * per idempotency key, scoped to the key's projects, and never a production deploy.
 */
const COMMIT = 'abc1234def5678abc1234def5678abc1234def56';
let d: DeliveryWorld;
let r: FakeRunner;
let approvedHash: string;
let otherProject: string;

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({ capabilities: ['ceo:1', 'delivery:1'] });
  await keepOnline(d.w);
  otherProject = (
    await ok<any>(
      d.w.t.req('POST', '/api/projects', {
        cookie: d.w.owner.cookie,
        body: {
          key: 'TWO',
          name: 'Two',
          workflowKey: (
            await q(`SELECT workflow_key FROM projects WHERE id=$1`, [d.w.projectId])
          )[0]!.workflow_key,
        },
      }),
      201,
    )
  ).project.id;
  // Minting needs a fresh sign-in, so the keys are made before the clock moves.
  for (let i = 0; i < 20; i++) pool.push(await mint(RUN_SCOPES));
  readKey = await mint(['board:read']);
  allKey = await mint([...API_SCOPES]);
  otherKey = await mint(RUN_SCOPES, [otherProject]);
  bothKey = await mint(RUN_SCOPES, [d.w.projectId, otherProject]);
  await setWeekday(d);
  await mergeLanded(d, COMMIT);
  const o = await d.observe(parseFixture(), { commit: '9999999aaaaaaa' });
  approvedHash = o.hash;
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
});
afterAll(async () => {
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

/** Every open run is finished, so the next request is not refused as `run_in_progress`. */
beforeEach(async () => {
  await q(
    `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE status IN ('requested','waiting_release','waiting_ci','queued','running')`,
  );
  await keepOnline(d.w);
});

const ctx = () => d.w.t.app.ctx;
const RUN_SCOPES = ['regression:run', 'deploy:test'];
const keyIds = new Map<string, string>();
const pool: string[] = [];
let readKey: string;
let allKey: string;
let otherKey: string;
let bothKey: string;
async function mint(scopes: string[], projectIds?: string[]): Promise<string> {
  const m = await mintOrgKey(d.w, scopes, projectIds ? { projectIds } : {});
  keyIds.set(m.secret, m.key.id);
  return m.secret;
}
/** A fresh key with the run scopes (each has its own run-start limit). */
const key = async (): Promise<string> => {
  const k = pool.shift();
  if (!k) throw new Error('out of pre-minted keys');
  return k;
};

const post = (secret: string, path: string, body: unknown, idem: string | null = randomUUID()) =>
  d.w.t.app.inject({
    method: 'POST',
    url: path,
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
    payload: JSON.stringify(body),
  });
const regression = (secret: string, body: unknown, idem?: string | null, projectId = d.w.projectId) =>
  post(secret, `/api/v1/projects/${projectId}/regression-runs`, body, idem);
const deploy = (secret: string, body: unknown, idem?: string | null, projectId = d.w.projectId) =>
  post(secret, `/api/v1/projects/${projectId}/test-deploys`, body, idem);

const count = async (sql: string, params: unknown[] = []) =>
  Number((await q(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]?.n);
const regressionCards = () => count(`cards WHERE card_type='regression'`);
const execs = () => r.of('command').filter((c) => c.command === 'deploy.exec').length;
const snapshot = async () => ({
  cards: await regressionCards(),
  runs: await count('deploy_runs'),
  deployEvents: await count(`events WHERE type LIKE 'DeployRun%'`),
  execs: execs(),
});
const operatorOfKey = async (secret: string) =>
  (await q(`SELECT operator_user_id FROM org_api_keys WHERE id = $1`, [keyIds.get(secret)]))[0]
    ?.operator_user_id as string | undefined;

describe('POST /api/v1/projects/{projectId}/regression-runs', () => {
  it('starts the same regression run as the web app, as the operator, and returns the cards', async () => {
    const secret = await key();
    const trigger = vi.spyOn(ctx().services.dispatcher, 'trigger');
    const res = await regression(secret, { platform: 'web' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.cards).toHaveLength(1);
    expect(body.cards[0]).toMatchObject({ platform: 'web', stage: expect.any(String), status: 'queued' });
    expect(trigger).toHaveBeenCalled();
    trigger.mockRestore();
    const api = (await q(`SELECT * FROM cards WHERE id=$1`, [body.cards[0].id]))[0]!;
    const op = await operatorOfKey(secret);
    const requested = (
      await q(
        `SELECT actor_kind, actor_id, payload FROM events WHERE type='RegressionRequested' ORDER BY seq DESC LIMIT 1`,
      )
    )[0]!;
    expect(requested.actor_id).toBe(op);
    expect(requested.payload.requestedBy).toBe(op);

    const web = await ok<any>(
      d.w.t.req('POST', `/api/projects/${d.w.projectId}/regression`, {
        cookie: d.w.owner.cookie,
        body: { platform: 'web' },
      }),
      201,
    );
    const webCard = (await q(`SELECT * FROM cards WHERE id=$1`, [web.cards[0].id]))[0]!;
    for (const f of ['card_type', 'stage', 'status', 'project_id', 'origin'] as const)
      if (f in webCard) expect(api[f]).toEqual(webCard[f]);
    expect(api.fields?.platform).toBe('web');
    expect(api.fields?.platform).toBe(webCard.fields?.platform);
  });

  it('platform both makes a web and a mobile card', async () => {
    const res = await regression(await key(), { platform: 'both' });
    expect(res.statusCode).toBe(201);
    expect(
      res
        .json()
        .cards.map((c: { platform: string }) => c.platform)
        .sort(),
    ).toEqual(['mobile', 'web']);
  });

  it('one idempotency key starts exactly one run; another body with it is refused', async () => {
    const secret = await key();
    const idem = randomUUID();
    const before = await regressionCards();
    const a = await regression(secret, { platform: 'web' }, idem);
    const b = await regression(secret, { platform: 'web' }, idem);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toBe(a.body);
    expect(await regressionCards()).toBe(before + 1);
    const c = await regression(secret, { platform: 'mobile' }, idem);
    expect(c.statusCode).toBe(422);
    expect(c.json().error.code).toBe('idempotency_key_reused');
    const none = await regression(secret, { platform: 'web' }, null);
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('idempotency_key_required');
    expect(await regressionCards()).toBe(before + 1);
  });

  it('a project that is not active is refused', async () => {
    const secret = await key();
    await q(`UPDATE projects SET status='archived' WHERE id=$1`, [d.w.projectId]);
    try {
      const before = await regressionCards();
      const res = await regression(secret, { platform: 'web' });
      expect([404, 409]).toContain(res.statusCode);
      expect(await regressionCards()).toBe(before);
    } finally {
      await q(`UPDATE projects SET status='active' WHERE id=$1`, [d.w.projectId]);
    }
  });
});

describe('access', () => {
  it('a key without the scope is refused on both, and nothing starts', async () => {
    const secret = readKey;
    const before = await snapshot();
    const a = await regression(secret, { platform: 'web' });
    const b = await deploy(secret, { env: 'local', commit: COMMIT });
    expect(a.statusCode).toBe(403);
    expect(a.json().error.code).toBe('insufficient_scope');
    expect(b.statusCode).toBe(403);
    expect(b.json().error.code).toBe('insufficient_scope');
    expect(await snapshot()).toEqual(before);
  });

  it('a project outside the key is 404 on both, also for production (never 403)', async () => {
    const secret = otherKey;
    const before = await snapshot();
    for (const res of [
      await regression(secret, { platform: 'web' }),
      await deploy(secret, { env: 'local', commit: COMMIT }),
      await deploy(secret, { env: 'production' }),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('project_not_found');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('an unknown environment is 404 env_not_found with nothing written', async () => {
    const before = await snapshot();
    const res = await deploy(await key(), { env: 'nowhere' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('env_not_found');
    expect(await snapshot()).toEqual(before);
  });
});

describe('POST /api/v1/projects/{projectId}/test-deploys', () => {
  it('requests the same deploy as the web app, as the operator, and returns the run', async () => {
    const secret = await key();
    const execsBefore = execs();
    const res = await deploy(secret, { env: 'local', commit: COMMIT });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.run).toMatchObject({ env: 'local', status: 'queued', commit: COMMIT, target: 'p5-local' });
    expect(body.runs).toHaveLength(1);
    expect(typeof body.message).toBe('string');
    const row = (await q(`SELECT * FROM deploy_runs WHERE id=$1`, [body.run.id]))[0]!;
    const op = await operatorOfKey(secret);
    expect(row.requested_by).toMatchObject({ kind: 'operator', id: op });
    expect(row.origin).toMatchObject({ provenance: 'api_key', untrusted: true });
    expect(row.hash).toBe(approvedHash);
    const requested = (
      await q(
        `SELECT actor_kind, actor_id FROM events WHERE type='DeployRunRequested' AND payload->>'runId'=$1`,
        [body.run.id],
      )
    )[0]!;
    expect(requested).toMatchObject({ actor_kind: 'user', actor_id: op });
    await until(async () => execs() === execsBefore + 1, 4000, 'deploy.exec reached the runner');
    const exec = r
      .of('command')
      .filter((c) => c.command === 'deploy.exec')
      .at(-1)!;
    expect(exec.payload).toMatchObject({
      runId: body.run.id,
      hash: approvedHash,
      env: 'local',
      commit: COMMIT,
    });

    // the Owner's deploy of the same environment: same environment, target, hash and commit
    await q(`UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE id=$1`, [body.run.id]);
    const web = await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'local',
      commit: COMMIT,
      trigger: 'request',
      requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
    });
    const webRow = (await q(`SELECT * FROM deploy_runs WHERE id=$1`, [web.runs[0]!.runId]))[0]!;
    for (const f of ['env', 'target_name', 'hash', 'commit', 'status'])
      expect(row[f] === 'succeeded' ? 'queued' : row[f]).toEqual(webRow[f]);
  });

  it('one idempotency key starts exactly one deploy', async () => {
    const secret = await key();
    const idem = randomUUID();
    const before = await snapshot();
    const a = await deploy(secret, { env: 'local', commit: COMMIT }, idem);
    const b = await deploy(secret, { env: 'local', commit: COMMIT }, idem);
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toBe(a.body);
    expect(await count('deploy_runs')).toBe(before.runs + 1);
    expect(await count(`events WHERE type='DeployRunRequested'`)).toBeGreaterThan(0);
    await until(async () => execs() === before.execs + 1, 4000, 'one deploy.exec');
    expect(execs()).toBe(before.execs + 1);
  });

  it('who releases stays with the recipe: an owner-released environment waits for the owner', async () => {
    const yaml = P5_RECIPE_YAML.replace('releasedBy: auto', 'releasedBy: owner');
    const o = await d.observe(parseFixture(yaml), { commit: '9999999aaaaaaa', salt: '1' });
    await ok(d.approve(o.hash));
    try {
      const before = execs();
      const res = await deploy(await key(), { env: 'local', commit: COMMIT });
      expect(res.statusCode).toBe(202);
      expect(res.json().run).toMatchObject({ status: 'waiting_release', waitingFor: 'owner' });
      expect(execs()).toBe(before);
    } finally {
      const back = await d.observe(parseFixture(), { commit: '9999999aaaaaaa' });
      await ok(d.approve(back.hash));
    }
  });

  it('only merged commits: an unmerged commit or card is refused, a merged card deploys its merge commit', async () => {
    const secret = await key();
    const bad = await deploy(secret, { env: 'local', commit: '1234567890abcdef1234567890abcdef12345678' });
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error.code).toBe('commit_not_allowed');
    expect(bad.json().error.details.runs[0].runId).toEqual(expect.any(String));

    const unmerged = await d.w.card({ title: 'Not merged yet' });
    const nm = await deploy(secret, { env: 'local', card: unmerged.id });
    expect(nm.statusCode).toBe(409);
    expect(nm.json().error.code).toBe('card_not_merged');

    const merged = await d.w.card({ title: 'Merged' });
    await mergeLanded(d, COMMIT, merged.id);
    const ok202 = await deploy(secret, { env: 'local', card: merged.id });
    expect(ok202.statusCode).toBe(202);
    expect(ok202.json().run.commit).toBe(COMMIT);

    const both = await deploy(secret, { env: 'local', commit: COMMIT, card: merged.id });
    expect(both.statusCode).toBe(400);
  });

  it('a card of another project is card_not_found', async () => {
    const secret = bothKey;
    const other = await d.w.card({ projectId: otherProject, title: 'Elsewhere' });
    await mergeLanded(d, COMMIT, other.id);
    const res = await deploy(secret, { env: 'local', card: other.id });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('card_not_found');
  });

  it('a strict body: unknown fields and a passkey are refused with nothing written', async () => {
    const secret = await key();
    const before = await snapshot();
    for (const extra of [
      { targets: ['p5-local'] },
      { rollback: true },
      { trial: true },
      { dryRun: true },
      { passkey: 'x' },
    ]) {
      const res = await deploy(secret, { env: 'local', ...extra });
      expect(res.statusCode).toBe(400);
    }
    expect((await regression(secret, { platform: 'web', passkey: 'x' })).statusCode).toBe(400);
    expect(await snapshot()).toEqual(before);
  });
});

describe('the never-list: a key never deploys to production', () => {
  const idemRows = () => count('api_idempotency');

  it('layer 1: refused with never_by_key before anything is written, for every key and body', async () => {
    const deployKey = await key();
    const merged = await d.w.card({ title: 'Merged for prod' });
    await mergeLanded(d, COMMIT, merged.id);
    const before = await snapshot();
    const idemBefore = await idemRows();
    const idem = randomUUID();
    for (const [secret, body, id] of [
      [deployKey, { env: 'production' }, idem],
      [deployKey, { env: 'production' }, idem],
      [allKey, { env: 'production' }, undefined],
      [deployKey, { env: 'production', commit: COMMIT }, undefined],
      [deployKey, { env: 'production', card: merged.id }, undefined],
    ] as const) {
      const res = await deploy(secret, body, id);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'never_by_key', details: { reason: 'production' } });
      expect(res.json().error.message).toContain('Only the owner can do this');
    }
    expect(await snapshot()).toEqual(before);
    expect(await idemRows()).toBe(idemBefore);
  });

  it('layer 1 also reads the unapproved recipe: a production target added to local is refused', async () => {
    const yaml = P5_RECIPE_YAML.replace('target: p5-local', 'targets: [p5-local, p5-prod]');
    await d.observe(parseFixture(yaml), { commit: '9999999aaaaaaa', salt: '2' });
    try {
      const before = await snapshot();
      const res = await deploy(await key(), { env: 'local', commit: COMMIT });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('never_by_key');
      expect(await snapshot()).toEqual(before);
    } finally {
      const back = await d.observe(parseFixture(), { commit: '9999999aaaaaaa' });
      await ok(d.approve(back.hash));
    }
  });

  it('a target marked production later is refused by the API too', async () => {
    await q(`UPDATE deploy_targets SET production=true WHERE id=$1`, [d.targets.local]);
    try {
      const before = await snapshot();
      const res = await deploy(await key(), { env: 'local', commit: COMMIT });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('never_by_key');
      expect(await snapshot()).toEqual(before);
    } finally {
      await q(`UPDATE deploy_targets SET production=false WHERE id=$1`, [d.targets.local]);
    }
  });

  it('layer 2: the command refuses an operator requester on a production target, with no deploy.exec', async () => {
    const operator = {
      kind: 'operator',
      id: d.w.owner.id,
      name: 'bot (API key)',
      provenance: 'api_key',
      untrusted: true,
    } as const;
    const before = execs();
    const prod = await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'production',
      commit: COMMIT,
      trigger: 'request',
      requester: operator,
    });
    expect(prod.runs).toHaveLength(1);
    expect(prod.runs[0]).toMatchObject({ status: 'refused', refusal: 'never_by_key' });
    expect(deployOutcomeError(prod.runs)).toMatchObject({ status: 403, code: 'never_by_key' });

    await q(`UPDATE deploy_targets SET production=true WHERE id=$1`, [d.targets.local]);
    try {
      const local = await requestDeployRun(ctx(), {
        projectId: d.w.projectId,
        env: 'local',
        commit: COMMIT,
        trigger: 'request',
        requester: operator,
      });
      expect(local.runs[0]).toMatchObject({ status: 'refused', refusal: 'never_by_key' });
    } finally {
      await q(`UPDATE deploy_targets SET production=false WHERE id=$1`, [d.targets.local]);
    }
    expect(execs()).toBe(before);
  });
});

describe('the run-start limit', () => {
  it('the 7th start in an hour is 429; refused starts and replays do not count', async () => {
    const secret = await key();
    const idem = randomUUID();
    expect((await regression(secret, { platform: 'web' }, idem)).statusCode).toBe(201);
    expect((await regression(secret, { platform: 'web' }, idem)).statusCode).toBe(201); // replay
    expect((await deploy(secret, { env: 'nowhere' })).statusCode).toBe(404); // refused
    for (let i = 0; i < 4; i++) expect((await regression(secret, { platform: 'web' })).statusCode).toBe(201);
    await q(
      `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE status IN ('requested','waiting_release','waiting_ci','queued','running')`,
    );
    expect((await deploy(secret, { env: 'local', commit: COMMIT })).statusCode).toBe(202);
    const before = await snapshot();
    const res = await regression(secret, { platform: 'web' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatchObject({
      code: 'rate_limited',
      details: { limit: 'run_starts_per_hour' },
    });
    expect(await snapshot()).toEqual(before);
  });

  it('GET /me reports the run limit', async () => {
    const res = await d.w.t.app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${await key()}` },
    });
    expect(res.json().limits.run).toEqual({ perHour: 6 });
  });
});

describe('shared rules', () => {
  it('deployOutcomeError maps every outcome mix', () => {
    const ok1 = { runId: 'a', target: 't1', status: 'queued' };
    const ref = (refusal: string) => ({
      runId: 'b',
      target: 't2',
      status: 'refused',
      refusal,
      detail: 'why',
    });
    expect(deployOutcomeError([ok1, ref('gate_unsatisfied')])).toBeNull();
    expect(deployOutcomeError([ref('gate_unsatisfied'), ref('frozen')])).toMatchObject({
      status: 409,
      code: 'gate_unsatisfied',
      message: 'why',
    });
    expect(deployOutcomeError([ref('unknown_env')])).toMatchObject({ status: 404, code: 'env_not_found' });
    expect(deployOutcomeError([ref('never_by_key')])).toMatchObject({
      status: 403,
      code: 'never_by_key',
      details: { reason: 'production' },
    });
  });

  it('an operator releases only under an automatic rule, never production otherwise', () => {
    const op = { kind: 'operator', id: 'u', name: 'k', provenance: 'api_key', untrusted: true } as const;
    for (const production of [false, true]) {
      expect(releaseDecision({ releasedBy: 'auto' }, op, production).release).toBe(true);
      expect(releaseDecision({ releasedBy: 'ceo' }, op, production)).toEqual({
        release: false,
        waitingFor: 'ceo',
      });
      expect(releaseDecision({ releasedBy: 'owner' }, op, production)).toEqual({
        release: false,
        waitingFor: 'owner',
      });
    }
  });

  it('both operations are sound write rows', () => {
    expect(() => assertWriteOperation(PUBLIC_API_OPERATIONS['regression.start'])).not.toThrow();
    expect(() =>
      assertWriteOperation(PUBLIC_API_OPERATIONS['deploys.test'], { classify: () => null }),
    ).not.toThrow();
    expect(PUBLIC_API_OPERATIONS['deploys.test']!.never?.targetCodes).toEqual(['production']);
  });
});
