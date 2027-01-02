import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, paths, runEmail } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// Routine repository housekeeping without an agent: after a card is finished (done or cancelled) the server sends the
// runner a `housekeeping.run`; the runner syncs the working branch and removes the finished card's worktree itself, with
// no DevOps shift. Every run leaves an audit record (housekeeping_runs, and the runner's logs/housekeeping.jsonl). A
// worktree with uncommitted files or commits that are not on origin is never removed: it is kept, and the organization's
// DevOps engineer gets one request naming the card, the branch and the reason; with no DevOps engineer on the
// workstation the owner gets one pinned Desk item instead. A live card's worktree is never removed by another card's run.
// One user (own organization), one mock runner with its own clone of the toy repo, project HKP. The workstation's DevOps
// engineer (hired with the pairing) never works a shift for the routine part.
// each test takes one or two cards through build and review with the mock agents before its own checks
test.describe.configure({ mode: 'serial', timeout: 300_000 });

const KEEPER = {
  email: runEmail('keeper'),
  name: 'E2E Keeper',
  password: 'keeper-password-12345',
};
const HOME = paths.runnerHome('housekeeping');
const REPO_ROOT = join(E2E_DIR, 'repos-housekeeping');
const AUDIT = join(HOME, 'logs', 'housekeeping.jsonl');

let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;
let repoId: string;
let orgId: string;

interface CardRow {
  id: string;
  ref: string;
  stage: string;
  status: string;
  worktree_path: string | null;
  branch_name: string | null;
}
interface RunRow {
  id: string;
  trigger: string;
  card_id: string | null;
  error: string | null;
  data: {
    repos: Array<{
      repoId: string;
      synced: string[];
      removed: Array<{ kind: string; branch?: string; path?: string; reason: string }>;
      skipped: Array<{ kind: string; rule: string; cardId?: string; path?: string; needsPerson: boolean }>;
    }>;
  };
}

const card = async (ref: string) => (await q<CardRow>('SELECT * FROM cards WHERE ref=$1', [ref]))[0];
const waitCard = (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 180_000) =>
  waitFor(`${ref} ${what}`, () => card(ref), pred, ms) as Promise<CardRow>;
const runsFor = (cardId: string) =>
  q<RunRow>(
    'SELECT id, trigger, card_id, error, data FROM housekeeping_runs WHERE workstation_id=$1 AND card_id=$2 ORDER BY finished_at',
    [workstationId, cardId],
  );
const auditLines = (): Array<Record<string, unknown>> =>
  existsSync(AUDIT)
    ? readFileSync(AUDIT, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
const wtGit = (wt: string, ...args: string[]) =>
  execFileSync('git', ['-C', wt, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Owner',
      GIT_AUTHOR_EMAIL: 'owner@e2e.test',
      GIT_COMMITTER_NAME: 'Owner',
      GIT_COMMITTER_EMAIL: 'owner@e2e.test',
    },
  });
const housekeepingSkipItems = () =>
  q<{ id: string; title: string; body: string; pinned: boolean; status: string; subject_key: string }>(
    `SELECT id, title, body, pinned, status, subject_key FROM desk_items
      WHERE org_id=$1 AND subkind='housekeeping_skipped' ORDER BY created_at`,
    [orgId],
  );
