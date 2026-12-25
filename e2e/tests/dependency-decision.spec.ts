import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DECIDER, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// A card other cards depend on is cancelled: each dependent card waits for a decision (one desk question per dependent
// card), shows on what and since when it waits, and each option has its effect. This stack runs the classic code
// workflow, where no card is built ahead on another card's branch; the rebuild of a stacked branch is covered end to
// end by e2e/tests/build-ahead-rebuild.spec.ts.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('dependency-decision');
let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;
let repoId: string;

const SPEC = {
  context: 'The toy project needs a feature.',
  requirements: 'Add the thing to the toy project, with a small test.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

interface CardRow {
  id: string;
  ref: string;
  stage: string;
  status: string;
}
const card = async (ref: string) =>
  (await q<CardRow>('SELECT id, ref, stage, status FROM cards WHERE ref=$1', [ref]))[0] as CardRow;

async function createCard(
  title: string,
  opts: { mock?: Record<string, string[]>; dependencies?: string[] } = {},
): Promise<{ id: string; ref: string }> {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: { ...SPEC, ...(opts.mock ? { mock: opts.mock } : {}) },
      ...(opts.dependencies ? { dependencies: opts.dependencies } : {}),
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const c = (await res.json()).card;
  return { id: c.id as string, ref: c.ref as string };
}

interface Wait {
  since: string;
  reason: string;
  on: { cardId: string; ref: string; title: string; kind: string; awaited: string; deskItemId?: string }[];
}
const waitOf = async (ref: string): Promise<Wait | undefined> => {
  const res = await api.get(`/api/cards/${ref}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).workability?.dependencyWait;
};
const decisionOf = async (cardId: string) =>
  (
    await q<{ id: string; state: string; choice: string | null; replacement_card_id: string | null }>(
      'SELECT id, state, choice, replacement_card_id FROM dependency_decisions WHERE card_id=$1',
      [cardId],
    )
  )[0];
const answer = async (deskItemId: string, optionId: string, text: string) => {
  const res = await api.post(`/api/desk/${deskItemId}/answer`, {
    data: { optionId, answer: text, ledger: { scope: 'feature' } },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
};

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, DECIDER);
  api = await apiAs(DECIDER.email, DECIDER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test('setup: a paired mock runner, project DDC on the toy repo, a builder, a reviewer and a tester', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Decision Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '300' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  const proj = await api.post('/api/projects', { data: { key: 'DDC', name: 'Dependency decisions' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  expect(
    (
      await api.put(`/api/projects/${projectId}/integration-tests`, { data: { settings: { mode: 'local' } } })
    ).status(),
  ).toBe(200);
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  const devops = (await (await api.get('/api/agents')).json()).agents.find((a: any) => a.isDevops);
  expect(
    (await api.patch(`/api/agents/${devops.id}`, { data: { runtime: 'mock', model: 'mock' } })).status(),
  ).toBe(200);
  for (const [name, roleKey, seniority] of [
    ['Bo', 'builder', 'junior'],
    ['Rae', 'reviewer', 'senior'],
    ['Tess', 'tester', 'junior'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), await hire.text()).toBe(201);
  }
});

let A: { id: string; ref: string };
let B: { id: string; ref: string };
let C: { id: string; ref: string };
let D: { id: string; ref: string };
let R: { id: string; ref: string };

test('cancelling a card others depend on opens one decision per dependent card; each shows what it waits for and since when', async () => {
  A = await createCard('The first change', { mock: { test: ['hang', 'ok'] } });
  B = await createCard('Drops the first', { dependencies: [A.id] });
  C = await createCard('Waits for a replacement', { dependencies: [A.id] });
  D = await createCard('Cancelled with the first', { dependencies: [A.id] });
  R = await createCard('The replacement');

  // before the cancel: the card waits for A to land, with the time it started waiting
  // (the dependency rules start after planning, so the wait shows once the card has left it)
  const before = await waitFor(
    `${B.ref} shows its wait`,
    () => waitOf(B.ref),
    (w) => !!w,
    120_000,
  );
  expect(before?.on).toEqual([
    expect.objectContaining({ cardId: A.id, ref: A.ref, kind: 'code', awaited: 'landed' }),
  ]);
  expect(Number.isNaN(Date.parse(before!.since))).toBe(false);

  const cancel = await api.post(`/api/cards/${A.ref}/cancel`, { data: { reason: 'No longer needed' } });
  expect(cancel.status(), await cancel.text()).toBe(200);
  expect((await card(A.ref)).status).toBe('cancelled');

  const rows = await q<{ card_id: string; state: string }>(
    'SELECT card_id, state FROM dependency_decisions WHERE cancelled_card_id=$1',
    [A.id],
  );
  expect(rows.map((r) => r.card_id).sort()).toEqual([B.id, C.id, D.id].sort());
  expect(rows.every((r) => r.state === 'open')).toBe(true);
  const items = await q<{ card_id: string; subkind: string }>(
    `SELECT card_id, subkind FROM desk_items WHERE subkind='dependency_cancelled' AND card_id = ANY($1)`,
    [[B.id, C.id, D.id]],
  );
  expect(items).toHaveLength(3);

  // every dependent card shows that it waits for the decision, and since when; the card is not built meanwhile
  for (const c of [B, C, D]) {
    const w = await waitOf(c.ref);
    expect(w?.on).toEqual([
      expect.objectContaining({
        cardId: A.id,
        ref: A.ref,
        awaited: 'decision',
        deskItemId: expect.any(String),
      }),
    ]);
    expect(Number.isNaN(Date.parse(w!.since))).toBe(false);
  }
  await page.goto(`/cards/${B.ref}`);
  const line = page.getByTestId('dependency-line');
  await expect(line).toContainText(A.ref);
  await expect(line.getByTestId('dependency-since')).toBeVisible();
  await expect(line).toContainText(/decision/i);
  expect((await card(B.ref)).status).toBe('queued'); // held, not claimed
});

test('drop: the dependency is removed and the card goes on', async () => {
  const w = await waitOf(B.ref);
  await answer(w!.on[0]!.deskItemId!, 'drop', 'Not needed any more');
  expect((await decisionOf(B.id))?.state).toBe('decided');
  expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [B.id])).toHaveLength(0);
  expect(await waitOf(B.ref)).toBeUndefined();
});

test('replace: the card waits for the named replacement card instead', async () => {
  const w = await waitOf(C.ref);
  await answer(w!.on[0]!.deskItemId!, 'replace', R.ref);
  const d = await decisionOf(C.id);
  expect(d?.state).toBe('decided');
  expect(d?.choice).toBe('replace');
  expect(d?.replacement_card_id).toBe(R.id);
  const deps = await q<{ depends_on_card_id: string }>(
    'SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1',
    [C.id],
  );
  expect(deps.map((x) => x.depends_on_card_id)).toEqual([R.id]);
  const after = await waitOf(C.ref);
  expect(after?.on.map((l) => l.ref)).toEqual([R.ref]);
  expect(after?.on[0]?.awaited).not.toBe('decision');
});

test('cancel: the dependent card is cancelled too', async () => {
  const w = await waitOf(D.ref);
  await answer(w!.on[0]!.deskItemId!, 'cancel', 'Give up on it as well');
  expect((await card(D.ref)).status).toBe('cancelled');
  expect((await decisionOf(D.id))?.state).toBe('decided');
});
