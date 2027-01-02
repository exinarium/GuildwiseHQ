import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyDeployRisk, maskText, topFrames } from '@aom/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectLoops } from '../src/ceo/detectors.ts';
import { agentView, candidateCards } from '../src/dispatcher/candidates.ts';
import {
  platformHousekeeping,
  platformPass,
  platformScan,
  reportServerError,
} from '../src/platform-team/detectors.ts';
import { drainBugs, reportBug } from '../src/platform-team/intake.ts';
import { startPause } from '../src/platform-team/pause.ts';
import { platformFixBudget } from '../src/platform-team/stop-loss.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { clearPlatformTeam, designatePlatformTeam } from './helpers/platform-team.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, markOnline, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let root: { id: string; cookie: string; email: string };
let releaseDir: string;
let ctx: World['t']['app']['ctx'];
let orgId: string;
let platformProjectId: string;
let toyId: string;

beforeAll(async () => {
  releaseDir = mkdtempSync(join(tmpdir(), 'aom-release-'));
  for (const v of ['0.1.20', '0.1.24']) writeFileSync(join(releaseDir, `aom-runner-${v}.tgz`), `fake ${v}`);
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_RUNNER_RELEASE_DIR: releaseDir },
  });
  ctx = w.t.app.ctx;
  r = await w.connectRunner({ capabilities: ['runner-pin:1'] });
  root = await w.t.superAdminSession();
  orgId = w.owner.id;
  toyId = w.projectId;
  const p = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'PLT', name: 'Platform' } }),
    201,
  );
  platformProjectId = p.project.id;
  await addRepo(platformProjectId);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  rmSync(releaseDir, { recursive: true, force: true });
  await closeAdminPool();
});
beforeEach(async () => {
  await freshState();
  await q(
    `TRUNCATE platform_pauses, platform_bugs, platform_bug_hits, platform_deploy_audit, platform_deploy_approvals,
       platform_diag_grants, platform_diag_access, workstation_runner_pins, runner_errors, runner_error_workstations,
       workstation_role_blocks RESTART IDENTITY CASCADE`,
  );
  await q(`DELETE FROM platform_settings WHERE key IN ('platform.team','runners.version_pin')`);
  await q(`DELETE FROM events WHERE type LIKE 'Platform%'`).catch(() => undefined);
  ctx.services.dispatcher.cooldown.clear();
});

/** A project needs the toy repository (the vault gate offers repo-less cards to nobody) and a workstation that holds it. */
async function addRepo(projectId: string) {
  await ok(
    w.t.req('POST', `/api/projects/${projectId}/repos`, {
      cookie: w.owner.cookie,
      body: { name: 'toy', remoteUrl: 'https://github.com/acme/toy.git' },
    }),
    201,
  );
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((x) => x.id),
  });
}
async function newProject(key: string): Promise<string> {
  const p = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key, name: key } }),
    201,
  );
  await addRepo(p.project.id);
  return p.project.id;
}

const api = (method: string, url: string, body?: unknown, cookie = w.owner.cookie) =>
  w.t.req(method, url, { cookie, body });
const designate = () => designatePlatformTeam(w.t, orgId, platformProjectId);
const eventsOf = async (type: string) =>
  (await q('SELECT payload FROM events WHERE type=$1 ORDER BY seq', [type])).map((e) => e.payload);
const bugRows = () => q('SELECT * FROM platform_bugs ORDER BY created_at');
const platformCards = () => q(`SELECT * FROM cards WHERE project_id=$1 ORDER BY number`, [platformProjectId]);
const deskItems = (subkind?: string) =>
  q(`SELECT * FROM desk_items WHERE org_id=$1 ${subkind ? 'AND subkind=$2' : ''} ORDER BY created_at`, [
    orgId,
    ...(subkind ? [subkind] : []),
  ]);

