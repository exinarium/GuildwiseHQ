import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, startRunner } from '../support/runner.ts';
import { expectNotOnDesk, openDeskItem } from '../support/ui.ts';

/**
 * Involvement levels on the Desk (GW2-07 sections 2, 3 and 6): with Ada active and reachable, an organization at Check-ins
 * has a "finish without" decision (the requirement gap at finalize) held for Ada, off the owner's Desk; switching that one
 * kind back to the owner sends the next one straight to the owner's Desk and leaves every other kind as the level sets it;
 * pausing Ada hands the held item to the owner at once. One owner, one paired mock runner (Ada, a builder, a reviewer).
 */
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'involveroute@e2e.test',
  name: 'E2E Involve Route',
  password: 'involveroute-password-12345',
};
const HOME = paths.runnerHome('involveroute');
const hdr = { Origin: BASE_URL };

let api: APIRequestContext;
let page: Page;
let orgId: string;
let projectId: string;
let repoId: string;
let heldItemId = '';

interface CardRow {
  id: string;
  ref: string;
  stage: string;
  status: string;
  finalize_state: string | null;
  requirement_checklist: { role?: string } | null;
}
interface DeskRow {
  id: string;
  title: string;
  status: string;
  triage: string;
  held_for: string | null;
  triage_deadline: string | null;
  created_at: string;
}

const card = async (ref: string) => (await q<CardRow>('SELECT * FROM cards WHERE ref=$1', [ref]))[0];
const waitCard = async (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 120_000) =>
  (await waitFor(`${ref} ${what}`, () => card(ref), pred, ms)) as CardRow;
const gapItems = (cardId: string) =>
  q<DeskRow>(
    `SELECT id, title, status, triage, held_for, triage_deadline, created_at FROM desk_items
      WHERE card_id=$1 AND subkind='requirement_gap' ORDER BY created_at`,
    [cardId],
  );
const ownerDeskIds = async (): Promise<string[]> => {
  const res = await api.get('/api/desk');
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()).items as Array<{ id: string }>).map((i) => i.id);
};
const getPolicy = async () => {
  const res = await api.get('/api/ceo/policy');
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as { policy: any; involvement: any; effective: any };
};

const NOT_MET = { class: 'required', verdict: 'not_met', reason: 'no owner-approved value to use' };

async function gapAtFinalize(title: string): Promise<CardRow> {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: {
        context: 'The toy project pins its browser downloads.',
        requirements: 'Pin the linux64 digest.',
        acceptanceCriteria: ['The linux64 digest is pinned'],
        affectedAreas: 'index.js',
        constraints: 'Do not invent values the owner has to approve.',
        testPlan: 'Run the tests',
      },
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const c = (await res.json()).card as { id: string; ref: string };
  const reviewed = await waitCard(
    c.ref,
    'reviewed with a checklist',
    (x) =>
      !!x &&
      ['test', 'finalize'].includes(x.stage) &&
      x.requirement_checklist?.role === 'reviewer' &&
      x.status !== 'running',
    180_000,
  );
  if (reviewed.stage !== 'finalize' || reviewed.status !== 'queued') {
    const move = await api.post(`/api/cards/${reviewed.id}/move`, {
      data: { toStage: 'finalize', reason: 'tested elsewhere in this spec' },
    });
    expect(move.ok(), await move.text()).toBeTruthy();
  }
  await waitCard(
    c.ref,
    'queued in Finalize',
    (x) => x?.stage === 'finalize' && x.status === 'queued',
    30_000,
  );
  // what a reviewer that found the gap records: a required item not met
  await q(`UPDATE cards SET requirement_checklist=$2::jsonb WHERE id=$1`, [
    c.id,
    JSON.stringify({
      stage: 'review',
      role: 'reviewer',
      at: new Date().toISOString(),
      items: [{ kind: 'requirement', text: 'Pin the linux64 digest', ...NOT_MET }],
    }),
  ]);
  const fin = await api.post(`/api/cards/${c.id}/finalize`, { data: { action: 'merge' } });
  expect(fin.status(), await fin.text()).toBeLessThan(300);
  return waitCard(
    c.ref,
    'held at Finalize on the gap',
    (x) => x?.status === 'waiting' && x.finalize_state === 'awaiting_approval',
    30_000,
  );
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  await admin.dispose();
  // the built-in CEO (Ada) of the new organization
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
});
test.afterAll(async () => {
  killRunner('SIGTERM', HOME);
  await pool.end();
});

