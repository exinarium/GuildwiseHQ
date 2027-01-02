import { randomUUID } from 'node:crypto';
import {
  type CeoPolicy,
  COMMON_DENIED_SHELL,
  type InvolvementKind,
  type InvolvementLevel,
  involvementPreset,
  type Recipe,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decidedForYou } from '../src/ceo/decided-for-you.ts';
import { postFallbackReview } from '../src/ceo/report.ts';
import { approveRecipeCore } from '../src/delivery/recipes.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { act, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, mergeLanded, parseFixture } from './helpers/delivery.ts';
import { designer, roleInput } from './helpers/designer.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/**
 * Ada decides the recipe approval, the release to a test environment and a new role when the owner handed the matter to her
 * (GWP-490), per level and per switch; the owner-only floor (production, who may release, gates, secrets) holds at every level.
 */
const LEVELS: InvolvementLevel[] = ['hands_on', 'check_ins', 'hands_off'];
let d: DeliveryWorld;
let r: FakeRunner;
let shiftId: string;
let projectKey: string;
let seq = 0;

const owner = (method: string, url: string, body?: unknown) =>
  d.w.t.req(method, url, { cookie: d.w.owner.cookie, ...(body === undefined ? {} : { body }) });
const setLevel = async (
  level: InvolvementLevel,
  kinds: Partial<Record<InvolvementKind, 'ada' | 'owner'>> = {},
) => {
  await keepOnline(d.w);
  const cur = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
  const inv = involvementPreset(level);
  for (const [k, v] of Object.entries(kinds)) inv.kinds[k as InvolvementKind] = v as never;
  inv.handSet = Object.keys(kinds) as InvolvementKind[];
  await ok<any>(
    owner('PUT', '/api/ceo/policy', {
      policy: { ...cur, involvement: inv },
      confirmDelegation: true,
      confirmInvolvement: true,
    }),
  );
};
/** The CEO's own limit (3 actions per subject per day) is not what these tests are about: age the earlier ones. */
const fileAda = async (action: string, params: Record<string, unknown>) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  return act(r, shiftId, action, params, { key: randomUUID() });
};
const records = async (matter: string) =>
  q(`SELECT matter, basis, level FROM involvement_decisions WHERE org_id=$1 AND matter=$2`, [
    d.orgId,
    matter,
  ]);
const item = async (subkind: string) =>
  (
    await q(
      `SELECT id, status, triage, held_for, data FROM desk_items WHERE subkind=$1 ORDER BY created_at DESC LIMIT 1`,
      [subkind],
    )
  )[0] as any;
const recipeRow = async () =>
  (await q('SELECT * FROM delivery_recipes WHERE project_id=$1', [d.w.projectId]))[0] as any;

/** An approved baseline, then a changed recipe the owner is asked about (`edit` changes it). */
const changedRecipe = async (edit: (rec: Recipe) => void) => {
  seq += 1;
  const base = parseFixture();
  const { hash } = await d.observe(base, { salt: String(seq % 10), commit: `c${seq}` });
  await ok(await d.approve(hash));
  const next = parseFixture();
  edit(next);
  const { hash: changed } = await d.observe(next, { salt: String((seq + 5) % 10), commit: `d${seq}` });
  return changed;
};
const touchLocal = (rec: Recipe) => {
  const e = rec.environments.find((x) => x.name === 'local')!;
  e.args = ['${checkout}', `--n${seq}`];
};

beforeAll(async () => {
  d = await deliveryWorld({ env: { AOM_MOCK_UI: 'true' } });
  r = await d.w.connectRunner({ capabilities: ['ceo:1', 'delivery:1'] });
  r.probe.tip = 'abc1234567'.padEnd(40, '0');
  await keepOnline(d.w);
  await wakeNow(d.w);
  shiftId = (await startCeoShift(d.w, r, r.received.length)).shiftId;
  projectKey = String((await q('SELECT key FROM projects WHERE id=$1', [d.w.projectId]))[0]!.key);
  await ok(owner('POST', '/api/departments', { name: 'support' }), 201);
});
afterAll(async () => {
  r?.close();
  await d.w.t.close();
  await closeAdminPool();
});