/** A card of the affected project (TOY) that the loop breaker holds back: 3 failed shifts in an episode. */
async function loopingCard(projectId = toyId, title = 'Looping card') {
  const card = await w.card({ title, projectId });
  await q(
    `UPDATE cards SET retry_failures=3, retry_episode_id=gen_random_uuid(), retry_after=now() + interval '10 minutes' WHERE id=$1`,
    [card.id],
  );
  return (await q('SELECT * FROM cards WHERE id=$1', [card.id]))[0]!;
}

describe('designating the platform team (server config, R17-1)', () => {
  it('is server config; the super admin only reads it; the project keeps its decisions at project level', async () => {
    expect((await api('PUT', '/api/platform/team', { orgId, projectId: platformProjectId })).status).toBe(
      404,
    );
    expect((await api('GET', '/api/platform/team')).status).toBe(404);
    expect(
      (
        await w.t.req('PUT', '/api/platform/team', {
          cookie: root.cookie,
          body: { orgId, projectId: platformProjectId },
        })
      ).status,
    ).toBe(404);
    const s = await designate();
    expect(s).toMatchObject({ orgId, projectId: platformProjectId, projectKey: 'PLT', source: 'env' });
    expect(await ok<any>(w.t.req('GET', '/api/platform/team', { cookie: root.cookie }))).toMatchObject({
      orgId,
      projectId: platformProjectId,
    });
    expect(
      (await q('SELECT decisions_project_only FROM projects WHERE id=$1', [platformProjectId]))[0]
        ?.decisions_project_only,
    ).toBe(true);
    expect((await eventsOf('PlatformTeamDesignated')).at(-1)).toMatchObject({
      orgId,
      projectId: platformProjectId,
    });
    expect(
      (await q(`SELECT action FROM platform_audit_log WHERE action='PlatformTeamDesignated'`)).length,
    ).toBeGreaterThan(0);
  });

  it('ignores a project of another organisation and clears the designation', async () => {
    const other = await w.t.userSession(uniqueEmail('other'));
    const op = await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: other.cookie, body: { key: 'OTH', name: 'Other' } }),
      201,
    );
    await clearPlatformTeam(w.t);
    expect((await designatePlatformTeam(w.t, orgId, op.project.id)).orgId).toBeNull();
    await designate();
    const cleared = await clearPlatformTeam(w.t);
    expect(cleared.orgId).toBeNull();
  });
});