test('setup: Check-ins (confirmed), a paired mock runner with Ada reachable, project IVR with a builder and a reviewer', async () => {
  const before = await getPolicy();
  const put = await api.put('/api/ceo/policy', {
    data: { policy: { ...before.policy, involvement: { level: 'check_ins' } }, confirmDelegation: true },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  const inv = (await getPolicy()).involvement;
  expect(inv.level).toBe('check_ins');
  expect(inv.kinds.finish_without).toBe('ada');
  expect(inv.kinds.devops_outside).toBe('ada');

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Involve Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () =>
      (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        connected: boolean;
      }>,
    (w) => w[0]?.connected === true,
    30_000,
  );
  const workstationId = ws[0]?.id as string;
  const agents = (await (await api.get('/api/agents')).json()).agents as any[];
  const ada = agents.find((a) => a.roleKey === 'ceo' || a.isCeo || a.role === 'ceo');
  expect(ada, 'the organization has its CEO').toBeTruthy();
  const patch = await api.patch(`/api/agents/${ada.id}`, { data: { runtime: 'mock', model: 'mock' } });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  await waitFor(
    'Ada reachable',
    async () => (await (await api.get('/api/ceo/status')).json()) as any,
    (s) => s?.state === 'active' && s?.offlineReason === null && s?.agent?.runtime === 'mock',
    30_000,
  ).catch(async () => {
    throw new Error(
      `Ada is not reachable: ${JSON.stringify(await (await api.get('/api/ceo/status')).json())}`,
    );
  });

  const proj = await api.post('/api/projects', { data: { key: 'IVR', name: 'Involvement routing project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  for (const [name, roleKey] of [
    ['Ivo', 'builder'],
    ['Iris', 'reviewer'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority: 'senior', workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
});

test("at Check-ins a 'finish without' decision is held for Ada: off the owner's Desk, with a 120 minute hold", async () => {
  const at = await gapAtFinalize('Held for Ada');
  const [item] = await gapItems(at.id);
  expect(item, 'one requirement-gap item').toBeTruthy();
  heldItemId = item?.id as string;
  expect(item?.status).toBe('open');
  expect(item?.triage).toBe('pending');
  expect(item?.held_for).toBe('requirement_gap');
  // the server's clock is its own: measure the hold from the item's creation
  const holdMin =
    (new Date(item?.triage_deadline as string).getTime() - new Date(item?.created_at as string).getTime()) /
    60_000;
  expect(Math.round(holdMin)).toBe(120);
  // the hold is recorded in the event itself (never recomputed on replay)
  const [ev] = await q<{ payload: any }>(
    `SELECT payload FROM events WHERE type IN ('DeskItemCreated','QuestionRaised')
       AND (payload->>'deskItemId'=$1 OR payload->>'questionId'=$1)`,
    [heldItemId],
  );
  expect(ev?.payload.triage.involvement).toBe('requirement_gap');
  // still held a few sweeps later (Ada is reachable): the owner does not see it
  await new Promise((r) => setTimeout(r, 8_000));
  expect((await gapItems(at.id))[0]?.triage).toBe('pending');
  expect(await ownerDeskIds()).not.toContain(heldItemId);
  await page.goto('/desk');
  await expectNotOnDesk(page, /Held for Ada|would finish without/);
  await expect(page.getByRole('article', { name: /Held for Ada|would finish without/ })).toHaveCount(0);
});

test('switching "finish without" back to the owner sends the next one to the owner\'s Desk at once; other kinds stay with Ada', async () => {
  const before = await getPolicy();
  const inv = before.involvement;
  const put = await api.put('/api/ceo/policy', {
    data: {
      policy: {
        ...before.policy,
        involvement: {
          ...inv,
          kinds: { ...inv.kinds, finish_without: 'owner' },
          handSet: ['finish_without'],
        },
      },
    },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  const after = await getPolicy();
  expect(after.involvement.level).toBe('check_ins');
  expect(after.involvement.kinds.finish_without).toBe('owner');
  for (const k of Object.keys(inv.kinds).filter((k) => k !== 'finish_without'))
    expect(after.involvement.kinds[k], k).toBe(inv.kinds[k]);
  expect(after.effective.classes['devops.approve'].mode).toBe('decide');

  const at = await gapAtFinalize('Owner decides this one');
  const [item] = await gapItems(at.id);
  expect(item?.held_for).toBeNull();
  expect(item?.triage).not.toBe('pending');
  expect(await ownerDeskIds()).toContain(item?.id);
  await page.goto('/desk');
  await expect(await openDeskItem(page, new RegExp(`${at.ref} would finish without`))).toBeVisible();
  // the earlier item is still Ada's: the switch changes new decisions only
  expect((await q<DeskRow>('SELECT * FROM desk_items WHERE id=$1', [heldItemId]))[0]?.triage).toBe('pending');
  expect(await ownerDeskIds()).not.toContain(heldItemId);
});

test("pausing Ada hands the held item to the owner's Desk at once", async () => {
  const pause = await api.post('/api/ceo/pause', { data: {}, headers: hdr });
  expect(pause.status(), await pause.text()).toBeLessThan(300);
  await waitFor(
    'the held item released',
    async () => (await q<DeskRow>('SELECT * FROM desk_items WHERE id=$1', [heldItemId]))[0],
    (d) => d?.triage !== 'pending',
    30_000,
  );
  expect(await ownerDeskIds()).toContain(heldItemId);
  const rel = await q<{ payload: any }>(
    `SELECT payload FROM events WHERE type='DeskItemTriaged' AND payload->>'deskItemId'=$1 ORDER BY seq`,
    [heldItemId],
  );
  expect(JSON.stringify(rel.at(-1)?.payload)).toContain('Ada is not available');
  // nothing was decided for the owner on it
  expect(
    await q(`SELECT 1 FROM involvement_decisions WHERE org_id=$1 AND desk_item_id=$2`, [orgId, heldItemId]),
  ).toHaveLength(0);
  await api.post('/api/ceo/resume', { headers: hdr });
});

test("at Hands-off a card that hits its stop-loss cap is held for Ada (budget extension), off the owner's Desk", async () => {
  await waitFor(
    'Ada active and reachable again',
    async () => (await (await api.get('/api/ceo/status')).json()) as any,
    (s) => s?.state === 'active' && s?.offlineReason === null,
    30_000,
  );
  const before = await getPolicy();
  const put = await api.put('/api/ceo/policy', {
    data: { policy: { ...before.policy, involvement: { level: 'hands_off' } }, confirmDelegation: true },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  const inv = (await getPolicy()).involvement;
  expect(inv.level).toBe('hands_off');
  expect(inv.kinds.budget_extension).toBe('ada');

  // one shift per card, whatever its size: the next claim reaches the cap
  const one = { buildPasses: 1, reviewRounds: 1, shifts: 1 };
  const cap = await api.put(`/api/projects/${projectId}/stop-loss`, {
    data: { settings: { small: one, medium: one, large: one } },
  });
  expect(cap.status(), await cap.text()).toBe(200);
  try {
    const res = await api.post('/api/cards', {
      data: {
        projectId,
        title: 'Hits its cap',
        cardType: 'feature',
        repoId,
        completionAction: 'merge',
        fields: {
          context: 'The toy project pins its browser downloads.',
          requirements: 'Pin the linux64 digest.',
          acceptanceCriteria: ['The linux64 digest is pinned'],
          affectedAreas: 'index.js',
          constraints: 'Keep it small.',
          testPlan: 'Run the tests',
        },
        specify: true,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    const c = (await res.json()).card as { id: string; ref: string };
    const item = await waitFor(
      `${c.ref} stop-loss item`,
      async () =>
        (
          await q<DeskRow>(
            `SELECT id, title, status, triage, held_for, triage_deadline, created_at FROM desk_items
              WHERE card_id=$1 AND subkind='stop_loss'`,
            [c.id],
          )
        )[0],
      (d) => !!d,
      180_000,
    );
    expect(item?.status).toBe('open');
    expect(item?.held_for).toBe('stop_loss');
    expect(item?.triage).toBe('pending');
    const holdMin =
      (new Date(item?.triage_deadline as string).getTime() - new Date(item?.created_at as string).getTime()) /
      60_000;
    expect(Math.round(holdMin)).toBe(120);
    const [ev] = await q<{ payload: any }>(
      `SELECT payload FROM events WHERE type='QuestionRaised' AND payload->>'deskItemId'=$1`,
      [item?.id],
    );
    expect(ev?.payload.triage.involvement).toBe('stop_loss');
    // the held item wakes Ada, and it leaves the hold by her action, not by the release sweep. The scripted CEO of the
    // mock runtime has no rule to cite and recommends the first option, which hands the item to the owner with it.
    await waitFor(
      'Ada acted on the held stop-loss',
      async () => (await q<DeskRow>('SELECT * FROM desk_items WHERE id=$1', [item?.id]))[0],
      (d) => d?.triage !== 'pending',
      60_000,
    );
    const triaged = await q<{ payload: any; actor_kind: string }>(
      `SELECT payload, actor_kind FROM events WHERE type='DeskItemTriaged' AND payload->>'deskItemId'=$1 ORDER BY seq`,
      [item?.id],
    );
    expect(triaged).toHaveLength(1);
    expect(JSON.stringify(triaged[0]?.payload)).not.toContain('Ada is not available');
    expect(triaged[0]?.payload.note).toMatch(/recommends/);
    expect(triaged[0]?.actor_kind).toBe('agent');
  } finally {
    await api.put(`/api/projects/${projectId}/stop-loss`, { data: { settings: null } });
  }
});