// The level's default for each kind, when the switch is not set by hand (GW2-07 section 6).
const DEFAULT: Record<
  InvolvementLevel,
  Record<'recipe_approval' | 'release_test' | 'hiring', 'ada' | 'owner'>
> = {
  hands_on: { recipe_approval: 'owner', release_test: 'owner', hiring: 'owner' },
  check_ins: { recipe_approval: 'ada', release_test: 'ada', hiring: 'owner' },
  hands_off: { recipe_approval: 'ada', release_test: 'ada', hiring: 'ada' },
};

describe('approve-recipe', () => {
  const cases: Array<[InvolvementLevel, 'ada' | 'owner' | undefined]> = [
    ...LEVELS.map((l) => [l, undefined] as [InvolvementLevel, undefined]),
    ['hands_on', 'ada'],
    ['hands_off', 'owner'],
  ];
  for (const [level, sw] of cases) {
    const who = sw ?? DEFAULT[level].recipe_approval;
    it(`${level}, switch ${sw ?? 'unset'}: ${who} decides a change of a test environment`, async () => {
      await setLevel(level, sw ? { recipe_approval: sw } : {});
      const hash = await changedRecipe(touchLocal);
      const notice = await item('recipe_approval');
      expect(notice.data.ownerOnly).toBe(false);
      expect(!!notice.held_for).toBe(who === 'ada');
      const before = (await records('recipe_approval')).length;
      const res = await fileAda('approve-recipe', {
        project: projectKey,
        hash,
        note: 'a test script changed',
      });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      if (who === 'ada') {
        expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
        expect((await recipeRow()).approved_hash).toBe(hash);
        expect((await item('recipe_approval')).status).not.toBe('open');
        expect(
          (
            await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='recipe_approval'`, [
              d.orgId,
            ])
          ).length,
        ).toBeGreaterThan(0);
      } else {
        expect(res.result.status, JSON.stringify(res.result)).not.toBe('executed');
        expect((await recipeRow()).approved_hash).not.toBe(hash);
        expect((await item('recipe_approval')).status).toBe('open');
        expect((await records('recipe_approval')).length).toBe(before);
      }
    });
  }

  it('Ada not active (her computer is offline): every kind goes to the owner whatever the switch says', async () => {
    await setLevel('hands_off', { recipe_approval: 'ada', release_test: 'ada', hiring: 'ada' });
    await q(`UPDATE workstations SET connected=false WHERE id=$1`, [d.w.workstationId]);
    try {
      const hash = await changedRecipe(touchLocal);
      const notice = await item('recipe_approval');
      expect(notice.data.ownerOnly).toBe(false);
      expect(notice.held_for).toBeNull();
      const draft = await designer(d.w).draft('roles', roleInput(`offline${seq}`, [[`wfo${seq}`, '*']]));
      const sub = await designer(d.w).submit('roles', draft.id);
      const role = (await q(`SELECT held_for FROM desk_items WHERE id=$1`, [sub.deskItemId]))[0]!;
      expect(role.held_for).toBeNull();
      expect((await recipeRow()).approved_hash).not.toBe(hash);
    } finally {
      await keepOnline(d.w);
    }
  });

  const floor: Array<[string, (rec: Recipe) => void]> = [
    [
      'production',
      (rec) => {
        rec.environments.find((x) => x.name === 'production')!.args = ['--prod'];
      },
    ],
    [
      'who may release',
      (rec) => {
        rec.environments.find((x) => x.name === 'local')!.releasedBy = 'owner';
      },
    ],
    [
      'a gate',
      (rec) => {
        rec.environments.find((x) => x.name === 'local')!.gate = {
          requires: [{ checksPassed: 'regression', sameCommit: true }],
        } as never;
      },
    ],
    [
      'secrets',
      (rec) => {
        rec.environments.find((x) => x.name === 'local')!.secrets = ['P5_ADMIN_PASSWORD', 'NEW_SECRET'];
      },
    ],
  ];
  for (const [name, edit] of floor)
    for (const level of LEVELS) {
      it(`${level}, switch Ada: a change that touches ${name} stays with the owner, no Ada record`, async () => {
        await setLevel(level, { recipe_approval: 'ada' });
        const hash = await changedRecipe(edit);
        const notice = await item('recipe_approval');
        expect(notice.data.ownerOnly).toBe(true);
        expect(notice.held_for).toBeNull();
        const recBefore = (
          await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='recipe_approval'`, [
            d.orgId,
          ])
        ).length;
        const res = await fileAda('approve-recipe', { project: projectKey, hash, note: 'try it anyway' });
        expect(res.result?.status ?? 'refused', JSON.stringify(res)).not.toBe('executed');
        expect((await recipeRow()).approved_hash).not.toBe(hash);
        expect((await item('recipe_approval')).status).toBe('open');
        // the work itself refuses Ada, whatever the action said
        const project = (await q('SELECT * FROM projects WHERE id=$1', [d.w.projectId]))[0]!;
        const agent = (await q(`SELECT id FROM agents WHERE org_id=$1 LIMIT 1`, [d.orgId]))[0]!.id as string;
        await expect(
          approveRecipeCore(d.w.t.app.ctx, project as never, d.w.projectId, hash, {
            userId: d.w.owner.id,
            ceoAgentId: agent,
          }),
        ).rejects.toMatchObject({ status: 403 });
        expect((await recipeRow()).approved_hash).not.toBe(hash);
        expect(
          (
            await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='recipe_approval'`, [
              d.orgId,
            ])
          ).length,
        ).toBe(recBefore);
      });
    }

  for (const level of ['check_ins', 'hands_off'] as const)
    it(`${level}: a held recipe notice is not dismissed or acknowledged without approving`, async () => {
      await setLevel(level);
      await changedRecipe(touchLocal);
      const notice = await item('recipe_approval');
      expect(notice.held_for).toBeTruthy();
      const dismissed = await fileAda('triage', { item: notice.id, do: 'dismiss' });
      expect(JSON.stringify(dismissed)).toMatch(/approve-recipe/);
      const resolved = await fileAda('resolve-notice', { item: notice.id, note: 'seen it' });
      expect(JSON.stringify(resolved)).toMatch(/approve-recipe/);
      expect((await item('recipe_approval')).status).toBe('open');
    });
});

describe('release-test', () => {
  /** A test environment released by the owner has a run waiting to be released and a notice. */
  const waiting = async (prod = false) => {
    seq += 1;
    const rec = parseFixture();
    const local = rec.environments.find((x) => x.name === 'local')!;
    local.releasedBy = 'owner';
    local.args = ['${checkout}', `--w${seq}`];
    if (prod) local.targets = ['p5-prod'] as never;
    const { hash } = await d.observe(rec, { salt: String(seq % 10), commit: `e${seq}` });
    await ok(await d.approve(hash));
    await q(`UPDATE desk_items SET status='dismissed' WHERE subkind='deploy_release' AND status='open'`);
    await q(
      `UPDATE deploy_runs SET status='cancelled' WHERE status IN ('waiting_release','queued','running')`,
    );
    await mergeLanded(d, 'abc1234567'.padEnd(40, '0'));
    // an automatic trigger asks; the recipe names the owner as the one who releases, so the run waits for a release
    const out = await requestDeployRun(d.w.t.app.ctx, {
      projectId: d.w.projectId,
      env: 'local',
      commit: 'abc1234567'.padEnd(40, '0'),
      trigger: 'after_merge',
      requester: { kind: 'trigger', id: null, name: 'after merge', provenance: 'trigger' },
    });
    const notice = await item('deploy_release');
    if (!notice) throw new Error(`no release notice: ${JSON.stringify(out)}`);
    return notice;
  };
  const cases: Array<[InvolvementLevel, 'ada' | 'owner' | undefined]> = [
    ...LEVELS.map((l) => [l, undefined] as [InvolvementLevel, undefined]),
    ['hands_on', 'ada'],
    ['hands_off', 'owner'],
  ];
  for (const [level, sw] of cases) {
    const who = sw ?? DEFAULT[level].release_test;
    it(`${level}, switch ${sw ?? 'unset'}: ${who} releases to a test environment`, async () => {
      await setLevel(level, sw ? { release_test: sw } : {});
      const notice = await waiting();
      expect(notice, 'a release notice was raised').toBeTruthy();
      expect(notice.data.ownerOnly).toBe(false);
      expect(!!notice.held_for).toBe(who === 'ada');
      const res = await fileAda('release-test', { item: notice.id, note: 'test environment' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      if (who === 'ada') {
        expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
        expect((await item('deploy_release')).status).not.toBe('open');
        expect(
          (
            await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='release_test'`, [
              d.orgId,
            ])
          ).length,
        ).toBeGreaterThan(0);
      } else {
        expect(res.result.status, JSON.stringify(res.result)).not.toBe('executed');
        expect((await item('deploy_release')).status).toBe('open');
        expect((await q(`SELECT 1 FROM deploy_runs WHERE status='waiting_release'`)).length).toBeGreaterThan(
          0,
        );
      }
    });
  }

  for (const level of LEVELS)
    it(`${level}, switch Ada: a release to a production target stays with the owner`, async () => {
      await setLevel(level, { release_test: 'ada' });
      const notice = await waiting(true);
      expect(notice, 'a release notice was raised').toBeTruthy();
      expect(notice.data.ownerOnly).toBe(true);
      expect(notice.held_for).toBeNull();
      const before = (
        await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='release_test'`, [d.orgId])
      ).length;
      const res = await fileAda('release-test', { item: notice.id, note: 'try it anyway' });
      expect(res.result?.status ?? 'refused', JSON.stringify(res)).not.toBe('executed');
      expect((await item('deploy_release')).status).toBe('open');
      expect(
        (await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='release_test'`, [d.orgId]))
          .length,
      ).toBe(before);
    });

  it('a held release notice is not dismissed or acknowledged without releasing', async () => {
    await setLevel('hands_off');
    const notice = await waiting();
    expect(notice.held_for).toBeTruthy();
    const dismissed = await fileAda('triage', { item: notice.id, do: 'dismiss' });
    expect(JSON.stringify(dismissed)).toMatch(/release-test/);
    const resolved = await fileAda('resolve-notice', { item: notice.id, note: 'seen it' });
    expect(JSON.stringify(resolved)).toMatch(/release-test/);
    expect((await item('deploy_release')).status).toBe('open');
  });
});