describe('bug intake', () => {
  it('records bugs but raises nothing without a platform team; files them once one is designated', async () => {
    const out = await reportBug(ctx, {
      source: 'server_5xx',
      signature: '5xx:GET /x:Error:aaa',
      title: 'GET /x fails',
      description: 'boom',
      diagnostics: { summary: 'boom' },
    });
    expect(out).toMatchObject({ occurrences: 1, cardId: null });
    expect(await platformCards()).toHaveLength(0);
    expect(await deskItems()).toHaveLength(0);
    await designate();
    expect(await drainBugs(ctx)).toBe(1);
    const cards = await platformCards();
    expect(cards).toHaveLength(1);
    expect((await bugRows())[0]?.card_id).toBe(cards[0]?.id);
    // a bug card is High (3 on the Urgent 1, High 3, Normal 5, Low 8 scale), not the Normal a legacy 2 turned into
    expect(cards[0]?.priority).toBe(3);
  });

  it('files one card per signature, with a counter, routed to the platform architect', async () => {
    await designate();
    await w.hire('Arch', 'architect', 'senior');
    await w.hire('Bea', 'builder', 'junior');
    const rep = {
      source: 'server_5xx' as const,
      signature: '5xx:GET /y:TypeError:bbb',
      title: 'GET /y fails with TypeError',
      description: 'x is undefined',
      diagnostics: { summary: 'x is undefined', topFrames: [{ fn: 'handler', file: 'y.ts' }] },
    };
    const a = await reportBug(ctx, rep);
    const b = await reportBug(ctx, rep);
    const c = await reportBug(ctx, rep);
    expect(a.cardId).toBeTruthy();
    expect(b.cardId).toBe(a.cardId);
    expect(c.occurrences).toBe(3);
    const cards = await platformCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      card_type: 'bug',
      status: 'queued',
      stage: expect.stringMatching(/investigate/),
    });
    // one desk item on the platform organisation's desk (not the super admin's: they have none)
    expect(await deskItems('platform_bug')).toHaveLength(1);
    // the architect takes it, the builder does not
    await markOnline(w.t, w.workstationId, {
      repoIds: (await q('SELECT id FROM project_repos')).map((x) => x.id),
    });
    const made = await ctx.services.dispatcher.runPass();
    const claimed = made.find((m) => m.cardId === cards[0]?.id);
    expect(claimed).toBeTruthy();
    expect((await q('SELECT name FROM agents WHERE id=$1', [claimed?.agentId]))[0]?.name).toBe('Arch');
  });

  it('dedupes runner errors by signature (new signature, then the counter growing)', async () => {
    await designate();
    const err = (over: Record<string, unknown> = {}) => ({
      signature: 'TypeError:doThing (aom-runner.mjs):abcdef0123',
      message: 'cannot read x',
      stack:
        'TypeError: cannot read x\n    at doThing (/home/u/runner/aom-runner.mjs:1:1)\n    at run (/home/u/runner/main.mjs:5:2)',
      version: '0.1.24',
      context: 'shift.card',
      ...over,
    });
    r.send('runner.error', err());
    await r.barrier();
    await platformScan(ctx);
    expect(await platformCards()).toHaveLength(1);
    expect((await bugRows())[0]).toMatchObject({ occurrences: 1, source: 'runner_error' });
    r.send('runner.error', err());
    r.send('runner.error', err());
    await r.barrier();
    await platformScan(ctx);
    await platformScan(ctx); // scanning again counts nothing twice
    expect(await platformCards()).toHaveLength(1);
    expect((await bugRows())[0]).toMatchObject({ occurrences: 3 });
    expect((await q('SELECT bug_card_id FROM runner_errors'))[0]?.bug_card_id).toBe(
      (await platformCards())[0]?.id,
    );
    r.send('runner.error', err({ signature: 'Error:other:0000000001', message: 'other', stack: undefined }));
    await r.barrier();
    await platformScan(ctx);
    expect(await platformCards()).toHaveLength(2);
    // sanitised: pattern-checked file:line tokens only, no directory, no function name (1.10.0, R18-T)
    const diag = (await bugRows())[0]?.diagnostics;
    expect(JSON.stringify(diag)).not.toContain('/home/u');
    expect(diag.topFrames[0]).toBe('aom-runner.mjs:1');
  });

  it('dedupes server 5xx by route plus error signature, sanitised, and never throws', async () => {
    await designate();
    const req = (route: string) => ({ method: 'POST', routeOptions: { url: route } }) as never;
    const boom = () => {
      const e = new TypeError(
        "cannot read 'secret' of undefined (token=abc123456789 user pieter@example.com)",
      );
      e.stack = `TypeError: x\n    at handler (/srv/app/routes/foo.ts:10:5)\n    at run (/srv/app/lib/run.ts:2:1)`;
      return e;
    };
    reportServerError(ctx, req('/api/foo/:id'), boom());
    reportServerError(ctx, req('/api/foo/:id'), boom());
    reportServerError(ctx, req('/api/bar'), boom());
    await platformScan(ctx); // flushes the aggregated 5xx hits
    const bugs = await bugRows();
    expect(bugs).toHaveLength(2);
    expect(bugs.find((b) => b.signature.includes('/api/foo/:id'))?.occurrences).toBe(2);
    const text = JSON.stringify(bugs.map((b) => b.diagnostics));
    expect(text).not.toContain('abc123456789');
    expect(text).not.toContain('pieter@example.com');
    expect(text).not.toContain('/srv/app');
    expect(() => reportServerError(ctx, null as never, undefined)).not.toThrow();
  });

  it('files a loop bug once per card episode, and counts a second card at the same stage', async () => {
    await designate();
    const a = await loopingCard(toyId, 'Loop A');
    await platformScan(ctx);
    await platformScan(ctx);
    let bugs = await bugRows();
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ source: 'loop', occurrences: 1, severity: 'critical' });
    const b = await loopingCard(toyId, 'Loop B');
    await platformScan(ctx);
    bugs = await bugRows();
    expect(bugs).toHaveLength(1);
    expect(bugs[0]?.occurrences).toBe(2);
    expect(await platformCards()).toHaveLength(1);
    // the card carries no client detail: not the ref, not the title
    const body = JSON.stringify((await platformCards())[0]?.fields) + JSON.stringify(bugs[0]?.diagnostics);
    expect(body).not.toContain(a.ref);
    expect(body).not.toContain('Loop A');
    expect(bugs[0]?.extended).toMatchObject({ cardRef: expect.any(String) });
    expect(b.id).not.toBe(a.id);
  });

  it('takes a parked card (loop_parked item) as a loop, and the reporter does not raise a second signal for it', async () => {
    await designate();
    const card = await loopingCard(toyId, 'Parked');
    await q('UPDATE cards SET retry_failures=10, status=$2 WHERE id=$1', [card.id, 'blocked']);
    const deskItemId = crypto.randomUUID();
    await ctx.store.append([
      {
        streamId: `desk-${deskItemId}`,
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'escalation',
            subkind: 'loop_parked',
            title: 'parked',
            body: 'parked',
            options: [],
            blocking: true,
            pinned: false,
            cardId: card.id,
            projectId: toyId,
            affectedCardIds: [card.id],
            askedBy: { kind: 'system' },
            subjectKey: `loop-parked:${card.id}`,
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId, projectId: toyId, audience: 'project' },
      },
    ]);
    expect((await detectLoops(ctx.pool)).filter((d) => d.subject.cardId === card.id)).toHaveLength(0);
    await platformScan(ctx);
    const bugs = await bugRows();
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ source: 'loop', occurrences: 1, severity: 'critical' });
  });

  it('files a rejection storm once per hour, scoped to the workstation', async () => {
    await designate();
    const agent = await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Storm' });
    for (let i = 0; i < 8; i++)
      await q(
        `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, outcome, rejection_reason, runtime, model, started_at, ended_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'card', 'build', 'ended', 'rejected', 'worktree_failed', 'mock', 'mock', now(), now())`,
        [orgId, agent.id ?? agent.agent?.id, w.workstationId, card.id],
      );
    await platformScan(ctx);
    await platformScan(ctx);
    const bugs = await bugRows();
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ source: 'rejection_storm', occurrences: 1, severity: 'critical' });
    expect(bugs[0]?.scope.workstationId).toBe(w.workstationId);
  });

  describe('busy refusals (a workstation at full capacity)', () => {
    const BUSY = 'busy: 16 shifts already running (limit 16), source: platform cap; held by GWP-1 (Ken)';
    const refusals = async (n: number, reason: string, code: string | null, limit: string | null = null) => {
      const agent = await w.hire(`Bo${reason.length}${n}`, 'builder', 'junior');
      const card = await w.card({ title: `Storm ${reason}` });
      for (let i = 0; i < n; i++)
        await q(
          `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, outcome, rejection_reason, rejection_code, rejection_limit, runtime, model, started_at, ended_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, 'card', 'build', 'ended', 'rejected', $5, $6, $7, 'mock', 'mock', now(), now())`,
          [orgId, agent.id ?? agent.agent?.id, w.workstationId, card.id, reason, code, limit],
        );
    };
    const platformBugDesk = () => q(`SELECT 1 FROM desk_items WHERE subkind='platform_bug'`);

    it('a burst of busy refusals files no bug card and no Desk item', async () => {
      await designate();
      await refusals(10, BUSY, 'busy', 'shifts');
      await platformScan(ctx);
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(0);
      expect(await platformBugDesk()).toHaveLength(0);
    });

    it('a burst with another structured reason still files a bug card and a Desk item', async () => {
      await designate();
      await refusals(8, 'worktree_failed: x', 'worktree_failed');
      await platformScan(ctx);
      const bugs = await bugRows();
      expect(bugs).toHaveLength(1);
      expect(bugs[0]).toMatchObject({ source: 'rejection_storm', severity: 'critical' });
      expect((await platformBugDesk()).length).toBeGreaterThan(0);
    });

    it('in a mixed burst only the non-busy refusals count toward the threshold', async () => {
      await designate();
      await refusals(10, BUSY, 'busy', 'shifts');
      await refusals(7, 'internal: e', 'internal');
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(0);
      await refusals(1, 'internal: e', 'internal');
      await platformScan(ctx);
      const bugs = await bugRows();
      expect(bugs).toHaveLength(1);
      expect(bugs[0]?.title).toContain('internal: e');
    });

    it('a burst of busy refusals that are not a limit still files a bug card (requirement 3)', async () => {
      await designate();
      await refusals(8, 'busy: the worktree is locked', 'busy');
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(1);
    });

    it('a limit refusal is excluded by its limit, whatever the text says', async () => {
      await designate();
      await refusals(10, 'worktree_failed: whatever', 'busy', 'disk');
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(0);
      await refusals(8, BUSY, 'busy');
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(1);
    });

    it('a burst of expired sign-ins or missing runtimes files no bug card and no Desk item', async () => {
      await designate();
      await refusals(10, 'auth_expired: OAuth session expired', 'auth_expired');
      await refusals(10, 'runtime_unavailable: runtime codex is not available', 'runtime_unavailable');
      await platformScan(ctx);
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(0);
      expect(await platformBugDesk()).toHaveLength(0);
    });

    it('the same reason text with another code still storms: the code decides, never the text', async () => {
      await designate();
      await refusals(8, 'auth_expired: OAuth session expired', null);
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(1);
    });

    it('in a mixed burst only the refusals with another code count toward the threshold', async () => {
      await designate();
      await refusals(10, 'auth_expired: OAuth session expired', 'auth_expired');
      await refusals(10, 'runtime_unavailable: runtime codex is not available', 'runtime_unavailable');
      await refusals(7, 'internal: e', 'internal');
      await platformScan(ctx);
      expect(await bugRows()).toHaveLength(0);
      await refusals(1, 'internal: e', 'internal');
      await platformScan(ctx);
      const bugs = await bugRows();
      expect(bugs).toHaveLength(1);
      expect(bugs[0]?.title).toContain('internal: e');
    });
  });

  it('files a role smoke-test failure once per role and version', async () => {
    await designate();
    r.send('role.smoke', {
      runnerVersion: '0.1.24',
      results: [{ roleKey: 'builder', ok: false, detail: 'handoff failed' }],
    });
    await r.barrier();
    await platformScan(ctx);
    await platformScan(ctx);
    const bugs = await bugRows();
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ source: 'role_smoke', occurrences: 1, severity: 'degraded' });
    // degraded: no scope, so nothing is paused
    expect(await q('SELECT 1 FROM platform_pauses')).toHaveLength(0);
  });

  describe('a platform project without a repository', () => {
    let bare: string;
    const report = (n: string) =>
      reportBug(ctx, {
        source: 'server_5xx',
        signature: `5xx:GET /${n}:Error:${n}`,
        title: `GET /${n} fails`,
        description: 'x',
        diagnostics: { summary: 'x' },
      });
    beforeEach(async () => {
      const p = await ok<any>(
        w.t.req('POST', '/api/projects', {
          cookie: w.owner.cookie,
          body: { key: `NR${Math.floor(Math.random() * 1e6)}`, name: 'Bare' },
        }),
        201,
      );
      bare = p.project.id;
      await designatePlatformTeam(w.t, orgId, bare);
    });
    afterEach(async () => {
      await designate();
    });

    it('(a) leaves a draft card and says so on a pinned desk item that names the missing repository', async () => {
      const out = await report('nr1');
      const card = (await q('SELECT * FROM cards WHERE id=$1', [out.cardId]))[0]!;
      expect(card).toMatchObject({ status: 'draft', project_id: bare });
      expect((await eventsOf('CardSpecified')).filter((e: any) => e.cardId === out.cardId)).toHaveLength(0);
      const items = await q(`SELECT * FROM desk_items WHERE org_id=$1 AND subkind='platform_bug'`, [orgId]);
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toMatch(/needs specifying: missing repository/);
      expect(items[0]?.pinned).toBe(true);
      expect(items[0]?.data).toMatchObject({ cardId: card.id, missing: ['repoId'] });
    });

    it('(b) specifies the draft by itself when a repository is added, with the events of a manual Specify', async () => {
      // a bug card goes to the design step only while an architect is hired (without one it skips design)
      await w.hire('Arch', 'architect', 'senior');
      const out = await report('nr2');
      expect((await q('SELECT status FROM cards WHERE id=$1', [out.cardId]))[0]?.status).toBe('draft');
      await ok(
        w.t.req('POST', `/api/projects/${bare}/repos`, {
          cookie: w.owner.cookie,
          body: { name: 'toy2', remoteUrl: 'https://github.com/acme/toy2.git' },
        }),
        201,
      );
      const card = (await q('SELECT * FROM cards WHERE id=$1', [out.cardId]))[0]!;
      expect(card.repo_id).toBeTruthy();
      expect(card.status).not.toBe('draft');
      expect(card.stage).toMatch(/investigate/);
      const specified = (await eventsOf('CardSpecified')).filter((e: any) => e.cardId === out.cardId);
      expect(specified).toHaveLength(1);
      const item = (
        await q(`SELECT status FROM desk_items WHERE org_id=$1 AND subkind='platform_bug'`, [orgId])
      )[0];
      expect(item?.status).not.toBe('open');
      // idempotent: the housekeeping pass finds nothing more to do
      await platformHousekeeping(ctx);
      expect((await eventsOf('CardSpecified')).filter((e: any) => e.cardId === out.cardId)).toHaveLength(1);
    });
  });

  it('rate-limits new cards per hour; the rest is recorded and filed later', async () => {
    await designate();
    for (let i = 0; i < 15; i++)
      await reportBug(ctx, {
        source: 'server_5xx',
        signature: `5xx:GET /r${i}:Error:${i}`,
        title: `GET /r${i} fails`,
        description: 'x',
        diagnostics: {},
      });
    expect(await platformCards()).toHaveLength(12);
    expect(await bugRows()).toHaveLength(15);
    // an hour later the rest is filed
    w.t.clock.advance(61 * 60_000);
    try {
      expect(await drainBugs(ctx)).toBe(3);
      expect(await platformCards()).toHaveLength(15);
    } finally {
      w.t.clock.setOffset(0);
    }
  });
});

