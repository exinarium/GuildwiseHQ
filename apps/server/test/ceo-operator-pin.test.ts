import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIN_RUNNER_FOR_SUBMODULE_PIN } from '../src/delivery/submodule-pin.ts';
import { deliveryPass, queueMergeTrigger } from '../src/delivery/triggers.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import {
  advance,
  type DeliveryWorld,
  deliveryWorld,
  mergeLanded,
  parseFixture,
  setWeekday,
} from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok, until } from './helpers/world.ts';

/**
 * The operator loop (GWP-420) on a submodule pin that was not moved: at Check-ins Ada asks the workstation to move it
 * (once, however many passes), without a question to the owner; at Hands-on she only reports it.
 */
let d: DeliveryWorld;
let r: FakeRunner;
let X: string;
let D: string;
const ctx = () => d.w.t.app.ctx;
const hex = (c: string) => c.repeat(40);

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({ capabilities: ['ceo:1', 'delivery:1'] });
  await appoint(d.w, 'Ada Prime');
  await setWeekday(d);
  X = d.w.repoId;
  D = randomUUID();
  await q(`UPDATE project_repos SET name='zcore' WHERE id=$1`, [X]);
  await q(
    `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
     VALUES ($1,$2,'cloud','git@github.com:acme/cloud.git','github.com/acme/cloud','release/1.4.0','github')`,
    [D, d.w.projectId],
  );
  await q(
    `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at) VALUES ($1,$2,'/tmp/cloud',now())`,
    [d.w.workstationId, D],
  );
  const o = await d.observe(parseFixture(), { commit: '9999999aaaaaaa' });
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

const setRunner = (v: string) =>
  q('UPDATE workstations SET runner_version=$2, connected=true, last_seen_at=$3 WHERE id=$1', [
    d.w.workstationId,
    v,
    d.w.t.clock.now(),
  ]);
const pins = () => r.of('command').filter((c) => c.command === 'repo.bump_submodule');
const notices = () =>
  q(`SELECT * FROM desk_items WHERE subject_key LIKE 'submodule_pin:%' AND status='open'`);
const setLevel = async (level: 'hands_on' | 'check_ins' | 'hands_off') => {
  const cur = (await ok<any>(d.w.t.req('GET', '/api/ceo/policy', { cookie: d.w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    d.w.t.req('PUT', '/api/ceo/policy', {
      cookie: d.w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset(level) },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const pass = async () => {
  d.w.t.clock.advance(6 * 60_000);
  await setRunner(MIN_RUNNER_FOR_SUBMODULE_PIN);
  await ctx().services.signals.run();
};
const logRows = () =>
  q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='pin_lag'`, [d.w.owner.id]) as Promise<any[]>;

describe('the operator loop on a lagging submodule pin', () => {
  it('a refused pin leaves a notice; at Hands-on Ada only reports it', async () => {
    await setRunner(MIN_RUNNER_FOR_SUBMODULE_PIN);
    const card = await d.w.card({ title: 'Merge in the submodule' });
    await q('UPDATE cards SET repo_id=$1 WHERE id=$2', [X, card.id]);
    await mergeLanded(d, hex('a'), card.id);
    await ctx().notifier.flush();
    expect(await queueMergeTrigger(ctx(), card.id, hex('a'))).toBe(true);
    await advance(d, 3 * 60_000);
    await deliveryPass(ctx());
    await until(async () => pins().length === 1, 4000, 'repo.bump_submodule reached the runner');
    r.send('command.result', {
      commandId: pins()[0]!.commandId,
      ok: true,
      result: { ok: false, error: 'main refused the push of the pin: GH006', protectedBranch: true },
    });
    await until(async () => (await notices()).length === 1, 4000, 'desk notice');
    await q(`UPDATE runner_commands SET status='done' WHERE type='repo.bump_submodule'`);

    await setLevel('hands_on');
    await pass();
    expect(pins()).toHaveLength(1);
    expect((await logRows())[0]?.outcome).toBe('reported');
    await setLevel('check_ins');
  });

  it('at Check-ins Ada asks the workstation to move the pin once, and asks the owner nothing', async () => {
    await pass();
    await until(async () => pins().length === 2, 4000, 'the second pin command');
    expect(pins().at(-1)!.payload).toMatchObject({
      projectId: d.w.projectId,
      repoId: D,
      sourceRepoId: X,
      commit: hex('a'),
    });
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'acted' });
    // the notice is closed by the request; another pass finds nothing to do
    expect(await notices()).toHaveLength(0);
    await pass();
    await new Promise((res) => setTimeout(res, 200));
    expect(pins()).toHaveLength(2);
    expect(
      (
        await q(
          `SELECT count(*)::int AS n FROM desk_items WHERE org_id=$1 AND kind='question' AND status='open'`,
          [d.w.owner.id],
        )
      )[0]?.n,
    ).toBe(0);
  });
});