const devopsShifts = async () =>
  (
    await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM shifts s JOIN agents a ON a.id = s.agent_id
        WHERE a.org_id=$1 AND a.is_devops`,
      [orgId],
    )
  )[0]?.n;
interface RequestRow {
  id: string;
  card_id: string | null;
  summary: string;
  status: string;
  origin: string | null;
  context: { repoId?: string; rule?: string; branch?: string; path?: string; cardId?: string } | null;
}
const housekeepingRequests = () =>
  q<RequestRow>(
    `SELECT id, card_id, summary, status, origin, context FROM devops_requests
      WHERE org_id=$1 AND origin='housekeeping' ORDER BY created_at`,
    [orgId],
  );
/** The workstation's DevOps engineer is taken off it (a workstation with no engineer for this organization), or put back. */
const setEngineer = (status: 'active' | 'retired') =>
  q(`UPDATE agents SET status=$3 WHERE org_id=$1 AND workstation_id=$2 AND is_devops`, [
    orgId,
    workstationId,
    status,
  ]);

async function createCard(title: string) {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: {
        context: 'The toy project.',
        affectedAreas: 'index.js',
        constraints: 'Touch nothing else.',
        requirements: 'Write the mock file.',
        acceptanceCriteria: ['The mock file is there'],
        testPlan: 'Run the tests',
      },
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  expect(body.missing, 'the card is complete and specified').toBeUndefined();
  return body.card as { id: string; ref: string };
}

/** Built and reviewed, then waiting in Finalize for the owner (no BA on this team): no shift holds its worktree. */
async function waitingInFinalize(ref: string): Promise<CardRow> {
  const reviewed = await waitCard(
    ref,
    'reviewed',
    (c) => !!c && ['test', 'finalize'].includes(c.stage) && c.status !== 'running',
  );
  if (reviewed.stage !== 'finalize' || reviewed.status !== 'queued') {
    const move = await api.post(`/api/cards/${reviewed.id}/move`, {
      data: { toStage: 'finalize', reason: 'tested elsewhere in this spec' },
    });
    expect(move.ok(), await move.text()).toBeTruthy();
  }
  const c = await waitCard(
    ref,
    'queued in Finalize',
    (x) => x?.stage === 'finalize' && x.status === 'queued',
    30_000,
  );
  // the reviewer reports before its shift has ended; the runner rolls back a read-only role's edits when the shift ends,
  // so the spec touches the worktree only once every shift of the card is over
  await waitFor(
    `${ref}: every shift ended`,
    () => q(`SELECT id FROM shifts WHERE card_id=$1 AND status <> 'ended'`, [c.id]),
    (r) => r.length === 0,
    60_000,
  );
  expect(c.worktree_path, `${ref} has a worktree`).toBeTruthy();
  expect(existsSync(c.worktree_path as string)).toBe(true);
  return c;
}

async function cancel(id: string): Promise<void> {
  const res = await api.post(`/api/cards/${id}/cancel`, { data: { reason: 'not needed any more' } });
  expect(res.ok(), await res.text()).toBeTruthy();
}

/** The audit record of the routine run that followed this card's finalize or cancel. */
async function runAfter(cardId: string): Promise<RunRow> {
  const runs = await waitFor(
    'a housekeeping run for the card',
    () => runsFor(cardId),
    (r) => r.length > 0,
    90_000,
  );
  const run = runs[0] as RunRow;
  expect(run.trigger).toBe('card_finalized');
  expect(run.error).toBeNull();
  return run;
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, KEEPER);
  api = await apiAs(KEEPER.email, KEEPER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  rmSync(REPO_ROOT, { recursive: true, force: true });
  mkdirSync(REPO_ROOT, { recursive: true });
  execFileSync('git', ['clone', '-q', paths.origin, join(REPO_ROOT, 'toy')]);
});

test('setup: a paired mock runner that takes housekeeping.run, project HKP, a builder and a reviewer', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Housekeeping Box', HOME);
  addRepoRoot(REPO_ROOT, HOME);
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
  workstationId = ws[0]?.id as string;
  const caps = await waitFor(
    'the runner announced its capabilities',
    () =>
      q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      ),
    (r) => r.length > 0,
    30_000,
  );
  expect(caps[0]?.capabilities).toContain('housekeeping.v1');
  const proj = await api.post('/api/projects', { data: { key: 'HKP', name: 'Housekeeping project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]
    ?.org_id as string;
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
    ['Hal', 'builder'],
    ['Rae', 'reviewer'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority: 'senior', workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
  // the pairing hired the workstation's DevOps engineer; it has worked no shift
  expect(
    await q(`SELECT 1 FROM agents WHERE org_id=$1 AND workstation_id=$2 AND is_devops AND status='active'`, [
      orgId,
      workstationId,
    ]),
  ).toHaveLength(1);
  expect(await devopsShifts()).toBe('0');
});

test('AC1/AC4: a finalized card: the runner removes its worktree and writes the audit record, with no DevOps shift', async () => {
  const c = await createCard('Finished card');
  const at = await waitingInFinalize(c.ref);
  const wt = at.worktree_path as string;
  const auditBefore = auditLines().length;

  await page.goto(`/cards/${c.ref}`);
  await page.getByTestId('finalize-panel').getByTestId('finalize-button').click();
  await waitCard(c.ref, 'done', (x) => x?.status === 'done');

  // the server asked the runner for a routine run after the finalize, and the runner answered
  const run = await runAfter(c.id);
  const repo = run.data.repos.find((r) => r.repoId === repoId);
  expect(repo, JSON.stringify(run.data)).toBeTruthy();
  // the finished card's worktree is gone (removed by worktree.remove or by the run's guarded cleanup), nothing of it skipped
  await waitFor(
    'the finished worktree is removed',
    async () => existsSync(wt),
    (e) => !e,
    60_000,
  );
  expect(repo?.skipped.filter((s) => s.cardId === c.id)).toEqual([]);
  const cmd = await q<{ status: string }>(
    `SELECT status FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run' AND payload->>'cardId'=$2`,
    [workstationId, c.id],
  );
  expect(cmd.map((x) => x.status)).toEqual(['done']);
  // the schedule clock moved on
  const ws = await q<{ housekeeping_last_at: string | null }>(
    'SELECT housekeeping_last_at FROM workstations WHERE id=$1',
    [workstationId],
  );
  expect(ws[0]?.housekeeping_last_at).toBeTruthy();
  // the runner's own audit file has a line for the run, and no DevOps shift ever ran
  const local = await waitFor(
    'the runner wrote its audit line',
    async () => auditLines().slice(auditBefore),
    (l) => l.some((x) => x.runId === run.id),
    30_000,
  );
  expect(local.find((x) => x.runId === run.id)).toMatchObject({ trigger: 'card_finalized', cardId: c.id });
  expect(await devopsShifts()).toBe('0');
  expect(await housekeepingRequests()).toHaveLength(0);
  expect(await housekeepingSkipItems()).toHaveLength(0);
});