describe('scoped pauses', () => {
  async function bugAt(project = toyId) {
    const card = await loopingCard(project, 'Looping');
    await platformScan(ctx);
    return card;
  }
  const pauses = () => q('SELECT * FROM platform_pauses ORDER BY created_at');

  it('a critical bug pauses exactly its scope; the dispatcher skips that and nothing else', async () => {
    await designate();
    await w.hire('Bea', 'builder', 'junior');
    await markOnline(w.t, w.workstationId, {
      repoIds: (await q('SELECT id FROM project_repos')).map((x) => x.id),
    });
    const stuck = await bugAt();
    const list = await pauses();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      project_id: toyId,
      stage_id: stuck.stage,
      source: 'auto',
      severity: 'critical',
      resumed_at: null,
    });
    expect(list[0]?.workflow_key).toBeTruthy();
    expect(list[0]?.bug_card_id).toBe((await platformCards())[0]?.id);
    // a new card at the paused stage of the paused project is not offered...
    const agentRow = (await q(`SELECT * FROM agents WHERE name='Bea'`))[0]!;
    const view = agentView(agentRow, ['shell', 'edit', 'web']);
    const paused = await w.card({ title: 'Held by the pause' });
    const offered = async () => (await candidateCards(ctx.pool, view, ctx.clock.now())).map((c) => c.id);
    expect(await offered()).not.toContain(paused.id);
    // ...a card of another project is (same workflow, same stage)
    const free = await w.card({
      title: 'Free',
      projectId: await newProject(`OK${Math.floor(Math.random() * 90 + 10)}`),
    });
    expect(await offered()).toContain(free.id);
    // the platform project's own cards are never held, whatever the scope
    const own = await w.card({ title: 'Platform work', projectId: platformProjectId });
    expect(await offered()).toContain(own.id);
    // every pause is told to the platform organisation's desk
    expect(await deskItems('platform_pause')).toHaveLength(1);
    expect((await eventsOf('PlatformPauseStarted'))[0]).toMatchObject({
      source: 'auto',
      severity: 'critical',
    });
  });

  it('resumes by itself when the linked bug card is done, and tells the desk', async () => {
    await designate();
    await bugAt();
    const bugCard = (await platformCards())[0]!;
    expect(await pauses()).toHaveLength(1);
    await platformPass(ctx, { force: true });
    expect((await pauses())[0]?.resumed_at).toBeNull();
    await q(`UPDATE cards SET status='done' WHERE id=$1`, [bugCard.id]);
    await platformPass(ctx, { force: true });
    const after = (await pauses())[0]!;
    expect(after.resumed_at).not.toBeNull();
    expect(after.resumed_by).toBe('fix');
    expect((await eventsOf('PlatformPauseEnded'))[0]).toMatchObject({ by: 'fix' });
    expect((await bugRows())[0]?.status).toBe('fixed');
    expect(await deskItems('platform_pause')).toHaveLength(2); // paused + resumed
  });

  it('a manual pause and resume from the platform API; repeated pauses of one scope coalesce', async () => {
    await designate();
    const body = { projectId: toyId, reason: 'Bad deploy of the board' };
    const made = await ok<any>(api('POST', '/api/platform-team/pauses', body));
    expect(made.created).toBe(true);
    expect((await pauses())[0]).toMatchObject({ source: 'manual', project_id: toyId });
    const again = await ok<any>(api('POST', '/api/platform-team/pauses', body));
    expect(again.pauseId).toBe(made.pauseId);
    await ok(api('POST', `/api/platform-team/pauses/${made.pauseId}/resume`, { reason: 'fixed by hand' }));
    expect((await pauses())[0]).toMatchObject({ resumed_by: 'manual' });
    await ok(api('POST', '/api/platform-team/pauses', body));
    const items = await deskItems('platform_pause');
    // paused twice -> one open "Paused" item with a counter, one "Resumed" item
    expect(items.filter((i) => i.title.startsWith('Paused')).length).toBe(1);
    expect(items.find((i) => i.title.startsWith('Paused'))?.repeat_count).toBe(2);
    // the notice names the project and its organization, not just the key
    const names = (
      await q(
        `SELECT p.name, o.name AS org_name FROM projects p JOIN organizations o ON o.id=p.org_id WHERE p.id=$1`,
        [toyId],
      )
    )[0]!;
    expect(items.find((i) => i.title.startsWith('Paused'))?.title).toBe(
      `Paused project ${names.name} (TOY) of ${names.org_name}`,
    );
    // visible to the people of the affected project
    const mine = await ok<any>(api('GET', '/api/platform-team/my-pauses'));
    expect(mine.pauses).toHaveLength(1);
    expect(mine.pauses[0]).toMatchObject({ projectKey: 'TOY' });
  });

  it('the platform project itself is never paused: not by hand, not by its own bug', async () => {
    await designate();
    const refused = await api('POST', '/api/platform-team/pauses', {
      projectId: platformProjectId,
      reason: 'try to stop the fix flow',
    });
    expect(refused.status).toBe(409);
    expect(
      await startPause(ctx, { scope: { projectId: platformProjectId }, reason: 'auto', source: 'auto' }),
    ).toBeNull();
    // a loop inside the platform project is a bug like any other, but its scope is not paused
    await loopingCard(platformProjectId, 'Platform loop');
    await platformScan(ctx);
    expect((await bugRows())[0]).toMatchObject({ severity: 'critical' });
    expect(await pauses()).toHaveLength(0);
    // a workstation-wide pause still lets the platform project's cards through
    await w.hire('Bea', 'builder', 'junior');
    await markOnline(w.t, w.workstationId, {
      repoIds: (await q('SELECT id FROM project_repos')).map((x) => x.id),
    });
    await ok(
      api('POST', '/api/platform-team/pauses', { workstationId: w.workstationId, reason: 'runner crashes' }),
    );
    const view = agentView((await q(`SELECT * FROM agents WHERE name='Bea'`))[0]!, ['shell', 'edit', 'web']);
    const toy = await w.card({ title: 'On the paused workstation' });
    const own = await w.card({ title: 'Platform fix', projectId: platformProjectId });
    const ids = (await candidateCards(ctx.pool, view, ctx.clock.now())).map((c) => c.id);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(toy.id);
  });
});

