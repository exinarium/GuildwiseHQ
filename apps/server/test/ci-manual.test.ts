import {
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { observeCi } from '../src/delivery/ci-checks.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { previewDeployCommit, requestDeployRun } from '../src/delivery/runs.ts';
import { canAnswerItem } from '../src/queries/desk.ts';
import { uniqueEmail } from './helpers/app.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, type Member } from './helpers/members.ts';
import { ok, type Session } from './helpers/world.ts';

/** Run CI now for an environment and the one fix card of a failing streak. */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
let manager: Member;
let stranger: Session;
const SHA_A = 'a7'.repeat(20);
const SHA_B = 'b8'.repeat(20);
const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789AB';

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
).replace('trigger: after_merge', 'trigger: on_request');

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await keepOnline(d.w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  const o = await d.observe(parseFixture(RECIPE));
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
  repoName = (await q('SELECT name FROM project_repos WHERE id=$1', [d.w.repoId]))[0]!.name as string;
  const def: CiDefinition = {
    version: 1,
    repo: repoName,
    jobs: [{ name: 'test', services: [], secrets: [], steps: [{ name: 'Unit tests', run: 'pnpm test' }] }],
  };
  const sha256 = ciFileHash(serializeCiDefinition(def));
  const inspected: CiInspectResult = {
    ok: true,
    vaultCommit: null,
    files: [{ path: ciFilePath(repoName), sha256, definition: def, secret: null }],
  };
  await observeCi(ctx(), d.w.projectId, inspected, d.w.workstationId);
  await ok(
    d.w.t.req('POST', `/api/projects/${d.w.projectId}/ci-checks/${d.w.repoId}/approve`, {
      cookie: d.w.owner.cookie,
      body: { sha256 },
    }),
  );
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? SHA_A,
    shortSha: (req.sha ?? SHA_A).slice(0, 7),
    subject: null,
    author: null,
    committedAt: null,
    ...(req.submodules ? { submodules: [] } : {}),
  }));
  manager = await addMember(d.w, 'ci-manager');
  stranger = await d.w.t.userSession(uniqueEmail('ci-stranger'));
});
afterAll(async () => {
  vi.restoreAllMocks();
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const base = () => `/api/projects/${d.w.projectId}/delivery/environments/local/ci`;
const runNow = (cookie = d.w.owner.cookie) => d.w.t.req('POST', `${base()}/run`, { cookie });
const fixCard = (cookie = d.w.owner.cookie, body: Record<string, unknown> = {}) =>
  d.w.t.req('POST', `${base()}/fix-card`, { cookie, body });
const status = async (cookie = d.w.owner.cookie) =>
  (
    await ok(d.w.t.req('GET', `/api/projects/${d.w.projectId}/environments/status`, { cookie }))
  ).environments.find((e: any) => e.env === 'local');
const ciCommands = async (commit: string) =>
  (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)).filter(
    (c: any) => c.payload.commit === commit,
  ) as any[];
const deskItem = async () =>
  (
    await q(`SELECT id, status FROM desk_items WHERE subject_key=$1 ORDER BY created_at DESC LIMIT 1`, [
      `ci_blocked:${d.w.projectId}:local`,
    ])
  )[0] as { id: string; status: string } | undefined;

const job = (status: 'passed' | 'failed', logTail = ['FAIL src/a.test.ts']): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status === 'failed' ? '1 test failed' : 'ok',
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail,
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
});

async function finish(commit: string, outcome: 'passed' | 'failed', logTail?: string[]) {
  const cmd = (await ciCommands(commit)).at(-1);
  expect(cmd).toBeDefined();
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome,
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs: [job(outcome, logTail)],
    durationMs: 2000,
  });
}

describe('canAnswerItem for the CI blocked item', () => {
  it('lets the project owner and managers and organization managers act, nobody else', () => {
    const item = { kind: 'alert', subkind: 'ci_blocked', project_id: 'p' };
    expect(canAnswerItem(item, 'u', 'owner')).toBe(true);
    expect(canAnswerItem(item, 'u', 'manager')).toBe(true);
    expect(canAnswerItem(item, 'u', null, 'admin')).toBe(true);
    expect(canAnswerItem(item, 'u', null, 'member')).toBe(false);
    expect(canAnswerItem(item, 'u', null)).toBe(false);
  });
});