let liveRef = '';
let liveWt = '';

test('AC2/AC3: a cancelled card with uncommitted files: the worktree is kept, the run says why, and DevOps gets one request with the card, branch and reason', async () => {
  // a second card waits in Finalize the whole time: its worktree must survive the other card's run (card not finished)
  const live = await createCard('Live card');
  const liveAt = await waitingInFinalize(live.ref);
  liveRef = live.ref;
  liveWt = liveAt.worktree_path as string;

  const c = await createCard('Cancelled with unsaved work');
  const at = await waitingInFinalize(c.ref);
  const wt = at.worktree_path as string;
  writeFileSync(join(wt, 'unsaved-notes.txt'), 'work nobody committed\n');

  await cancel(c.id);
  await waitCard(c.ref, 'cancelled', (x) => x?.status === 'cancelled', 30_000);
  const run = await runAfter(c.id);

  // the worktree and the unsaved file are still there
  expect(existsSync(wt)).toBe(true);
  expect(readFileSync(join(wt, 'unsaved-notes.txt'), 'utf8')).toBe('work nobody committed\n');
  // the audit record names what was left alone and why
  const skipped = run.data.repos.flatMap((r) => r.skipped);
  const mine = skipped.find((s) => s.kind === 'worktree' && s.rule === 'uncommitted');
  expect(mine, JSON.stringify(skipped)).toBeTruthy();
  expect(mine?.needsPerson).toBe(true);
  // one DevOps request (origin housekeeping) with the card, the branch and the reason; no Desk item
  const reqs = await waitFor(
    'a DevOps request for the kept worktree',
    housekeepingRequests,
    (r) => r.length > 0,
    30_000,
  );
  expect(reqs).toHaveLength(1);
  const req = reqs[0] as RequestRow;
  expect(req.card_id).toBe(c.id);
  expect(req.context).toMatchObject({ repoId, rule: 'uncommitted', cardId: c.id, path: wt });
  expect(req.summary).toContain(`Card ${c.ref}'s worktree`);
  expect(req.summary).toContain(at.branch_name as string);
  expect(req.summary).toContain('it has uncommitted changes');
  expect(req.summary).toContain('unsaved-notes.txt');
  expect(req.summary).toContain('Nothing was deleted');
  expect(await housekeepingSkipItems()).toHaveLength(0);

  // the live card's worktree was not touched by this run
  expect(existsSync(liveWt)).toBe(true);
  expect((await card(liveRef))?.status).toBe('queued');
});