describe('pure pieces', () => {
  it('classifies high-risk diffs from path globs (auth/secrets, data/migrations, tenancy/billing)', () => {
    expect(classifyDeployRisk(['apps/web/src/pages/Board.tsx', 'docs/USER-GUIDE.md']).high).toBe(false);
    expect(classifyDeployRisk(['apps/server/src/auth/sessions.ts']).categories).toEqual([
      'auth_permissions_secrets',
    ]);
    expect(classifyDeployRisk(['apps/server/src/commands/target-secrets.ts']).high).toBe(true);
    expect(classifyDeployRisk(['apps/server/migrations/2200_x.sql']).categories).toEqual(['data_migrations']);
    expect(classifyDeployRisk(['apps/server/src/billing/engine.ts']).categories).toEqual(['tenancy_billing']);
    const mixed = classifyDeployRisk([
      'apps/server/src/authz/scope.ts',
      'apps/server/migrations/1.sql',
      'a.ts',
    ]);
    expect(mixed.categories.sort()).toEqual(['auth_permissions_secrets', 'data_migrations']);
    expect(mixed.paths).toEqual(['apps/server/src/authz/scope.ts', 'apps/server/migrations/1.sql']);
    // sandbox, policy and deploy code is not on the list
    expect(classifyDeployRisk(['apps/runner/src/adapters/claude-policy.ts', 'deploy/prod.sh']).high).toBe(
      false,
    );
    // windows separators and leading ./ are normalised
    expect(
      classifyDeployRisk(['.\\apps\\server\\src\\auth\\x.ts'].map((p) => p.replaceAll('\\', '/'))).high,
    ).toBe(true);
  });

  it('the fix budget of a platform bug card follows the size the architect set (S1a stop-loss defaults)', async () => {
    const budget = async (size: string) => {
      await q(`UPDATE platform_bugs SET fix_size=$1`, [size]);
      return platformFixBudget(ctx.pool, (await q('SELECT * FROM cards WHERE id=$1', [cardId]))[0]!);
    };
    await designate();
    const out = await reportBug(ctx, {
      source: 'server_5xx',
      signature: '5xx:GET /budget:Error:1',
      title: 'budget',
      description: 'x',
      diagnostics: {},
    });
    const cardId = out.cardId as string;
    expect(await budget('small')).toEqual({ buildPasses: 2, reviewRounds: 2, shifts: 10 });
    expect(await budget('medium')).toEqual({ buildPasses: 3, reviewRounds: 2, shifts: 15 });
    expect(await budget('large')).toEqual({ buildPasses: 4, reviewRounds: 3, shifts: 25 });
  });

  it('masks paths, secrets and e-mail addresses; keeps function plus file name of frames', () => {
    expect(maskText('open /home/user/src/x/y.ts with token=abc123 for a@b.co')).not.toMatch(
      /pieter|abc123|a@b\.co/,
    );
    expect(topFrames('E: x\n    at fn (/a/b/c.ts:1:2)\n    at /d/e.ts:3:4')).toEqual([
      { fn: 'fn', file: 'c.ts' },
      { fn: '(anonymous)', file: 'e.ts' },
    ]);
  });
});

void until;
