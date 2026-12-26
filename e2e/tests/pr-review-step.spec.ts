import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, paths } from '../support/env.ts';
import { saveJourneyInDesigner } from '../support/ui.ts';

// 'Review on GitHub' as a journey step, and the schedule trigger of the PR review workflow. There is no git host in the
// suite: the head of a branch is seeded the way the pull request list stores it, and the end of a review round is
// written on its request the way the round end writes it. The step is advisory: it continues 'done' when the review was
// posted, and 'failed' (with the reason on the step's completion) only when the review could not run, could not be posted,
// or the repository is not configured for PR review. The server's test clock is moved forward for the schedule.
test.describe.configure({ mode: 'serial' });

const MIN = 60_000;
const KEY = 'PRS';
const STEP_BRANCH = 'release';
const SCHEDULE_BRANCH = 'main';

let api: APIRequestContext;
let page: Page;
let projectId = '';
let repoId = '';
let workflowKey = '';

const sha = (c: string) => c.repeat(40);

type Instance = {
  status: string;
  currentStepId: string;
  currentVisit: number;
  history: Array<{ visit: number; stepId: string; status: string }>;
};

const tick = async (ms = 0) => {
  const r = await api.post('/api/test/clock', { data: { advanceMs: ms } });
  expect(r.ok(), await r.text()).toBeTruthy();
};
const getInstance = async (id: string): Promise<Instance> => {
  const r = await api.get(`/api/journey-instances/${id}`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
};
const instanceAt = (id: string, step: string) =>
  waitFor(
    `instance ${id} at ${step}`,
    async () => {
      await tick();
      return getInstance(id);
    },
    (v) => v.currentStepId === step,
  );
const completions = (instanceId: string) =>
  q<{ payload: { result: string; outcome?: string; reason?: string } }>(
    `SELECT payload FROM events WHERE type='JourneyStepCompleted' AND payload->>'instanceId'=$1 ORDER BY seq`,
    [instanceId],
  );
const requestsFor = (head: string) =>
  q<{ id: string; source: string; pickup: string; state: string; target: Record<string, unknown> }>(
    `SELECT id, source, pickup, state, target FROM pr_review_requests WHERE project_repo_id=$1 AND target->>'headSha'=$2`,
    [repoId, head],
  );
const waitRows = (instanceId: string) =>
  q<{ request_id: string }>('SELECT request_id FROM pr_review_step_waits WHERE instance_id=$1', [instanceId]);
const seedHead = (branch: string, head: string) =>
  q(
    `INSERT INTO pr_review_branch_heads (project_repo_id, branch, head_sha, seen_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (project_repo_id, branch) DO UPDATE SET head_sha=EXCLUDED.head_sha, seen_at=EXCLUDED.seen_at`,
    [repoId, branch, head],
  );
const setPrOnly = async (on: boolean) => {
  const r = await api.patch(`/api/projects/${projectId}/repos/${repoId}`, { data: { prOnly: on } });
  expect(r.status(), await r.text()).toBe(200);
};
const settingsUrl = () => `/api/projects/${projectId}/repos/${repoId}/pr-review-settings`;
const setSettings = async (settings: Record<string, unknown> | null) => {
  const r = await api.put(settingsUrl(), { data: { settings } });
  expect(r.status(), await r.text()).toBe(200);
};
const settings = (triggers: Record<string, boolean>, extra: Record<string, unknown> = {}) => ({
  triggers: { pullRequest: false, merge: false, schedule: false, manual: true, ...triggers },
  scheduleCron: null,
  pullRequestBranches: 'default',
  mergeBranch: SCHEDULE_BRANCH,
  postedKinds: ['defect', 'criteria', 'scope', 'bloat', 'test'],
  capPerKind: {},
  model: null,
  effort: null,
  ...extra,
});

const wf = (id: string, label: string) => ({ kind: 'workflow', id, label, workflowKey });
/** Review the latest merge on the step branch; 'done' goes to After, 'failed' to Fix. */
const reviewJourney = (name: string) => ({
  name,
  recordType: 'client',
  firstStepId: 'review',
  steps: [
    {
      kind: 'pr_review',
      id: 'review',
      label: 'Review on GitHub',
      source: { from: 'branch', repoId, branch: STEP_BRANCH },
    },
    wf('after', 'After the review'),
    wf('fix', 'Review could not run'),
  ],
  handoffs: [
    { id: 'h_done', from: 'review', on: 'done', to: 'after' },
    { id: 'h_failed', from: 'review', on: 'failed', to: 'fix' },
  ],
});
const createJourney = async (definition: Record<string, unknown>) => {
  const r = await api.post('/api/journeys', { data: { projectId, definition } });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as {
    id: string;
    validation: { errors: Array<{ code: string }>; warnings: Array<{ code: string }> };
  };
};
const start = async (journeyId: string, displayName: string) => {
  const r = await api.post('/api/journey-instances', {
    data: { journeyId, record: { type: 'client', displayName } },
  });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()).id as string;
};
/** What a finished round writes on its requests (the review ended; findings never decide). */
const endRequest = (id: string, state: 'posted' | 'failed', reason: string | null) =>
  q(`UPDATE pr_review_requests SET state=$2, reason=$3, ended_at=now() WHERE id=$1`, [id, state, reason]);

