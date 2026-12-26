import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DEPENDER, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// The kind of an order between two cards: 'needs the code' (the default, also for orders recorded without a kind) or
// 'only the order'. The kind is stored, returned by the card API, shown in the card's dependencies panel and can be
// changed later. This stack runs the classic code workflow (AOM_NO_LEAN_TEAM: no lean team flow is registered), where a
// card cannot be built ahead: every kind holds the build until the other card has landed (fails closed). Building ahead
// of an 'only the order' dependency on the lean flow is covered by the server suite (apps/server/test/dependency-kind).
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('dependency-kind');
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
  landed_at: Date | null;
}
const card = async (ref: string) =>
  (await q<CardRow>('SELECT id, ref, stage, status, landed_at FROM cards WHERE ref=$1', [ref]))[0];
const waitCard = (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 120_000) =>
  waitFor(`${ref} ${what}`, () => card(ref), pred, ms) as Promise<CardRow>;
const buildShifts = async (cardId: string) =>
  q<{ started_at: Date }>(
    `SELECT started_at FROM shifts WHERE card_id=$1 AND stage='build' ORDER BY started_at`,
    [cardId],
  );

interface DependencyDto {
  cardId: string;
  ref: string;
  landed: boolean;
  kind?: string;
}
const dependenciesOf = async (ref: string): Promise<DependencyDto[]> => {
  const res = await api.get(`/api/cards/${ref}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).card.dependencies as DependencyDto[];
};

async function createCard(
  title: string,
  opts: {
    mock?: Record<string, string[]>;
    dependencies?: string[];
    dependencyKinds?: Record<string, string>;
  } = {},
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
      ...(opts.dependencyKinds ? { dependencyKinds: opts.dependencyKinds } : {}),
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const c = (await res.json()).card;
  return { id: c.id as string, ref: c.ref as string };
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, DEPENDER);
  api = await apiAs(DEPENDER.email, DEPENDER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test('setup: a paired mock runner, project DEP on the toy repo, a builder, a reviewer and a tester', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Dependency Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '300' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  const proj = await api.post('/api/projects', { data: { key: 'DEP', name: 'Dependency kinds' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  // the Test step runs only when the project switched integration tests on; the cards here run to Done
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

// DEP-1 (A: hangs in test until released), DEP-2 (needs the code), DEP-3 (no kind given), DEP-4 (only the order),
// DEP-5 (no dependency: proves the builder is free)
let A: { id: string; ref: string };
let B: { id: string; ref: string };
let C: { id: string; ref: string };
let D: { id: string; ref: string };

test('a dependency is recorded with its kind; no kind means needs the code; the API returns it and the panel shows it', async () => {
  A = await createCard('The first change', { mock: { test: ['hang', 'ok'] } });
  await waitCard(A.ref, 'claimed in test', (c) => c?.stage === 'test' && c.status === 'claimed', 180_000);

  B = await createCard('Needs the code of the first', {
    dependencies: [A.id],
    dependencyKinds: { [A.id]: 'code' },
  });
  C = await createCard('An order recorded without a kind', { dependencies: [A.id] });
  D = await createCard('Only the order after the first', {
    dependencies: [A.id],
    dependencyKinds: { [A.id]: 'order' },
  });

  // stored: an order without a kind is stored as 'code'
  const stored = await q<{ ref: string; kind: string }>(
    `SELECT c.ref, d.kind FROM card_dependencies d JOIN cards c ON c.id = d.card_id
      WHERE d.depends_on_card_id=$1 ORDER BY c.number`,
    [A.id],
  );
  expect(stored).toEqual([
    { ref: B.ref, kind: 'code' },
    { ref: C.ref, kind: 'code' },
    { ref: D.ref, kind: 'order' },
  ]);

  // returned by the card API
  expect(await dependenciesOf(B.ref)).toEqual([
    expect.objectContaining({ cardId: A.id, ref: A.ref, landed: false, kind: 'code' }),
  ]);
  expect(await dependenciesOf(C.ref)).toEqual([expect.objectContaining({ cardId: A.id, kind: 'code' })]);
  expect(await dependenciesOf(D.ref)).toEqual([expect.objectContaining({ cardId: A.id, kind: 'order' })]);

  // shown in the dependencies panel of the card
  for (const [c, label] of [
    [B, 'needs the code'],
    [C, 'needs the code'],
    [D, 'only the order'],
  ] as const) {
    await page.goto(`/cards/${c.ref}`);
    const line = page.getByTestId('dependency-line');
    await expect(line).toHaveCount(1);
    await expect(line).toContainText(A.ref);
    await expect(line.getByTestId('dependency-kind')).toHaveText(label);
  }
  await page.goto(`/cards/${B.ref}`);
  await expect(page.getByTestId('dependency-line')).toContainText(`waiting for ${A.ref} to land`);
});

test('the kind can be changed later; a kind for a card that is not a dependency, or an unknown kind, is refused', async () => {
  const toCode = await api.patch(`/api/cards/${D.ref}`, { data: { dependencyKinds: { [A.id]: 'code' } } });
  expect(toCode.status(), await toCode.text()).toBe(200);
  expect(await dependenciesOf(D.ref)).toEqual([expect.objectContaining({ cardId: A.id, kind: 'code' })]);
  await page.goto(`/cards/${D.ref}`);
  await expect(page.getByTestId('dependency-kind')).toHaveText('needs the code');

  const back = await api.patch(`/api/cards/${D.ref}`, { data: { dependencyKinds: { [A.id]: 'order' } } });
  expect(back.status(), await back.text()).toBe(200);
  expect(await dependenciesOf(D.ref)).toEqual([expect.objectContaining({ cardId: A.id, kind: 'order' })]);
  await page.reload();
  await expect(page.getByTestId('dependency-kind')).toHaveText('only the order');
  // the set of prerequisites did not change
  expect(await q(`SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1`, [D.id])).toEqual([
    { depends_on_card_id: A.id },
  ]);

  // a kind may only name a dependency of the card
  const stray = await api.patch(`/api/cards/${D.ref}`, { data: { dependencyKinds: { [B.id]: 'order' } } });
  expect(stray.status(), await stray.text()).toBe(400);
  expect(await stray.text()).toContain('invalid_dependency');
  const strayCreate = await api.post('/api/cards', {
    data: {
      projectId,
      title: 'A kind without its dependency',
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: SPEC,
      dependencyKinds: { [A.id]: 'order' },
    },
  });
  expect(strayCreate.status(), await strayCreate.text()).toBe(400);
  // only 'code' and 'order' exist
  const unknown = await api.patch(`/api/cards/${D.ref}`, { data: { dependencyKinds: { [A.id]: 'later' } } });
  expect(unknown.status(), await unknown.text()).toBe(400);
  expect(await dependenciesOf(D.ref)).toEqual([expect.objectContaining({ cardId: A.id, kind: 'order' })]);
});

test('while A is in test, needs-the-code and kind-less dependents are built on its branch; an only-the-order one still waits on this classic flow', async () => {
  // a card without a dependency is built, so the builder is free and the dispatcher runs
  const free = await createCard('Unrelated work');
  await waitCard(free.ref, 'built', (c) => !!c && c.stage !== 'build' && c.stage !== 'spec', 180_000);

  // A passed review and is in test: B and C (kind 'code') are built ahead, stacked on A's branch at A's reviewed commit
  const a = (
    await q<{ id: string; reviewed_sha: string; head_sha: string }>(
      'SELECT id, reviewed_sha, head_sha FROM cards WHERE id=$1',
      [A.id],
    )
  )[0]!;
  expect(a.reviewed_sha).toBe(a.head_sha);
  for (const c of [B, C]) {
    const stacked = await waitFor(
      `${c.ref} stacked on ${A.ref}`,
      () =>
        q<{ stack_base_card_id: string | null; stack_base_sha: string | null; landed_at: Date | null }>(
          'SELECT stack_base_card_id, stack_base_sha, landed_at FROM cards WHERE id=$1',
          [c.id],
        ),
      (r) => r[0]?.stack_base_card_id === A.id,
      180_000,
    );
    expect(stacked[0]!.stack_base_sha, `${c.ref}'s base commit is recorded`).toBe(a.reviewed_sha);
    expect(await buildShifts(c.id), `${c.ref} has a build shift`).not.toEqual([]);
    expect(stacked[0]!.landed_at, `${c.ref} has not landed`).toBeNull();
  }

  expect((await card(A.ref))?.stage).toBe('test');
  // 'only the order' does not build ahead on the classic flow: it fails closed
  const row = (await card(D.ref))!;
  expect(row.stage, `${D.ref} stays before its build`).toBe('build');
  expect(row.status).not.toBe('claimed');
  expect(await buildShifts(D.id), `${D.ref} has no build shift`).toEqual([]);
});