describe('approve-definition', () => {
  const des = () => designer(d.w);
  const submitRole = async (over: Record<string, unknown> = {}) => {
    seq += 1;
    const input = roleInput(`newrole${seq}`, [[`wf${seq}`, '*']], {
      permissions: {
        allowedTools: ['read', 'shell'],
        deniedShellPatterns: [...COMMON_DENIED_SHELL],
        writableGlobs: null,
        mayCommit: false,
        browser: false,
        riskTiers: ['small', 'large'],
        repoIds: null,
      },
      ...over,
    });
    const draft = await des().draft('roles', input);
    const sub = await des().submit('roles', draft.id);
    return (
      await q(`SELECT id, status, triage, held_for, data FROM desk_items WHERE id=$1`, [sub.deskItemId])
    )[0] as any;
  };
  const cases: Array<[InvolvementLevel, 'ada' | 'owner' | undefined]> = [
    ...LEVELS.map((l) => [l, undefined] as [InvolvementLevel, undefined]),
    ['hands_on', 'ada'],
    ['hands_off', 'owner'],
  ];
  for (const [level, sw] of cases) {
    const who = sw ?? DEFAULT[level].hiring;
    it(`${level}, switch ${sw ?? 'unset'}: ${who} decides a new role`, async () => {
      await setLevel(level, sw ? { hiring: sw } : {});
      const it0 = await submitRole();
      expect(it0.data.ownerOnly).toBe(false);
      expect(!!it0.held_for).toBe(who === 'ada');
      const res = await fileAda('approve-definition', {
        item: it0.id,
        decision: 'approve',
        note: 'a plain role',
      });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      const after = (await q(`SELECT status FROM desk_items WHERE id=$1`, [it0.id]))[0]!.status;
      const rec = await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND matter='hiring'`, [
        d.orgId,
      ]);
      if (who === 'ada') {
        expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
        expect(after).not.toBe('open');
        expect(rec.length).toBeGreaterThan(0);
      } else {
        expect(res.result.status, JSON.stringify(res.result)).not.toBe('executed');
        expect(after).toBe('open');
      }
    });
  }

  it('a role that reads other repositories or has no shell denials stays with the owner at every level', async () => {
    for (const level of LEVELS) {
      await setLevel(level, { hiring: 'ada' });
      const it0 = await submitRole({
        permissions: {
          allowedTools: ['read', 'shell'],
          deniedShellPatterns: [],
          writableGlobs: null,
          mayCommit: false,
          browser: false,
          riskTiers: ['small', 'large'],
          repoIds: null,
          readOrgRepos: true,
        },
      });
      const res = await fileAda('approve-definition', {
        item: it0.id,
        decision: 'approve',
        note: 'try it anyway',
      });
      expect(res.result?.status ?? 'refused', `${level} ${JSON.stringify(res)}`).not.toBe('executed');
      expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [it0.id]))[0]!.status).toBe('open');
    }
  });
});

describe('Decided for you', () => {
  const count = async () =>
    Number(
      (await q(`SELECT count(*)::int AS n FROM involvement_decisions WHERE org_id=$1`, [d.orgId]))[0]!.n,
    );
  /** The fallback report of the day: posted for the owner, and the decisions it lists are marked as reported. */
  const fallback = async () => {
    await postFallbackReview(d.w.t.app.ctx, d.orgId, '2026-12-23', []);
    return (
      await q(`SELECT body FROM desk_items WHERE subkind='ceo_report' ORDER BY created_at DESC LIMIT 1`)
    )[0]!.body as string;
  };

  it('a recommendation the owner accepts writes no Ada decision and is not listed; what Ada decided herself is', async () => {
    // Hands-on: Ada only recommends; the owner accepts it on the desk and the change goes through as the owner's
    await setLevel('hands_on');
    // earlier cases left recommendations for older versions of the recipe: they are not what is asked here
    await q(`UPDATE desk_items SET status='dismissed' WHERE subkind='ceo_recommendation' AND status='open'`);
    const hash = await changedRecipe(touchLocal);
    const res = await fileAda('approve-recipe', { project: projectKey, hash, note: 'a test script changed' });
    expect(res.result.status, JSON.stringify(res.result)).not.toBe('executed');
    const rec = (
      await q(`SELECT * FROM ceo_actions WHERE class='delivery.approve_recipe' AND desk_item_id=$1`, [
        res.result.deskItemId,
      ])
    )[0]!;
    expect(rec, JSON.stringify(res.result)).toBeDefined();
    const before = await count();
    const listedBefore = (await decidedForYou(d.w.t.app.ctx.pool, d.orgId)).decided.map((x) => x.decisionId);
    await ok(owner('POST', `/api/desk/${rec.desk_item_id}/resolve`, { resolution: 'approved' }));
    expect((await recipeRow()).approved_hash).toBe(hash);
    expect(await count()).toBe(before);
    expect((await decidedForYou(d.w.t.app.ctx.pool, d.orgId)).decided.map((x) => x.decisionId)).toEqual(
      listedBefore,
    );
    // Hands-off: Ada decides a change herself; it is listed, in the posted report data and in the fallback text
    await setLevel('hands_off');
    const own = await changedRecipe(touchLocal);
    const res2 = await fileAda('approve-recipe', {
      project: projectKey,
      hash: own,
      note: 'a test script changed',
    });
    expect(res2.result.status, JSON.stringify(res2.result)).toBe('executed');
    const listed = (await decidedForYou(d.w.t.app.ctx.pool, d.orgId)).decided;
    const mine = listed.find((x) => x.actionId === res2.result.actionId);
    expect(mine, JSON.stringify(listed)).toBeDefined();
    expect(mine?.basis).toBe('level');
    const text = await fallback();
    expect(text).toContain('Decided for you');
    expect(text).toContain(mine!.what);
  });
});