test.beforeAll(async ({ browser }) => {
  api = await apiAs(ADMIN.email, ADMIN.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  const proj = await api.post('/api/projects', { data: { key: KEY, name: 'PR review step project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  const wfs = await q<{ workflow_key: string }>(
    'SELECT workflow_key FROM project_workflows WHERE project_id=$1 AND is_primary',
    [projectId],
  );
  workflowKey = wfs[0]?.workflow_key ?? '';
  expect(workflowKey).not.toBe('');
});

test('designer: "Add a review on GitHub" adds the step with its settings; it offers a "failed" handoff and reopens unchanged', async () => {
  const { id } = await createJourney({
    name: 'Designer review',
    recordType: 'client',
    firstStepId: 'build',
    steps: [wf('build', 'Build and merge')],
    handoffs: [],
  });
  await page.goto(`/journeys/${id}`);
  await page.getByRole('button', { name: 'Add a review on GitHub' }).click();
  const box = page.locator('[data-testid^="review-settings-"]');
  await expect(box).toHaveCount(1);
  await expect(box.getByLabel('What to review')).toHaveValue('previous_card');
  await expect(box).toContainText('Findings never stop the journey');
  await expect(box.getByLabel('Repository id')).toHaveCount(0);
  await saveJourneyInDesigner(page, () => page.getByRole('button', { name: 'Save', exact: true }).click());
  let saved = (await (await api.get(`/api/journeys/${id}`)).json()).definition;
  const step = saved.steps.find((s: { kind: string }) => s.kind === 'pr_review');
  expect(step.label).toBe('Review on GitHub');
  expect(step.source).toEqual({ from: 'previous_card' });

  // the latest merge on a branch: repository and branch
  await box.getByLabel('What to review').selectOption('branch');
  await box.getByLabel('Repository id').fill(repoId);
  await box.getByLabel('Branch').fill(STEP_BRANCH);
  await saveJourneyInDesigner(page, () => page.getByRole('button', { name: 'Save', exact: true }).click());
  saved = (await (await api.get(`/api/journeys/${id}`)).json()).definition;
  expect(saved.steps.find((s: { kind: string }) => s.kind === 'pr_review').source).toEqual({
    from: 'branch',
    repoId,
    branch: STEP_BRANCH,
  });
  await page.reload();
  const again = page.locator('[data-testid^="review-settings-"]');
  await expect(again.getByLabel('What to review')).toHaveValue('branch');
  await expect(again.getByLabel('Repository id')).toHaveValue(repoId);
  await expect(again.getByLabel('Branch')).toHaveValue(STEP_BRANCH);

  // a handoff leaving the review step may continue on "failed"
  const cur = await (await api.get(`/api/journeys/${id}`)).json();
  const def = {
    ...cur.definition,
    steps: [...cur.definition.steps, wf('next', 'Next')],
    handoffs: [{ id: 'h1', from: step.id, on: 'done', to: 'next' }],
  };
  const put = await api.put(`/api/journeys/${id}`, { data: { definition: def, baseVersion: cur.version } });
  expect(put.ok(), await put.text()).toBeTruthy();
  await page.reload();
  await expect(page.locator('select:has(option[value="failed"])')).not.toHaveCount(0);
});

test('validation: a review of the previous card needs a workflow step before it, a branch review needs its repository and branch', async () => {
  const noCard = await createJourney({
    name: 'Review without a card',
    recordType: 'client',
    firstStepId: 'review',
    steps: [
      { kind: 'pr_review', id: 'review', label: 'Review on GitHub', source: { from: 'previous_card' } },
    ],
    handoffs: [],
  });
  expect(noCard.validation.errors.map((e) => e.code)).toContain('no_previous_card');
  const refused = await api.post('/api/journey-instances', {
    data: { journeyId: noCard.id, record: { type: 'client', displayName: 'Nobody' } },
  });
  expect(refused.status(), await refused.text()).toBe(400);
  expect(await refused.text()).toContain('journey_invalid');

  const noBranch = await createJourney({
    name: 'Review without a branch',
    recordType: 'client',
    firstStepId: 'review',
    steps: [
      { kind: 'pr_review', id: 'review', label: 'Review on GitHub', source: { from: 'branch' } },
      wf('after', 'After'),
    ],
    handoffs: [{ id: 'h1', from: 'review', on: 'done', to: 'after' }],
  });
  const codes = noBranch.validation.errors.map((e) => e.code);
  expect(codes).toContain('no_repo');
  expect(codes).toContain('no_branch');
  // no handoff for a review that could not run: a warning, not an error
  expect(noBranch.validation.warnings.map((w) => w.code)).toContain('no_failed_handoff');

  const ok = await createJourney(reviewJourney('Valid review'));
  expect(ok.validation.errors).toEqual([]);
});

test('AC2: on a repository not configured for PR review the step fails at once with the reason; nothing is queued', async () => {
  const head = sha('a');
  await seedHead(STEP_BRANCH, head);
  const { id } = await createJourney(reviewJourney('Unconfigured review'));

  // no settings and not PR-only
  const first = await start(id, 'Una Unconfigured');
  const inst = await instanceAt(first, 'fix');
  expect(inst.history.find((h) => h.stepId === 'review')?.status).toBe('cancelled');
  const done = (await completions(first)).map((c) => c.payload);
  const review = done.find((p) => p.outcome === 'failed');
  expect(review?.reason ?? '').toContain('not configured for PR review');
  expect(await requestsFor(head)).toHaveLength(0);
  expect(await waitRows(first)).toHaveLength(0);

  // settings with only the manual trigger: still not configured
  await setSettings(settings({}));
  const second = await start(id, 'Manny Manual');
  await instanceAt(second, 'fix');
  expect((await completions(second)).map((c) => c.payload.reason ?? '').join(' ')).toContain(
    'not configured for PR review',
  );
  expect(await requestsFor(head)).toHaveLength(0);
  await setSettings(null);
});

test('AC1/AC2/AC5: on a PR-only repository the step requests one review of the merge, waits, and continues done when it was posted', async () => {
  await setPrOnly(true);
  const head = sha('b');
  await seedHead(STEP_BRANCH, head);
  const { id } = await createJourney(reviewJourney('Posted review'));

  const one = await start(id, 'Pat Posted');
  await waitFor(
    'review request',
    async () => {
      await tick();
      return requestsFor(head);
    },
    (r) => r.length === 1,
  );
  const [req] = await requestsFor(head);
  expect(req?.source).toBe('journey_step');
  expect(req?.state).toBe('queued');
  expect(req?.target).toMatchObject({
    kind: 'commit_range',
    branch: STEP_BRANCH,
    headSha: head,
    baseSha: null,
  });
  expect((await waitRows(one)).map((w) => w.request_id)).toEqual([req?.id]);
  expect((await getInstance(one)).currentStepId).toBe('review');

  // a second journey on the same head waits on the same review: one request, never two
  const two = await start(id, 'Sam Same');
  await waitFor(
    'second wait',
    async () => {
      await tick();
      return waitRows(two);
    },
    (w) => w.length === 1,
  );
  expect(await requestsFor(head)).toHaveLength(1);
  expect((await waitRows(two))[0]?.request_id).toBe(req?.id);

  // nothing moves while the review is still queued
  await tick();
  expect((await getInstance(one)).currentStepId).toBe('review');

  // the review is posted (however many findings): both continue 'done'
  await endRequest(req?.id as string, 'posted', null);
  await instanceAt(one, 'after');
  await instanceAt(two, 'after');
  for (const i of [one, two]) {
    const review = (await completions(i)).map((c) => c.payload).find((p) => p.result === 'done');
    expect(review?.outcome).toBeUndefined();
  }

  // a later journey on the same head takes the ended review's outcome at once
  const three = await start(id, 'Tia Taken');
  await instanceAt(three, 'after');
  expect(await requestsFor(head)).toHaveLength(1);
});

test('AC2: a review that could not be posted fails the step with the reason', async () => {
  const head = sha('c');
  await seedHead(STEP_BRANCH, head);
  const { id } = await createJourney(reviewJourney('Failed review'));
  const inst = await start(id, 'Fay Failed');
  await waitFor(
    'review request',
    async () => {
      await tick();
      return requestsFor(head);
    },
    (r) => r.length === 1,
  );
  const [req] = await requestsFor(head);
  await endRequest(req?.id as string, 'failed', 'failed: post_refused');
  await instanceAt(inst, 'fix');
  const review = (await completions(inst)).map((c) => c.payload).find((p) => p.outcome === 'failed');
  expect(review?.reason).toContain('could not run or be posted');
  expect(review?.reason).toContain('post_refused');
  await setPrOnly(false);
});

test('AC6/AC7: a scheduled run requests a review of the merge branch since its last scheduled head; off, it starts nothing', async () => {
  const first = sha('d');
  await seedHead(SCHEDULE_BRANCH, first);
  // schedule off: nothing starts, however long it waits
  await setSettings(settings({ pullRequest: true }));
  await tick(16 * MIN);
  expect(await requestsFor(first)).toHaveLength(0);

  // every 15 minutes, on the merge branch
  await setSettings(settings({ schedule: true }, { scheduleCron: '*/15 * * * *' }));
  await waitFor(
    'scheduled request',
    async () => {
      await tick(16 * MIN);
      return requestsFor(first);
    },
    (r) => r.length === 1,
  );
  const [r1] = await requestsFor(first);
  expect(r1?.source).toBe('schedule');
  expect(r1?.target).toMatchObject({
    kind: 'commit_range',
    branch: SCHEDULE_BRANCH,
    headSha: first,
    baseSha: null,
  });

  // the head did not move: the next slot has nothing to review
  await tick(16 * MIN);
  expect(
    await q("SELECT 1 FROM pr_review_requests WHERE project_repo_id=$1 AND source='schedule'", [repoId]),
  ).toHaveLength(1);

  // new commits on the branch: the next slot reviews since the last scheduled head
  const second = sha('e');
  await seedHead(SCHEDULE_BRANCH, second);
  await waitFor(
    'second scheduled request',
    async () => {
      await tick(16 * MIN);
      return requestsFor(second);
    },
    (r) => r.length === 1,
  );
  const [r2] = await requestsFor(second);
  expect(r2?.source).toBe('schedule');
  expect(r2?.target).toMatchObject({ baseSha: first, headSha: second });

  // the schedule turned off again: a new head starts nothing
  await setSettings(settings({ pullRequest: true }));
  const third = sha('f');
  await seedHead(SCHEDULE_BRANCH, third);
  await tick(16 * MIN);
  await tick(16 * MIN);
  expect(await requestsFor(third)).toHaveLength(0);
});