test('once A has landed, the dependents are built, every build after the landing; the panel says A landed', async () => {
  // free the tester: A's test passes on the next claim
  const rel = await api.post(`/api/cards/${A.id}/release`, { data: { reason: 'e2e: let the test pass' } });
  expect(rel.ok(), await rel.text()).toBeTruthy();
  await waitCard(A.ref, 'at finalize', (c) => c?.stage === 'finalize' && c.status === 'queued', 180_000);
  // not landed yet: the stacked dependents never land before A, the one that only waits is still not built
  for (const c of [B, C]) expect((await card(c.ref))?.landed_at).toBeNull();
  expect(await buildShifts(D.id)).toEqual([]);

  const fin = await api.post(`/api/cards/${A.id}/finalize`, { data: { action: 'merge' } });
  expect(fin.ok(), await fin.text()).toBeTruthy();
  const landed = await waitCard(
    A.ref,
    'done with its landing stamped',
    (c) => c?.status === 'done' && !!c.landed_at,
  );

  const shiftsD = await waitFor(
    `${D.ref} built`,
    () => buildShifts(D.id),
    (s) => s.length > 0,
    180_000,
  );
  expect(
    new Date(shiftsD[0]!.started_at).getTime(),
    `${D.ref}'s first build starts after ${A.ref} landed`,
  ).toBeGreaterThanOrEqual(new Date(landed.landed_at!).getTime());
  // B and C were built ahead; once A landed they are moved off A's branch and none of them landed before A
  for (const c of [B, C]) {
    const r = await waitFor(
      `${c.ref} unstacked after ${A.ref} landed`,
      () =>
        q<{ stack_base_card_id: string | null; landed_at: Date | null }>(
          'SELECT stack_base_card_id, landed_at FROM cards WHERE id=$1',
          [c.id],
        ),
      (x) => x[0]?.stack_base_card_id === null,
      180_000,
    );
    const at = r[0]!.landed_at;
    if (at) expect(new Date(at).getTime()).toBeGreaterThanOrEqual(new Date(landed.landed_at!).getTime());
  }
  expect(await dependenciesOf(B.ref)).toEqual([
    expect.objectContaining({ cardId: A.id, landed: true, kind: 'code' }),
  ]);

  await page.goto(`/cards/${B.ref}`);
  await expect(page.getByTestId('dependency-line')).toContainText(`${A.ref} landed`);
  await expect(page.getByTestId('dependency-kind')).toHaveText('needs the code');
});