describe('Run CI now and the fix card', () => {
  it('with nothing held, runs fresh CI on the commit the next deploy would build', async () => {
    const preview = await previewDeployCommit(ctx(), d.w.projectId, { env: 'local' });
    const res = await ok(runNow(), 202);
    expect(res).toMatchObject({ alreadyRunning: false, heldDeploy: false, commit: preview.sha });
    expect(res.targets).toEqual([
      expect.objectContaining({ repoName, commit: preview.sha, state: 'started' }),
    ]);
    const cmds = await ciCommands(preview.sha);
    expect(cmds).toHaveLength(1);
    const s = await status();
    expect(s.ciManual).toMatchObject({ requiresCi: true, canRunCi: true, streak: null, fixCards: [] });
    expect(s.ciManual.manualCheck).toMatchObject({ settled: false, verdict: null });
  });

  it('a second press while it runs asks for nothing new', async () => {
    const res = await ok(runNow(), 202);
    expect(res.alreadyRunning).toBe(true);
    expect(await ciCommands(SHA_A)).toHaveLength(1);
  });

  it('settles the manual check when its runs finish; a passed result is run again on the next press', async () => {
    await finish(SHA_A, 'passed');
    expect((await status()).ciManual.manualCheck).toMatchObject({ settled: true, verdict: 'passed' });
    const res = await ok(runNow(), 202);
    expect(res.targets[0].state).toBe('started');
    expect(await ciCommands(SHA_A)).toHaveLength(2);
    await finish(SHA_A, 'passed');
  });

  it('refuses the fix card while CI is not failing', async () => {
    const res = await fixCard();
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('ci_not_failing');
  });

  it('only the project owner or a manager may act; others get 404 and see no actions', async () => {
    expect((await runNow(stranger.cookie)).status).toBe(404);
    expect((await fixCard(stranger.cookie)).status).toBe(404);
    expect((await status(manager.cookie)).ciManual.canRunCi).toBe(true);
  });

  it('with a held deploy, checks the held commit, and the fix card is created once', async () => {
    await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'local',
      commit: SHA_B,
      trigger: 'request',
      requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
    });
    await finish(SHA_B, 'failed');
    expect((await deskItem())?.status).toBe('open');
    const res = await ok(runNow(manager.cookie), 202);
    expect(res).toMatchObject({ heldDeploy: true, commit: SHA_B, alreadyRunning: false });
    await finish(SHA_B, 'failed');
    const s = await status();
    expect(s.ciManual.streak).not.toBeNull();
    expect(s.ciManual.manualCheck).toMatchObject({ settled: true, verdict: 'failed' });

    const created = await ok(fixCard(), 201);
    expect(created.created).toBe(true);
    expect(created.cards).toHaveLength(1);
    const card = (await q('SELECT * FROM cards WHERE id=$1', [created.cards[0].id]))[0] as any;
    expect(card.status).toBe('draft');
    expect(card.repo_id).toBe(d.w.repoId);
    expect(card.title).toBe(`Fix failing CI: ${repoName} (${SHA_B.slice(0, 7)})`);
    expect(card.fields.acceptanceCriteria[0]).toBe(`CI passes for ${repoName} on the working branch`);
    expect(card.fields.context).toContain('1 test failed');
    expect(card.fields.context).toContain("step 1 'Unit tests'");
    expect(card.fields.context).toContain('FAIL src/a.test.ts');
    expect(card.fields.context).toContain(`/environments#ci-`);

    const again = await ok(fixCard(manager.cookie), 200);
    expect(again).toMatchObject({ created: false, cards: [{ id: created.cards[0].id }] });
    const count = await q(
      `SELECT count(*)::int AS n FROM cards WHERE project_id=$1 AND title LIKE 'Fix failing CI%'`,
      [d.w.projectId],
    );
    expect((count[0] as any).n).toBe(1);
    expect((await status()).ciManual.fixCards).toEqual([
      expect.objectContaining({ id: created.cards[0].id, ref: created.cards[0].ref }),
    ]);
  });

  it('two presses at once still make one card', async () => {
    const [a, b] = await Promise.all([fixCard(), fixCard(manager.cookie)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.cards[0].id).toBe(b.body.cards[0].id);
  });

  it('a later manual run comments on the fix card with masked failures; an automatic settle does not', async () => {
    const cardId = (await status()).ciManual.fixCards[0].id;
    const comments = async () =>
      (await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='comment' ORDER BY created_at`, [
        cardId,
      ])) as Array<{ body: string }>;
    expect(await comments()).toHaveLength(0);
    await ok(runNow(), 202);
    await finish(SHA_B, 'failed', [`Authorization: Bearer ${TOKEN}`, `token ${TOKEN}`, 'FAIL b.test.ts']);
    const after = await comments();
    expect(after).toHaveLength(1);
    expect(after[0]!.body).toMatch(/^Run CI now by .+: still failing\./);
    expect(after[0]!.body).toContain('FAIL b.test.ts');
    expect(after[0]!.body).not.toContain(TOKEN);
  });

  it('when CI passes, the Desk item closes with "CI passes again" naming the fix card', async () => {
    const ref = (await status()).ciManual.fixCards[0].ref;
    const item = await deskItem();
    await ok(runNow(), 202);
    await finish(SHA_B, 'passed');
    const resolved = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [item!.id],
    );
    expect((resolved.at(-1) as any).payload.note).toBe(`CI passes again. Fix card: ${ref}.`);
    const s = await status();
    expect(s.ciManual.streak).toBeNull();
    expect(s.ciManual.fixCards).toEqual([]);
  });

  it('settles the check when its run finishes before the check is recorded, so the next press starts again', async () => {
    const store = ctx().store;
    const append = store.append.bind(store);
    let finishedEarly: string | null = null;
    const spy = vi.spyOn(store, 'append').mockImplementation(async (...args: Parameters<typeof append>) => {
      const req = args[0].find((e) => e.event.type === 'CiManualCheckRequested');
      if (req && !finishedEarly) {
        // the runner answers at once (no sandbox): the run finishes before the check exists
        finishedEarly = (req.event.payload as { commit: string }).commit;
        await finish(finishedEarly, 'passed');
      }
      return append(...args);
    });
    try {
      const res = await ok(runNow(), 202);
      expect(res.alreadyRunning).toBe(false);
      expect(finishedEarly).toBe(res.commit);
    } finally {
      spy.mockRestore();
    }
    expect((await status()).ciManual.manualCheck).toMatchObject({ settled: true, verdict: 'passed' });
    const before = (await ciCommands(finishedEarly!)).length;
    const again = await ok(runNow(), 202);
    expect(again.alreadyRunning).toBe(false);
    expect(again.targets[0].state).toBe('started');
    expect(await ciCommands(finishedEarly!)).toHaveLength(before + 1);
    await finish(finishedEarly!, 'passed');
  });
});