test('AC2/AC3: no DevOps engineer on the workstation: a commit that is not on origin keeps the worktree, and the owner gets one pinned Desk item', async () => {
  const c = await createCard('Cancelled with an unpushed commit');
  const at = await waitingInFinalize(c.ref);
  const wt = at.worktree_path as string;
  writeFileSync(join(wt, 'local-only.txt'), 'committed but never pushed\n');
  wtGit(wt, 'add', 'local-only.txt');
  wtGit(wt, 'commit', '-q', '-m', 'local only work');
  const head = wtGit(wt, 'rev-parse', 'HEAD').trim();
  const requestsBefore = (await housekeepingRequests()).length;

  await setEngineer('retired');
  try {
    await cancel(c.id);
    await waitCard(c.ref, 'cancelled', (x) => x?.status === 'cancelled', 30_000);
    const run = await runAfter(c.id);

    // the worktree and its commit are still there
    expect(existsSync(wt)).toBe(true);
    expect(wtGit(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
    const skipped = run.data.repos.flatMap((r) => r.skipped);
    const mine = skipped.find((s) => s.kind === 'worktree' && s.rule === 'unpushed');
    expect(mine, JSON.stringify(skipped)).toBeTruthy();
    expect(mine?.needsPerson).toBe(true);
    // nobody to ask: one pinned Desk item naming the card, the branch, the commit and the reason
    const items = await waitFor(
      'a Desk item for the unpushed worktree',
      housekeepingSkipItems,
      (i) => i.length > 0,
      30_000,
    );
    expect(items).toHaveLength(1);
    const item = items[0] as (typeof items)[number];
    expect(item.pinned).toBe(true);
    expect(item.status).toBe('open');
    expect(item.title).toContain(`Card ${c.ref}'s worktree`);
    expect(item.title).toContain('commits that are not on origin');
    expect(item.body).toContain(at.branch_name as string);
    expect(item.body).toContain(head.slice(0, 10));
    expect(item.body).toContain('There is no DevOps engineer');
    expect((await housekeepingRequests()).length).toBe(requestsBefore);

    // the owner sees it on the Desk
    await page.goto('/desk');
    await expect(page.getByText(item.title).first()).toBeVisible();
  } finally {
    await setEngineer('active');
  }

  // still the live card's worktree is kept
  expect(existsSync(liveWt)).toBe(true);
});

test('the live card is finished last: its clean worktree goes; the kept worktrees stay, and nobody is asked twice', async () => {
  const items = (await housekeepingSkipItems()).length;
  const requests = (await housekeepingRequests()).length;
  const c = await card(liveRef);
  await page.goto(`/cards/${liveRef}`);
  await page.getByTestId('finalize-panel').getByTestId('finalize-button').click();
  await waitCard(liveRef, 'done', (x) => x?.status === 'done');
  const run = await runAfter(c?.id as string);
  await waitFor(
    "the live card's worktree is removed once it is done",
    async () => existsSync(liveWt),
    (e) => !e,
    60_000,
  );
  // the kept worktrees were seen again by this run and are still there; the one DevOps was asked about is not asked
  // again, and no second Desk item is made (the engineer is back, so the unpushed one may now get its first request)
  const skipped = run.data.repos.flatMap((r) => r.skipped);
  expect(skipped.map((s) => s.rule).sort(), JSON.stringify(skipped)).toEqual(['uncommitted', 'unpushed']);
  for (const s of skipped) expect(existsSync(s.path as string), s.path).toBe(true);
  const after = await housekeepingRequests();
  expect(after.length).toBeLessThanOrEqual(requests + 1);
  expect(after.filter((r) => r.context?.rule === 'uncommitted')).toHaveLength(1);
  expect(after.filter((r) => r.context?.rule === 'unpushed').length).toBeLessThanOrEqual(1);
  expect((await housekeepingSkipItems()).length).toBe(items);
});

test('AC3: no DevOps engineer and a working branch that conflicts with origin: nothing is forced, two runs give one pinned escalation', async () => {
  const clone = join(REPO_ROOT, 'toy');
  const other = join(E2E_DIR, 'housekeeping-other');
  rmSync(other, { recursive: true, force: true });
  // origin's main gets one version of a file, the workstation's main another (committed while no shift runs)
  execFileSync('git', ['clone', '-q', paths.origin, other]);
  writeFileSync(join(other, 'housekeeping-conflict.txt'), 'the remote side\n');
  wtGit(other, 'add', 'housekeeping-conflict.txt');
  wtGit(other, 'commit', '-q', '-m', 'remote side');
  wtGit(other, 'push', '-q', 'origin', 'HEAD:main');
  const originTip = wtGit(other, 'rev-parse', 'HEAD').trim();
  expect(wtGit(clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  writeFileSync(join(clone, 'housekeeping-conflict.txt'), 'the local side\n');
  wtGit(clone, 'add', 'housekeeping-conflict.txt');
  wtGit(clone, 'commit', '-q', '-m', 'local side');
  const localTip = wtGit(clone, 'rev-parse', 'HEAD').trim();
  const escalations = () =>
    q<{ id: string; title: string; body: string; pinned: boolean; status: string }>(
      `SELECT id, title, body, pinned, status FROM desk_items
        WHERE org_id=$1 AND subkind='conflict_unresolved' AND subject_key=$2`,
      [orgId, `housekeeping_conflict:${repoId}`],
    );

  await setEngineer('retired');
  try {
    for (const title of ['First card after the conflict', 'Second card after the conflict']) {
      // a draft card of the repository, cancelled: the routine run follows it
      const res = await api.post('/api/cards', {
        data: { projectId, title, cardType: 'feature', repoId, completionAction: 'merge', fields: {} },
      });
      expect(res.status(), await res.text()).toBe(201);
      const c = (await res.json()).card as { id: string; ref: string };
      await cancel(c.id);
      const run = await runAfter(c.id);
      const skipped = run.data.repos.flatMap((r) => r.skipped);
      const conflict = skipped.find((s) => s.rule === 'sync_conflict');
      expect(conflict, JSON.stringify(run.data)).toBeTruthy();
      expect(conflict?.needsPerson).toBe(true);
    }
    // nothing was forced: neither side moved, and the local commit is still on the workstation's main
    expect(wtGit(clone, 'rev-parse', 'main').trim()).toBe(localTip);
    expect(execFileSync('git', ['-C', paths.origin, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()).toBe(
      originTip,
    );
    expect(readFileSync(join(clone, 'housekeeping-conflict.txt'), 'utf8')).toBe('the local side\n');
    // nobody to ask: one pinned escalation for both runs, and no conflict request for any engineer
    const items = await escalations();
    expect(items).toHaveLength(1);
    expect(items[0]?.pinned).toBe(true);
    expect(items[0]?.status).toBe('open');
    expect(items[0]?.title).toContain('main');
    expect(
      await q(`SELECT 1 FROM devops_requests WHERE origin='conflict' AND org_id=$1`, [orgId]),
    ).toHaveLength(0);
    // the owner sees it on the Desk
    await page.goto('/desk');
    await expect(page.getByText(items[0]?.title as string).first()).toBeVisible();
  } finally {
    await setEngineer('active');
    // leave the clone as origin has it
    wtGit(clone, 'fetch', '-q', 'origin');
    wtGit(clone, 'reset', '-q', '--hard', 'origin/main');
    rmSync(other, { recursive: true, force: true });
  }
});
