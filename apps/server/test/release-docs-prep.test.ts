import { randomUUID } from 'node:crypto';
import {
  noAppPlan,
  POST_AS_CAPABILITY,
  POST_AS_V2_CAPABILITY,
  RELEASE_DOCS_PREP_ASSISTANT_PACK_CAPABILITY,
  RELEASE_DOCS_PREP_CAPABILITY,
  RELEASE_DOCS_PREP_GUIDE_PATH_CAPABILITY,
  RELEASE_DOCS_PREP_WRITER_TASKS_CAPABILITY,
  RELEASE_SHIP_CAPABILITY,
  type ReleaseFacts,
  ReleaseFactsSchema,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withAppendTx } from '../src/db/tx.ts';
import {
  applyReleaseDocsPrepResult,
  docsPrepReleaseBranch,
  releaseDocsPrepSweep,
  releaseDocsPrepViewFor,
} from '../src/release/docs-prep.ts';
import {
  applyReleasePrepReport,
  endReleasePrepShift,
  releasePrepTaskPass,
} from '../src/release/docs-prep-tasks.ts';
import { reconcileReleaseProposal } from '../src/release/reconcile.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { passkeyFor } from './helpers/passkey-proof.ts';
import { freshState, hireDevopsEngineer } from './helpers/shifts.ts';
import { createWorld, markOnline, ok, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const HEAD = 'a'.repeat(40);
const PREP = 'd'.repeat(40);
type Rows = [any, ...any[]];
const q2 = async (sql: string, params: unknown[] = []) => (await q(sql, params)) as Rows;
const base = () => `/api/projects/${w.projectId}/release-docs-prep`;
const owner = (method: string, u: string, body?: unknown) =>
  w.t.req(method, u, { cookie: w.owner.cookie, body });
const cmds = () => q2(`SELECT * FROM runner_commands WHERE type='release.docs_prep' ORDER BY created_at`);
const events = async (type: string) =>
  Number((await q2(`SELECT count(*)::int AS n FROM events WHERE type=$1`, [type]))[0].n);

const facts = (commits: string[] = []): ReleaseFacts =>
  ReleaseFactsSchema.parse({
    headSha: HEAD,
    ahead: 3,
    lastTag: { name: 'v1.3.0', sha: 'b'.repeat(40) },
    existingTags: ['v1.3.0'],
    changedTotal: 1,
    commits: commits.map((sha) => ({ sha, subject: 'docs', breakingFooter: false })),
    components: [],
    changelog: '## [Unreleased]\n\n### Added\n\n- One.\n\n## [1.3.0] - 2026-10-20\n',
  });

async function capable() {
  await markOnline(w.t, w.workstationId, { repoIds: [w.repoId] });
  await q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (workstation_id) DO UPDATE SET capabilities=$2`,
    [
      w.workstationId,
      [RELEASE_DOCS_PREP_CAPABILITY, RELEASE_DOCS_PREP_WRITER_TASKS_CAPABILITY, RELEASE_SHIP_CAPABILITY],
    ],
  );
}

beforeEach(async () => {
  await freshState();
  await q(`TRUNCATE release_proposals, release_ships, repo_release_facts, release_docs_prep_runs CASCADE`);
  await q(`TRUNCATE runner_commands CASCADE`);
  await q(
    `UPDATE projects SET release_docs_prep='{"enabled": false, "steps": {}}'::jsonb, working_branch='release/1.5.0' WHERE id=$1`,
    [w.projectId],
  );
  await q(`UPDATE project_repos SET main_branch='main', working_branch=NULL WHERE id=$1`, [w.repoId]);
  await capable();
});

/**
 * 'Write changelog', 'Update user guide' and 'Update Help articles' are on by default but need a writer agent: these tests untick them unless
 * they ask for one ('Write changelog' has its own tests in release-docs-prep-changelog-flow.test.ts).
 */
const enable = (steps: Record<string, boolean> = {}) =>
  owner('PUT', `${base()}/settings`, {
    enabled: true,
    steps: { changelog: false, guide: false, help: false, ...steps },
  });

/** Answers the newest command of the run as the workstation did. */
async function answer(result: Record<string, unknown>, ok_ = true, error?: string) {
  const list = await cmds();
  const last = list[list.length - 1];
  await applyReleaseDocsPrepResult(w.t.app.ctx, w.workstationId, last.payload, ok_, result, error);
  return last.payload;
}
const passedAnalyse = {
  ok: true,
  state: 'passed',
  files: [],
  notices: [],
  baseTag: 'v1.3.0',
  baseSha: 'b'.repeat(40),
  headSha: HEAD,
  summary: {
    repoName: 'toy',
    branch: 'release/1.5.0',
    headSha: HEAD,
    base: { kind: 'tag', tag: 'v1.3.0', sha: 'b'.repeat(40) },
    commitCount: 1,
    commits: [{ sha: 'e'.repeat(40), subject: 'feat', author: 'A', date: '2026-11-01' }],
    commitsTruncated: false,
    merges: [],
    cards: [],
    areas: [],
  },
};
const latest = async () => (await owner('GET', `${base()}/runs/latest`)).body;

async function runToPassed(commit?: string) {
  const started = await owner('POST', `${base()}/runs`);
  expect(JSON.stringify(started.body)).toContain('runId');
  await answer(passedAnalyse);
  await answer({
    ok: true,
    state: 'passed',
    files: ['docs/G.md'],
    notices: [],
    ...(commit ? { commit } : {}),
  });
  await answer({
    ok: true,
    state: 'passed',
    files: [],
    notices: [],
    ...(commit ? { commit, pushed: true } : {}),
  });
}

async function approveShip() {
  await q(
    `INSERT INTO repo_release_facts (project_repo_id, request_id, trigger, state, head_sha, facts, requested_at, updated_at)
     VALUES ($1, gen_random_uuid(), 'manual', 'ready', $2, $3::jsonb, now(), now())
     ON CONFLICT (project_repo_id) DO UPDATE SET state='ready', head_sha=$2, facts=$3::jsonb`,
    [w.repoId, HEAD, JSON.stringify(facts([PREP]))],
  );
  await reconcileReleaseProposal(w.t.app.ctx, w.repoId, 'manual');
  const item = (
    await q2(`SELECT * FROM desk_items WHERE subkind='ship_release' AND data->>'repoId'=$1`, [w.repoId])
  )[0];
  const release = { version: '1.4.0', components: [], factsHeadSha: HEAD };
  return w.t.req('POST', `/api/desk/${item.id}/resolve`, {
    cookie: w.owner.cookie,
    body: { resolution: 'approved', release, ...(await passkeyFor(w, item.id, { release })) },
  });
}

describe('Release prep (docs and videos) settings', () => {
  it('is off by default and lists only the registered steps', async () => {
    const col = (await q2(`SELECT release_docs_prep FROM projects WHERE id=$1`, [w.projectId]))[0];
    expect(col.release_docs_prep).toEqual({ enabled: false, steps: {} });
    const s = await ok<any>(owner('GET', `${base()}/settings`));
    expect(s.enabled).toBe(false);
    expect(s.canEdit).toBe(true);
    expect(s.steps.map((x: any) => x.id)).toEqual([
      'analyse',
      'changelog',
      'guide',
      'help',
      'assistant-pack',
      'videos',
      'commit',
    ]);
  });

  it('the owner changes it; a member gets 403 and an outsider 404; unknown steps are refused', async () => {
    const m = await addMember(w);
    const denied = await w.t.req('PUT', `${base()}/settings`, {
      cookie: m.cookie,
      body: { enabled: true, steps: {} },
    });
    expect(denied.status).toBe(403);
    const read = await ok<any>(w.t.req('GET', `${base()}/settings`, { cookie: m.cookie }));
    expect(read.canEdit).toBe(false);
    const stranger = await w.t.userSession(`stranger-${Date.now()}@example.test`);
    expect(
      (
        await w.t.req('PUT', `${base()}/settings`, {
          cookie: stranger.cookie,
          body: { enabled: true, steps: {} },
        })
      ).status,
    ).toBe(404);
    expect((await owner('PUT', `${base()}/settings`, { enabled: true, steps: { nope: true } })).status).toBe(
      400,
    );
    const before = await events('ReleaseDocsPrepSettingsSet');
    expect((await enable({ analyse: false })).status).toBe(200);
    expect(await events('ReleaseDocsPrepSettingsSet')).toBe(before + 1);
    await enable({ analyse: false });
    expect(await events('ReleaseDocsPrepSettingsSet')).toBe(before + 1); // unchanged: no event
    expect(
      (await ok<any>(owner('GET', `${base()}/settings`))).steps.find((x: any) => x.id === 'analyse').enabled,
    ).toBe(false);
  });
});

describe('the user guide path setting', () => {
  const lastPayload = async () => (await cmds()).at(-1)!.payload;
  const put = (guidePaths?: Record<string, string>, over: Record<string, unknown> = {}) =>
    owner('PUT', `${base()}/settings`, {
      enabled: true,
      steps: {},
      ...(guidePaths ? { guidePaths } : {}),
      ...over,
    });

  it('lists the repositories with no path and the default', async () => {
    const s = await ok<any>(owner('GET', `${base()}/settings`));
    expect(s.defaultGuidePath).toBe('docs/USER-GUIDE.md');
    expect(s.repos).toEqual([{ id: w.repoId, name: expect.any(String), guidePath: null }]);
  });

  it('stores a normalised path, keeps it across a save without guidePaths, and clears it with an empty value', async () => {
    expect((await put({ [w.repoId]: './docs//guide\\MANUAL.md ' })).status).toBe(200);
    let s = await ok<any>(owner('GET', `${base()}/settings`));
    expect(s.repos[0].guidePath).toBe('docs/guide/MANUAL.md');
    const before = await events('ReleaseDocsPrepSettingsSet');
    expect((await put({ [w.repoId]: 'docs/guide/MANUAL.md' })).status).toBe(200);
    expect(await events('ReleaseDocsPrepSettingsSet')).toBe(before); // unchanged: no event
    expect((await put(undefined, { enabled: false })).status).toBe(200); // a switch toggle keeps the paths
    s = await ok<any>(owner('GET', `${base()}/settings`));
    expect(s.repos[0].guidePath).toBe('docs/guide/MANUAL.md');
    expect((await put({ [w.repoId]: '' })).status).toBe(200);
    s = await ok<any>(owner('GET', `${base()}/settings`));
    expect(s.repos[0].guidePath).toBeNull();
  });

  it('refuses bad paths with a readable 400, an unknown repository, and a member with 403', async () => {
    for (const bad of ['../x.md', '/x.md', 'docs/x.txt', 'C:\\x.md']) {
      const r = await put({ [w.repoId]: bad });
      expect(r.status, bad).toBe(400);
      expect(JSON.stringify(r.body)).toContain('invalid_guide_path');
      expect(r.body.error.message).toContain(bad.trim());
    }
    const unknown = await put({ '019e3f6a-7b1c-7a2d-8c3e-0123456789ff': 'docs/a.md' });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain('unknown_repo');
    const m = await addMember(w);
    const denied = await w.t.req('PUT', `${base()}/settings`, {
      cookie: m.cookie,
      body: { enabled: true, steps: {}, guidePaths: { [w.repoId]: '../x.md' } },
    });
    expect(denied.status).toBe(403);
  });

  it('sends the default and configured=false when unset, and the path with configured=true when set', async () => {
    await hireDevopsEngineer(w);
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const plain = await lastPayload();
    expect(plain.stepInput).toMatchObject({ guidePath: 'docs/USER-GUIDE.md', guidePathConfigured: false });
  });

  it('sends the configured path to a runner that has the capability, and fails the step before dispatch without it', async () => {
    await hireDevopsEngineer(w);
    await put(
      { [w.repoId]: 'docs/guide/MANUAL.md' },
      { steps: { changelog: false, guide: true, help: false } },
    );
    await q(
      `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text WHERE workstation_id=$1`,
      [w.workstationId, RELEASE_DOCS_PREP_GUIDE_PATH_CAPABILITY],
    );
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const withCap = await lastPayload();
    expect(withCap.stepInput).toMatchObject({
      guidePath: 'docs/guide/MANUAL.md',
      guidePathConfigured: true,
      repoName: expect.any(String),
    });
  });

  it('fails the guide step before dispatch on a workstation without the capability', async () => {
    await hireDevopsEngineer(w);
    await put(
      { [w.repoId]: 'docs/guide/MANUAL.md' },
      { steps: { changelog: false, guide: true, help: false } },
    );
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('needs a newer Guildwise app');
    expect(run.failed.error).toContain('docs/guide/MANUAL.md');
  });
});

describe('prep run', () => {
  it('is refused while the switch is off, and for a member', async () => {
    const off = await owner('POST', `${base()}/runs`);
    expect(off.status).toBe(409);
    expect(off.body.error?.code ?? off.body.code).toBe('release_docs_prep_off');
    await enable();
    const m = await addMember(w, 'runner');
    expect((await w.t.req('POST', `${base()}/runs`, { cookie: m.cookie })).status).toBe(403);
    expect((await w.t.req('POST', `${base()}/skip`, { cookie: m.cookie })).status).toBe(403);
  });

  it('dispatches analyse, then commit prepare, then commit push, and passes', async () => {
    await enable();
    await runToPassed(PREP);
    const list = await cmds();
    expect(list.map((c: any) => `${c.payload.step}${c.payload.phase ? `:${c.payload.phase}` : ''}`)).toEqual([
      'analyse',
      'commit:prepare',
      'commit:push',
    ]);
    expect(list[1].payload.summary.commitCount).toBe(1);
    expect(list[1].payload.base).toEqual({ sha: 'b'.repeat(40), tag: 'v1.3.0' });
    const run = await latest();
    expect(run.status).toBe('passed');
    expect(run.repos[0]).toMatchObject({ baseTag: 'v1.3.0', commitSha: PREP, pushed: true });
    expect(run.repos[0].summary.commitCount).toBe(1);
  });

  it('with no app selected, a post-as:2 runner gets the empty plan on every step; an older runner gets no plan field', async () => {
    await enable();
    await runToPassed(PREP);
    expect((await cmds()).every((c: any) => !('postAs' in c.payload))).toBe(true);
    await q(`TRUNCATE runner_commands CASCADE`);
    await q(
      `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text[] WHERE workstation_id=$1`,
      [w.workstationId, [POST_AS_CAPABILITY, POST_AS_V2_CAPABILITY]],
    );
    await runToPassed(PREP);
    const list = await cmds();
    expect(list.length).toBe(3);
    for (const c of list) expect(c.payload.postAs).toEqual(noAppPlan());
  });

  it('with an app selected, every step carries the app plan', async () => {
    const orgId = (await q2('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
    const id = randomUUID();
    await q(
      `INSERT INTO org_app_integrations (id, org_id, provider, label, host, app_id, app_slug, app_name, installation_id, account,
         bot_login, bot_user_id, commit_name, commit_email, status, created_by, created_at, updated_at)
       VALUES ($1,$2,'github-app','Guild bot','github.com','5001','guild-bot','Guild bot','801','acme','guild-bot[bot]','98',
               'guild-bot[bot]','98+guild-bot[bot]@users.noreply.github.com','active',$3,now(),now())`,
      [id, orgId, randomUUID()],
    );
    await q(
      `INSERT INTO org_app_integration_workstations (integration_id, workstation_id, via, added_at) VALUES ($1,$2,'web',now())`,
      [id, w.workstationId],
    );
    await q(
      `INSERT INTO workstation_integrations (workstation_id, kind, instance, status, checked_at)
       VALUES ($1,'github-app','5001:801',$2::jsonb,now())
       ON CONFLICT (workstation_id, kind, instance) DO UPDATE SET status=EXCLUDED.status`,
      [w.workstationId, JSON.stringify({ state: 'connected' })],
    );
    await q(
      `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text[] WHERE workstation_id=$1`,
      [w.workstationId, [POST_AS_CAPABILITY, POST_AS_V2_CAPABILITY, 'app-integrations:1']],
    );
    await ok(owner('PUT', `/api/projects/${w.projectId}/post-as`, { apps: [{ integrationId: id }] }));
    try {
      await enable();
      await runToPassed(PREP);
      const list = await cmds();
      expect(list.length).toBe(3);
      for (const c of list)
        expect(c.payload.postAs.repos.find((e: any) => e.repoId === w.repoId)).toMatchObject({
          source: 'app',
          app: { integrationId: id },
        });
    } finally {
      await ok(owner('PUT', `/api/projects/${w.projectId}/post-as`, { apps: [] }));
    }
  });

  it('refuses a second run while one is running', async () => {
    await enable();
    expect((await owner('POST', `${base()}/runs`)).status).toBe(202);
    const again = await owner('POST', `${base()}/runs`);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('release_docs_prep_running');
    expect((await q2(`SELECT 1 FROM release_docs_prep_runs WHERE status='running'`)).length).toBe(1);
  });

  it('two starts at once leave exactly one run', async () => {
    await enable();
    const [a, b] = await Promise.all([owner('POST', `${base()}/runs`), owner('POST', `${base()}/runs`)]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect((await q2(`SELECT 1 FROM release_docs_prep_runs`)).length).toBe(1);
  });

  it('a failed step fails the run before any commit; Retry starts a new run; both are audited', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    await answer({ ok: false, state: 'failed', error: 'could not fetch', files: [], notices: [] });
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed).toMatchObject({ step: 'analyse', error: 'could not fetch' });
    expect((await cmds()).map((c: any) => c.payload.step)).toEqual(['analyse']); // commit never dispatched
    // a late answer from the same workstation changes nothing
    await applyReleaseDocsPrepResult(
      w.t.app.ctx,
      w.workstationId,
      (await cmds())[0].payload,
      true,
      passedAnalyse,
      undefined,
    );
    expect((await latest()).status).toBe('failed');
    const retry = await owner('POST', `${base()}/runs/${run.id}/retry`);
    expect(retry.status).toBe(202);
    const started = await q2(`SELECT payload FROM events WHERE type='ReleaseDocsPrepStarted' ORDER BY seq`);
    expect(started.at(-1).payload).toMatchObject({
      trigger: 'retry',
      retryOf: run.id,
      startedBy: expect.anything(),
    });
    // retrying a run that is not the failed latest one is refused
    expect((await owner('POST', `${base()}/runs/${run.id}/retry`)).status).toBe(409);
  });

  it('Skip is owner/admin only, recorded with who and when, and not allowed after a pass', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    await answer({ ok: false, state: 'failed', error: 'boom', files: [], notices: [] });
    expect((await owner('POST', `${base()}/skip`)).status).toBe(204);
    const run = await latest();
    expect(run.status).toBe('skipped');
    expect(run.skippedBy).toBeTruthy();
    expect(run.skippedAt).toBeTruthy();
    expect(await events('ReleaseDocsPrepSkipped')).toBe(1);
    expect((await owner('POST', `${base()}/skip`)).status).toBe(409);
  });

  it('Skip with no run records a skipped run', async () => {
    await enable();
    expect((await owner('POST', `${base()}/skip`)).status).toBe(204);
    expect((await latest()).status).toBe('skipped');
  });

  it('a step with no answer for 12 hours fails the run', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    await q(
      `UPDATE release_docs_prep_steps SET started_at = now() - interval '13 hours' WHERE state='running'`,
    );
    await releaseDocsPrepSweep(w.t.app.ctx);
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('12 hours');
  });

  it('is refused while a release is approved for shipping', async () => {
    await enable();
    await q(
      `INSERT INTO release_proposals (id, org_id, project_id, repo_id, desk_item_id, state, trigger, recommended_version, recommended_level, reason, head_sha, created_at, updated_at)
       SELECT gen_random_uuid(), org_id, id, $2, gen_random_uuid(), 'approved', 'manual', '1.4.0', 'minor', 'x', $3, now(), now() FROM projects WHERE id=$1`,
      [w.projectId, w.repoId, HEAD],
    );
    const r = await owner('POST', `${base()}/runs`);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('release_shipping');
  });
});

const tasks = () => q2(`SELECT * FROM release_docs_prep_tasks ORDER BY attempt, position`);
/** Gives the newest queued task to an agent of `role` (as the dispatcher pass does) and returns the shift row. */
async function dispatchTask(role = 'devops') {
  const agent = (
    await q2(`SELECT id FROM agents WHERE role_key=$2 AND workstation_id=$1 LIMIT 1`, [w.workstationId, role])
  )[0];
  const t = (
    await q2(`SELECT * FROM release_docs_prep_tasks WHERE status='queued' ORDER BY attempt, position LIMIT 1`)
  )[0];
  const shiftId = crypto.randomUUID();
  await withAppendTx(w.t.app.ctx.pool, (tx) =>
    w.t.app.ctx.store.append(
      [
        {
          streamId: `releasedocs-${t.run_id}`,
          event: {
            type: 'ReleaseDocsPrepTaskDispatched',
            payload: { taskId: t.id, shiftId, agentId: agent.id, workstationId: w.workstationId },
          },
          actor: { kind: 'system' } as never,
          scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' } as never,
        },
      ],
      { tx },
    ),
  );
  return (await q2(`SELECT * FROM shifts WHERE id=$1`, [shiftId]))[0];
}
const prepReport = (shift: any, outcomeId: string, note: string, data: Record<string, unknown> = {}) =>
  withAppendTx(w.t.app.ctx.pool, (tx) =>
    applyReleasePrepReport(
      w.t.app.ctx,
      tx,
      { report: { kind: 'outcome', outcomeId, note, data } } as never,
      shift,
    ),
  );

describe('the Update user guide step', () => {
  const lastPayload = async () => (await cmds()).at(-1)!.payload;
  const stepTag = (c: any) => `${c.payload.step}${c.payload.phase ? `:${c.payload.phase}` : ''}`;
  const guideRows = async () =>
    (
      await q2(
        `SELECT step, phase, state, error, report FROM release_docs_prep_steps WHERE step='guide' ORDER BY phase`,
      )
    ).map((r: any) => [r.phase, r.state, r.error]);
  const change = {
    sources: ['card:TOY-1'],
    title: 'Release prep',
    subjects: [],
    files: ['apps/web/src/pages/Releases.tsx'],
    areas: ['web'],
    routes: [],
    hints: [{ section: '4.28 Releases', score: 3, why: 'heading: releases' }],
  };
  const checked = (changes: unknown[]) => ({
    ok: true,
    state: 'passed',
    files: [],
    notices: [],
    report: { guidePath: 'docs/USER-GUIDE.md', changes },
  });
  const PROPOSAL = {
    edits: [
      { op: 'append', section: '4.28', text: '**Release prep.** Run it first.', sources: ['card:TOY-1'] },
    ],
  };

  it('refuses a run when the guide step is on but Analyse changes is unticked (409 release_docs_prep_requires)', async () => {
    await enable({ analyse: false, guide: true });
    const res = await owner('POST', `${base()}/runs`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('release_docs_prep_requires');
    expect(JSON.stringify(res.body)).toContain(
      'Update user guide needs Analyse changes. Turn it on in the project settings.',
    );
  });

  it('with no writer agent on the workstation the write phase fails the run with the one no-writer message, before any commit', async () => {
    await q(`UPDATE agents SET status='retired' WHERE is_devops`);
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    expect((await lastPayload()).phase).toBe('check');
    await answer(checked([change]));
    expect((await tasks())[0].task.kind).toBe('guide_edits');
    await releasePrepTaskPass(w.t.app.ctx);
    const run = await latest();
    expect(run.status).toBe('failed');
    const write = run.repos[0].steps.find((s: any) => s.step === 'guide' && s.phase === 'write');
    expect(write.state).toBe('failed');
    expect(write.error).toMatch(
      /^Update user guide: no agent on .+ can write the user guide update\. Release prep is written by the DevOps engineer, so it needs the active DevOps agent of that workstation \(not paused\)\. Bring it back \(or turn the step off\), then Retry prep\.$/,
    );
    expect((await tasks())[0].code).toBe('no_writer');
    expect((await cmds()).map(stepTag)).toEqual(['analyse', 'guide:check']);
  });

  it('a repository without a user guide is skipped (not failed) in all three phases, needs no writer, and the run goes on', async () => {
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer({
      ok: true,
      state: 'skipped',
      error: 'skipped: no user guide in this repository',
      files: [],
      notices: [],
      output: { status: 'passed', skipped: 'no user guide' },
    });
    const note = 'skipped: no user guide in this repository';
    expect(await guideRows()).toEqual([
      ['apply', 'skipped', note],
      ['check', 'skipped', note],
      ['write', 'skipped', note],
    ]);
    // no task, no BA task, no agent looked up: the next command is the commit
    expect(await tasks()).toHaveLength(0);
    expect((await q2(`SELECT count(*)::int AS n FROM ba_tasks`))[0].n).toBe(0);
    expect((await cmds()).map(stepTag)).toEqual(['analyse', 'guide:check', 'commit:prepare']);
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    expect((await latest()).status).toBe('passed');
  });

  it('check, then a guide_edits task for the writer, then the accepted proposal goes to apply, then the commit', async () => {
    await hireDevopsEngineer(w);
    await hireDevopsEngineer(w);
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const check = await lastPayload();
    expect([check.step, check.phase]).toEqual(['guide', 'check']);
    expect(check.stepInput).toMatchObject({
      guidePath: 'docs/USER-GUIDE.md',
      coveredSources: [],
      denyList: [],
    });
    expect(check.writer).toBeUndefined();
    await answer(checked([change]));
    const [t] = await tasks();
    expect(t.status).toBe('queued');
    expect(t.task).toMatchObject({
      kind: 'guide_edits',
      guidePath: 'docs/USER-GUIDE.md',
      coveredSources: [],
    });
    expect(t.task.changes[0].hints[0].section).toBe('4.28 Releases');
    // the writer runs as a release prep shift and reports the proposal the runner already checked
    const shift = await dispatchTask();
    const bad = await prepReport(shift, 'prep_done', 'wrote it', { proposal: { edits: 'nope' } });
    expect(bad.accepted).toBe(false);
    expect((await tasks())[0].status).toBe('running');
    const good = await prepReport(shift, 'prep_done', 'wrote it', { proposal: PROPOSAL });
    expect(good.accepted).toBe(true);
    const [done] = await tasks();
    expect(done.status).toBe('done');
    expect(done.result.proposal.edits).toHaveLength(1);
    const apply = await lastPayload();
    expect([apply.step, apply.phase]).toEqual(['guide', 'apply']);
    expect(apply.input.proposal.edits[0].op).toBe('append');
    expect(apply.stepInput.guidePath).toBe('docs/USER-GUIDE.md');
    expect(apply.writer).toBeUndefined();
    await answer({ ok: true, state: 'passed', files: [], notices: [], output: { status: 'passed' } });
    expect((await lastPayload()).step).toBe('commit');
  });

  it('a guide check with nothing new skips the write phase (no task) and apply gets no proposal', async () => {
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(checked([]));
    expect(await tasks()).toHaveLength(0);
    expect(await guideRows()).toEqual([
      ['apply', 'running', null],
      ['check', 'passed', null],
      ['write', 'skipped', 'no new changes'],
    ]);
    const apply = await lastPayload();
    expect([apply.step, apply.phase, apply.input]).toEqual(['guide', 'apply', {}]);
  });

  it('stores the apply output, shows it in the run view, and hands its sources to the next run as coveredSources', async () => {
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(checked([]));
    const output = {
      status: 'passed',
      changed: [{ section: '4.2 Cards', sources: ['card:TOY-1'] }],
      covered: [{ source: 'merge:' + 'c'.repeat(40), section: '4.3 Releases' }],
    };
    await answer({ ok: true, state: 'passed', files: ['docs/G.md'], notices: [], output });
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    const first = await latest();
    expect(first.status).toBe('passed');
    const apply = first.repos[0].steps.find((s: any) => s.step === 'guide' && s.phase === 'apply');
    expect(apply.output).toMatchObject({ status: 'passed', changed: [{ section: '4.2 Cards' }] });

    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const next = await lastPayload();
    expect([next.step, next.phase]).toEqual(['guide', 'check']);
    expect(next.stepInput.coveredSources).toEqual(['card:TOY-1', 'merge:' + 'c'.repeat(40)]);
  });

  it('a workstation without the writer-tasks capability fails the step before its first phase with a newer-runner message', async () => {
    await q(`UPDATE workstation_capabilities SET capabilities=$2 WHERE workstation_id=$1`, [
      w.workstationId,
      [RELEASE_DOCS_PREP_CAPABILITY, RELEASE_SHIP_CAPABILITY],
    ]);
    await enable({ guide: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    const run = await latest();
    expect(run.status).toBe('failed');
    const row = run.repos[0].steps.find((s: any) => s.step === 'guide');
    expect(row.error).toBe(
      'Update user guide needs a newer Guildwise app on the computer that has toy. Update the Guildwise app and retry prep.',
    );
    expect((await cmds()).map(stepTag)).toEqual(['analyse']);
  });
});

describe('the ship gate', () => {
  it('off: the approval starts the ship as before', async () => {
    const res = await approveShip();
    expect(res.status).toBe(200);
    expect((await q2(`SELECT 1 FROM runner_commands WHERE type='release.ship'`)).length).toBe(1);
  });

  it('on with no run: the approval is refused naming release prep and rolled back', async () => {
    await enable();
    const approved = await events('ReleaseApproved');
    const res = await approveShip();
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('release_docs_prep_required');
    expect(JSON.stringify(res.body)).toContain('Release prep (docs and videos)');
    expect(JSON.stringify(res.body)).toContain('tab=prep');
    expect(await events('ReleaseApproved')).toBe(approved);
    expect((await q2(`SELECT 1 FROM runner_commands WHERE type='release.ship'`)).length).toBe(0);
    expect((await q2(`SELECT state FROM release_proposals`))[0].state).toBe('proposed');
  });

  it('on with a running or failed run: refused', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    expect((await approveShip()).status).toBe(409);
    await answer({ ok: false, state: 'failed', error: 'boom', files: [], notices: [] });
    const res = await approveShip();
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Retry or Skip');
  });

  it('on with a passed run whose commit is in the facts: the ship starts', async () => {
    await enable();
    await runToPassed(PREP);
    const res = await approveShip();
    expect(res.status).toBe(200);
    expect((await q2(`SELECT 1 FROM runner_commands WHERE type='release.ship'`)).length).toBe(1);
  });

  it('on with a passed run whose commit is not in the facts yet: refused with a Refresh hint', async () => {
    await enable();
    await runToPassed('f'.repeat(40));
    const res = await approveShip();
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Refresh');
  });

  it('on with a passed run that committed nothing: the ship starts', async () => {
    await enable();
    await runToPassed();
    expect((await approveShip()).status).toBe(200);
  });

  it('Analyse changes unticked while Write changelog is on: the run is refused', async () => {
    await enable({ analyse: false, changelog: true });
    const res = await owner('POST', `${base()}/runs`);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe('release_docs_prep_requires');
    expect(await cmds()).toHaveLength(0);
  });

  it('on with Analyse changes unticked: a passed run does not need a recorded base tag', async () => {
    await enable({ analyse: false });
    expect((await owner('POST', `${base()}/runs`)).status).toBeLessThan(300);
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    expect((await latest()).status).toBe('passed');
    expect((await approveShip()).status).toBe(200);
  });

  it('on and skipped: the ship starts exactly as today', async () => {
    await enable();
    await owner('POST', `${base()}/skip`);
    expect((await approveShip()).status).toBe(200);
  });

  async function publishNow() {
    await q(
      `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, merge_sha, pr_url, published_at, created_at, updated_at)
       SELECT gen_random_uuid(), org_id, id, $2, '1.3.0', 'v1.3.0', current_date, '{}'::jsonb, 'published', $3, 'https://github.com/o/r/pull/3', now(), now(), now()
         FROM projects WHERE id=$1`,
      [w.projectId, w.repoId, 'c'.repeat(40)],
    );
  }

  it('after a published ship, an earlier passed run is no run: the overview does not read passed, Skip is accepted', async () => {
    await enable();
    await runToPassed();
    await publishNow();
    const overview = (await owner('GET', `/api/release-docs-prep`)).body as any[];
    const mine = overview.find((o) => o.projectId === w.projectId);
    expect(mine.state).toBe('not_run');
    expect(mine.run).toBeNull();
    expect(await latest()).toBeFalsy();
    expect((await approveShip()).status).toBe(409);
    expect((await owner('POST', `${base()}/skip`)).status).toBe(204);
    expect((await latest()).status).toBe('skipped');
    expect((await approveShip()).status).toBe(200);
  });

  it('after a published ship, an earlier skipped run can be skipped again for the next release', async () => {
    await enable();
    await owner('POST', `${base()}/skip`);
    await publishNow();
    expect((await approveShip()).status).toBe(409);
    expect((await owner('POST', `${base()}/skip`)).status).toBe(204);
    expect((await approveShip()).status).toBe(200);
  });

  it('adds the gate to the proposal view only when the switch is on', async () => {
    await approveShip(); // switch off: the ship starts and the proposal exists
    const proposal = (await q2(`SELECT * FROM release_proposals`))[0];
    expect(await releaseDocsPrepViewFor(w.t.app.ctx.pool, proposal)).toBeUndefined();
    await enable();
    const view = await releaseDocsPrepViewFor(w.t.app.ctx.pool, proposal);
    expect(view?.blocked).toBe(true);
    expect(view?.message).toContain('Release prep (docs and videos)');
    expect(view?.link).toContain(`release-docs-prep-${w.projectId}`);
  });
});

describe('Generate videos step', () => {
  const plan = (videos: unknown[], needsAuthoring: unknown[] = []) => ({
    ok: true,
    state: 'passed',
    files: [],
    notices: [],
    report: {
      harness: true,
      rule: 'rule',
      voice: 'Kokoro af_heart',
      videos,
      shared: [],
      unmapped: [],
      ignoredCount: 0,
      needsAuthoring,
    },
  });
  const regen = {
    slug: 'backlog',
    action: 'regenerate',
    reasons: ['screen Backlog changed: x'],
    state: 'pending',
  };
  const tag = (c: any) => `${c.payload.step}${c.payload.phase ? `:${c.payload.phase}` : ''}`;
  const stepRows = () =>
    q2(`SELECT step, phase, state, error, report FROM release_docs_prep_steps ORDER BY step, phase`);

  it('is off by default even with prep on', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    expect((await latest()).steps).toEqual(['analyse', 'commit']);
  });

  it('runs plan, skips author with nothing new, hands the plan to render, then commits; the report is shown', async () => {
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(plan([regen]));
    const render = await cmds();
    expect(render.map(tag)).toEqual(['analyse', 'videos:plan', 'videos:render']);
    const input = render[2].payload.input;
    expect(input.authored).toEqual([]);
    expect(input.plan.videos[0].slug).toBe('backlog');
    const author = (await stepRows()).find((r: any) => r.phase === 'author');
    expect(author.state).toBe('skipped');
    expect(author.error).toBe('no new videos');
    await answer({
      ok: true,
      state: 'passed',
      files: ['media/videos/backlog.webm'],
      notices: [],
      report: { harness: true, videos: [{ ...regen, state: 'rendered' }] },
    });
    expect((await cmds()).map(tag).slice(3)).toEqual(['commit:prepare']);
    const run = await latest();
    const steps = run.repos[0].steps;
    expect(steps.map((s: any) => `${s.step}:${s.phase}`)).toEqual([
      'analyse:',
      'videos:plan',
      'videos:author',
      'videos:render',
      'commit:prepare',
      'commit:push',
    ]);
    expect(steps.find((s: any) => s.phase === 'render').report.videos[0].state).toBe('rendered');
  });

  it("skips author and render in a repo with no harness ('skipped: no videos') and still commits", async () => {
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer({
      ok: true,
      state: 'skipped',
      error: 'skipped: no videos',
      files: [],
      notices: [],
      report: { harness: false },
    });
    expect((await cmds()).map(tag)).toEqual(['analyse', 'videos:plan', 'commit:prepare']);
    const rows = (await stepRows()).filter((r: any) => r.step === 'videos');
    expect(rows.map((r: any) => [r.phase, r.state, r.error])).toEqual([
      ['author', 'skipped', 'skipped: no videos'],
      ['plan', 'skipped', 'skipped: no videos'],
      ['render', 'skipped', 'skipped: no videos'],
    ]);
  });

  it("fails the run on 'voice unavailable': no render, no commit, ship stays blocked", async () => {
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer({
      ok: true,
      state: 'failed',
      error: 'voice unavailable: Kokoro af_heart is not installed on ws',
      files: [],
      notices: [],
    });
    expect((await cmds()).map(tag)).toEqual(['analyse', 'videos:plan']);
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('voice unavailable');
    expect((await approveShip()).status).toBe(409);
  });

  const created = {
    slug: 'forms',
    action: 'create',
    reasons: ['new screen Forms (GWP-200)'],
    state: 'pending',
  };
  const newForms = () =>
    plan(
      [created],
      [
        {
          slug: 'forms',
          title: 'Forms',
          pages: ['apps/web/src/pages/Forms.tsx'],
          reasons: ['new screen Forms (GWP-200)'],
        },
      ],
    );
  const SHA = 'c'.repeat(40);
  const renderFailed = () =>
    answer({
      ok: true,
      state: 'failed',
      error: '1 video(s) failed: forms: locator not found',
      files: [],
      notices: [],
      report: {
        harness: true,
        videos: [{ ...created, state: 'failed', error: 'locator not found\nat forms.spec.ts:12' }],
      },
    });

  it('queues one release prep task per new video and waits for it (no render yet)', async () => {
    await hireDevopsEngineer(w);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    expect((await cmds()).map(tag)).toEqual(['analyse', 'videos:plan']);
    const author = (await stepRows()).find((r: any) => r.phase === 'author');
    expect(author.state).toBe('running');
    const [t] = await tasks();
    expect(t.status).toBe('queued');
    expect(t.task).toEqual({
      kind: 'new_video',
      slug: 'forms',
      title: 'Forms',
      pages: ['apps/web/src/pages/Forms.tsx'],
      cards: ['GWP-200'],
    });
    expect((await latest()).status).toBe('running');
  });

  it('with no DevOps agent on the workstation the author phase fails naming the video', async () => {
    await q(`UPDATE agents SET status='retired' WHERE is_devops AND workstation_id=$1`, [w.workstationId]);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    await releasePrepTaskPass(w.t.app.ctx);
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('Generate videos: no agent on');
    expect(run.failed.error).toContain('can write the forms video.');
    expect((await cmds()).map(tag)).toEqual(['analyse', 'videos:plan']);
  });

  it('an authored script is rendered and its video added, then committed', async () => {
    await hireDevopsEngineer(w);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    const shift = await dispatchTask();
    expect(shift.kind).toBe('release_prep');
    expect((await tasks())[0].status).toBe('running');
    expect(
      await prepReport(shift, 'prep_done', 'wrote forms', {
        commit: SHA,
        files: ['e2e/video/forms.spec.ts'],
      }),
    ).toEqual({
      accepted: true,
    });
    const author = (await stepRows()).find((r: any) => r.phase === 'author');
    expect([author.state, author.report.authored]).toEqual(['passed', ['forms']]);
    const list = await cmds();
    expect(list.map(tag)).toEqual(['analyse', 'videos:plan', 'videos:render']);
    expect(list[2].payload.input.authored).toEqual(['forms']);
    await answer({
      ok: true,
      state: 'passed',
      files: ['media/videos/forms.webm', 'media/videos/forms.mp4', 'e2e/video/renders.json'],
      notices: [],
      report: { harness: true, videos: [{ ...created, state: 'rendered' }] },
    });
    expect((await cmds()).map(tag).slice(3)).toEqual(['commit:prepare']);
  });

  it('a refused or failed script fails the step naming the video', async () => {
    await hireDevopsEngineer(w);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    const shift = await dispatchTask();
    await prepReport(shift, 'prep_failed', 'changed files outside the task: apps/server/x.ts');
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain(
      'forms: could not write the video script: changed files outside the task',
    );
  });

  it('a failed render of a new video gets one repair round; a second failure fails naming the video', async () => {
    await hireDevopsEngineer(w);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    await prepReport(await dispatchTask(), 'prep_done', 'wrote forms', { commit: SHA });
    await renderFailed();
    // not failed: author and render run again, the repair task carries the render error
    expect((await latest()).status).toBe('running');
    const repair = (await tasks()).find((t: any) => t.attempt === 1);
    expect(repair.status).toBe('queued');
    expect(repair.task.repairOf.error).toContain('locator not found');
    await prepReport(await dispatchTask(), 'prep_done', 'fixed the locator', { commit: SHA });
    const list = await cmds();
    expect(list.map(tag)).toEqual(['analyse', 'videos:plan', 'videos:render', 'videos:render']);
    expect(list[3].payload.input.authored).toEqual(['forms']);
    await renderFailed();
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('forms: locator not found');
    expect((await tasks()).filter((t: any) => t.attempt === 1)).toHaveLength(1);
    expect((await cmds()).map(tag)).not.toContain('commit:prepare');
  });

  it('a failed render of an existing video gets no repair round', async () => {
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(plan([regen]));
    await answer({
      ok: true,
      state: 'failed',
      error: '1 video(s) failed: backlog: x',
      files: [],
      notices: [],
      report: { harness: true, videos: [{ ...regen, state: 'failed', error: 'x' }] },
    });
    expect((await latest()).status).toBe('failed');
    expect(await tasks()).toHaveLength(0);
  });

  it('a shift that ends without a report is tried again once, then the task fails', async () => {
    await hireDevopsEngineer(w);
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(newForms());
    const end = (s: any) =>
      withAppendTx(w.t.app.ctx.pool, async (tx) => endReleasePrepShift(w.t.app.ctx, tx, s, 'no_report'));
    await end(await dispatchTask());
    expect((await tasks())[0].status).toBe('queued');
    expect((await latest()).status).toBe('running');
    await end(await dispatchTask());
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('forms: could not write the video script: the agent ended without');
  });

  it('stores a failed render report naming the video and its error', async () => {
    await enable({ videos: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await answer(plan([regen]));
    await answer({
      ok: true,
      state: 'failed',
      error: '1 video(s) failed: backlog: selector not found',
      files: [],
      notices: [],
      report: { harness: true, videos: [{ ...regen, state: 'failed', error: 'selector not found\nstack' }] },
    });
    const run = await latest();
    expect(run.status).toBe('failed');
    expect(run.failed.error).toContain('backlog: selector not found');
    const r = run.repos[0].steps.find((s: any) => s.phase === 'render');
    expect(r.report.videos[0].error).toContain('selector not found');
    expect((await cmds()).map(tag)).not.toContain('commit:prepare');
  });
});

describe('the run label and key follow the repositories release branch', () => {
  const runs = () => q2(`SELECT release_branch, status FROM release_docs_prep_runs ORDER BY started_at`);
  /** Project on main, its one repository on release/1.5.0 (the card's setup). */
  const mainProject = async () => {
    await q(`UPDATE projects SET working_branch='main' WHERE id=$1`, [w.projectId]);
    await q(`UPDATE project_repos SET working_branch='release/1.5.0' WHERE id=$1`, [w.repoId]);
  };

  it('helper: shared branch, project branch, first repo branch, different branches', () => {
    expect(docsPrepReleaseBranch('main', [{ branch: 'release/1' }, { branch: 'release/1' }])).toBe(
      'release/1',
    );
    expect(docsPrepReleaseBranch('release/9', [])).toBe('release/9');
    expect(docsPrepReleaseBranch(null, [{ branch: 'a' }, { branch: 'b' }])).toBe('a');
    expect(docsPrepReleaseBranch('main', [{ branch: 'a' }, { branch: 'b' }])).toBe('main');
    expect(docsPrepReleaseBranch(null, [])).toBeNull();
  });

  it('project on main, repo on release/1.5.0: the run, latest view and overview use release/1.5.0', async () => {
    await mainProject();
    await enable();
    expect((await owner('POST', `${base()}/runs`)).status).toBe(202);
    expect((await runs())[0].release_branch).toBe('release/1.5.0');
    expect((await latest()).releaseBranch).toBe('release/1.5.0');
    const mine = ((await owner('GET', `/api/release-docs-prep`)).body as any[]).find(
      (o) => o.projectId === w.projectId,
    );
    expect(mine.releaseBranch).toBe('release/1.5.0');
    expect(mine.state).toBe('running');
  });

  it('no repo override: the project working branch (unchanged)', async () => {
    await enable();
    await owner('POST', `${base()}/runs`);
    expect((await runs())[0].release_branch).toBe('release/1.5.0');
  });

  it('a second start is a duplicate of release/1.5.0; an older (project, main) run neither blocks nor changes', async () => {
    await mainProject();
    await enable();
    await q(
      `INSERT INTO release_docs_prep_runs (id, org_id, project_id, release_branch, status, trigger, started_at, updated_at)
       SELECT gen_random_uuid(), org_id, id, 'main', 'running', 'manual', now() - interval '1 day', now() - interval '1 day'
         FROM projects WHERE id=$1`,
      [w.projectId],
    );
    const before = (await runs()).length;
    expect((await owner('POST', `${base()}/runs`)).status).toBe(202);
    const again = await owner('POST', `${base()}/runs`);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('release/1.5.0');
    const all = await runs();
    expect(all.length).toBe(before + 1);
    expect(
      all.filter((r: any) => r.release_branch === 'main').every((r: any) => r.status === 'running'),
    ).toBe(true);
  });

  it('repositories on different branches: the run is keyed by the project branch and a second start is a duplicate of it', async () => {
    await mainProject();
    const second = randomUUID();
    await q(
      `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, main_branch, working_branch)
       VALUES ($1,$2,'zother','git@github.com:acme/zother.git','github.com/acme/zother','main','release/2.0.0')`,
      [second, w.projectId],
    );
    try {
      await markOnline(w.t, w.workstationId, { repoIds: [w.repoId, second] });
      await enable();
      expect((await owner('POST', `${base()}/runs`)).status).toBe(202);
      const analyse = await cmds();
      expect(analyse.map((c: any) => c.payload.repoId).sort()).toEqual([w.repoId, second].sort());
      expect((await runs()).map((r: any) => r.release_branch)).toEqual(['main']);
      expect((await latest()).releaseBranch).toBe('main');
      const again = await owner('POST', `${base()}/runs`);
      expect(again.status).toBe(409);
      expect(JSON.stringify(again.body)).toContain('main');
      expect((await runs()).length).toBe(1);
    } finally {
      await q(`TRUNCATE release_docs_prep_runs CASCADE`);
      await q(`UPDATE project_repos SET removed_at=now() WHERE id=$1`, [second]);
    }
  });

  it('retry, skip and result handling find the same run', async () => {
    await mainProject();
    await enable();
    await owner('POST', `${base()}/runs`);
    await answer({ ok: false, state: 'failed', error: 'boom', files: [], notices: [] });
    const failed = await latest();
    expect(failed.status).toBe('failed');
    expect((await owner('POST', `${base()}/runs/${failed.id}/retry`)).status).toBe(202);
    await answer({ ok: false, state: 'failed', error: 'again', files: [], notices: [] });
    expect((await owner('POST', `${base()}/skip`)).status).toBe(204);
    expect((await latest()).status).toBe('skipped');
    expect((await runs()).every((r: any) => r.release_branch === 'release/1.5.0')).toBe(true);
  });

  it('the ship gate sees a passed run stored under release/1.5.0', async () => {
    await mainProject();
    await enable();
    expect((await approveShip()).status).toBe(409);
    await runToPassed(PREP);
    expect((await approveShip()).status).toBe(200);
  });
});

describe("the step 'Regenerate assistant knowledge'", () => {
  const tag = (c: any) => `${c.payload.step}${c.payload.phase ? `:${c.payload.phase}` : ''}`;
  const setting = async () =>
    (await ok<any>(owner('GET', `${base()}/settings`))).steps.find((x: any) => x.id === 'assistant-pack');
  const packRow = async () =>
    (
      await q2(
        `SELECT state, error FROM release_docs_prep_steps WHERE run_id=(SELECT id FROM release_docs_prep_runs LIMIT 1) AND step='assistant-pack'`,
      )
    )[0];
  /** The Help step finds no Help articles: its check is skipped, so are its later phases, and no writer is needed. */
  const noHelp = () =>
    answer({ ok: true, state: 'skipped', error: 'skipped: no Help articles', files: [], notices: [] });
  const withPackCapability = () =>
    q(
      `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text[] WHERE workstation_id=$1`,
      [w.workstationId, [RELEASE_DOCS_PREP_ASSISTANT_PACK_CAPABILITY]],
    );

  it('is listed after the Help articles, needs them, and follows their tick in settings saved before it existed', async () => {
    expect(await setting()).toMatchObject({ enabled: true, requires: ['help'] });
    // a project that unticked the Help articles before this step existed: its run is not refused for a missing step
    const saved = (steps: Record<string, boolean>) =>
      q(`UPDATE projects SET release_docs_prep=$2::jsonb WHERE id=$1`, [
        w.projectId,
        JSON.stringify({ enabled: true, steps }),
      ]);
    await saved({ analyse: true, changelog: false, guide: false, help: false, videos: false, commit: true });
    expect((await setting()).enabled).toBe(false);
    await saved({ analyse: true, changelog: false, guide: false, help: true, videos: false, commit: true });
    expect((await setting()).enabled).toBe(true);
    // a save that names it sets it; one that ticks only the Help articles keeps a saved untick
    await enable({ help: true, 'assistant-pack': false });
    expect((await setting()).enabled).toBe(false);
    await enable({ help: true });
    expect((await setting()).enabled).toBe(false);
    await enable({ help: true, 'assistant-pack': true });
    expect((await setting()).enabled).toBe(true);
    // one that unticks only the Help articles takes it along, so the run is not refused for a missing requirement
    await enable({ help: false });
    expect((await setting()).enabled).toBe(false);
    await owner('PUT', `${base()}/settings`, { enabled: false, steps: {} }); // names neither: keeps the saved tick
    expect((await setting()).enabled).toBe(false);
  });

  it('runs on the runner after the Help articles and its files are committed like any content step', async () => {
    await withPackCapability();
    await enable({ help: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await noHelp();
    expect((await cmds()).map(tag)).toEqual(['analyse', 'help:check', 'assistant-pack']);
    await answer({
      ok: true,
      state: 'passed',
      files: ['apps/server/src/assistant/pack/topics/desk.md'],
      notices: [],
    });
    expect(await packRow()).toEqual({ state: 'passed', error: null });
    expect((await cmds()).map(tag)).toEqual(['analyse', 'help:check', 'assistant-pack', 'commit:prepare']);
  });

  it('is skipped, not failed, on a runner from before the step, and the run goes on', async () => {
    await enable({ help: true });
    await owner('POST', `${base()}/runs`);
    await answer(passedAnalyse);
    await noHelp();
    expect(await packRow()).toEqual({ state: 'skipped', error: 'skipped: needs a newer runner' });
    expect((await cmds()).map(tag)).toEqual(['analyse', 'help:check', 'commit:prepare']);
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    await answer({ ok: true, state: 'passed', files: [], notices: [] });
    expect((await latest()).status).toBe('passed');
  });
});
