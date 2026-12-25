import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, REBUILDER } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';

// A card built ahead on another card's branch: the base card is cancelled and "rebuild" is chosen, the base card is
// reopened and lands, or the runner is busy when the rebuild is asked. The classic code workflow with a mock runner and
// the toy repo: the real server, runner and git together. The state is read from the database and from git.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('build-ahead-rebuild');
const REBUILD_TIMEOUT_MS = 30 * 60_000;
let api: APIRequestContext;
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
  claim_id: string | null;
  head_sha: string | null;
  reviewed_sha: string | null;
  worktree_path: string | null;
  stack_base_card_id: string | null;
  stack_base_sha: string | null;
  stack_conflict_onto: string | null;
  landed_at: Date | null;
}
const card = async (ref: string) =>
  (
    await q<CardRow>(
      `SELECT id, ref, stage, status, claim_id, head_sha, reviewed_sha, worktree_path, stack_base_card_id,
              stack_base_sha, stack_conflict_onto, landed_at FROM cards WHERE ref=$1`,
      [ref],
    )
  )[0];
const waitCard = (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 240_000) =>
  waitFor(`${ref} ${what}`, () => card(ref), pred, ms) as Promise<CardRow>;
const shiftIds = async (cardId: string, stage: string) =>
  (await q<{ id: string }>('SELECT id FROM shifts WHERE card_id=$1 AND stage=$2', [cardId, stage])).map(
    (r) => r.id,
  );
const rebuildCommands = (cardId: string) =>
  q<{ id: string; status: string }>(
    `SELECT id, status FROM runner_commands WHERE type='card.rebuild' AND payload->>'cardId'=$1 ORDER BY created_at, id`,
    [cardId],
  );
const decisionsOf = (cardId: string) =>
  q<{ id: string; state: string; built_on_sha: string; rebuild_state: string | null; rebuild_result: any }>(
    'SELECT id, state, built_on_sha, rebuild_state, rebuild_result FROM dependency_decisions WHERE card_id=$1',
    [cardId],
  );
const events = (cardId: string, type: string) =>
  q<{ payload: any }>(`SELECT payload FROM events WHERE stream_id=$1 AND type=$2 ORDER BY seq`, [
    `card-${cardId}`,
    type,
  ]);
const cardsOfProject = () =>
  q<{ ref: string; claim_id: string | null }>('SELECT ref, claim_id FROM cards WHERE project_id=$1', [
    projectId,
  ]);

interface Wait {
  on: { ref: string; awaited: string; deskItemId?: string }[];
}
const waitOf = async (ref: string): Promise<Wait | undefined> => {
  const res = await api.get(`/api/cards/${ref}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).workability?.dependencyWait;
};
const answerRebuild = async (deskItemId: string) => {
  const res = await api.post(`/api/desk/${deskItemId}/answer`, {
    data: { optionId: 'rebuild', answer: 'Rebuild without it', ledger: { scope: 'feature' } },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
};
const advanceClock = async (advanceMs: number) => {
  const res = await fetch(`${BASE_URL}/api/test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL },
    body: JSON.stringify({ advanceMs }),
  });
  expect(res.ok).toBeTruthy();
};

/** True while a shift of the card is still held by the runner (a persisted shift file names the card's worktree). */
const runnerHolds = (ref: string) => {
  const dir = `${HOME}/active-shifts`;
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((f) => readFileSync(`${dir}/${f}`, 'utf8').includes(`/${ref}"`));
};
const waitRunnerFree = (ref: string) =>
  waitFor(
    `the runner no longer holds a shift of ${ref}`,
    async () => runnerHolds(ref),
    (held) => !held,
  );

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const isAncestor = (dir: string, a: string, b: string) =>
  spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', a, b]).status === 0;
const originGit = (...args: string[]) =>
  execFileSync('git', ['--git-dir', paths.origin, ...args], { encoding: 'utf8' }).trim();
const originIsAncestor = (a: string, b: string) =>
  spawnSync('git', ['--git-dir', paths.origin, 'merge-base', '--is-ancestor', a, b]).status === 0;
const originSubjects = () => originGit('log', 'main', '--format=%s').split('\n');

/** A's own commits, read in B's worktree while A is still there: every commit up to B's base that names A. */
const commitsOf = (worktree: string, baseSha: string, aRef: string) =>
  git(worktree, 'log', '--format=%H %s', baseSha)
    .split('\n')
    .filter((l) => l.endsWith(`: ${aRef}`))
    .map((l) => l.split(' ')[0] as string);
const subjectOf = (dir: string, sha: string) => git(dir, 'log', '-1', '--format=%s', sha);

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

/** A passed review and hangs in test (the only tester is held); B is built ahead on A's branch. */
async function stackedPair(title: string, bMock?: Record<string, string[]>) {
  const A = await createCard(`${title}: base`, { mock: { test: ['hang', 'ok'] } });
  await waitCard(A.ref, 'claimed in test', (c) => c?.stage === 'test' && c.status === 'claimed');
  const B = await createCard(`${title}: built ahead`, {
    dependencies: [A.id],
    dependencyKinds: { [A.id]: 'code' },
    ...(bMock ? { mock: bMock } : {}),
  });
  const b = await waitCard(
    B.ref,
    `stacked on ${A.ref}`,
    (c) => c?.stack_base_card_id === A.id && !!c.worktree_path && !!c.stack_base_sha,
  );
  return { A, B, b };
}

/** The open decision of B, answered "rebuild". */
async function chooseRebuild(B: { ref: string; id: string }, builtOn: string) {
  const open = await waitFor(
    `${B.ref} has an open decision`,
    () => decisionsOf(B.id),
    (d) => d.length === 1 && d[0]?.state === 'open',
  );
  expect(open[0]?.built_on_sha).toBe(builtOn);
  // a claimed card shows no wait line, so the desk item comes from the database
  const item = await waitFor(
    `${B.ref} has its desk item`,
    () =>
      q<{ id: string }>(`SELECT id FROM desk_items WHERE subkind='dependency_cancelled' AND card_id=$1`, [
        B.id,
      ]),
    (r) => r.length === 1,
  );
  await answerRebuild(item[0]!.id);
}

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, REBUILDER);
  api = await apiAs(REBUILDER.email, REBUILDER.password);
});

test('setup: a paired mock runner, project BAR on the toy repo, a builder, a reviewer and a tester', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Rebuild Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '300' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true,
    30_000,
  );
  workstationId = ws[0].id;
  const proj = await api.post('/api/projects', { data: { key: 'BAR', name: 'Build ahead rebuild' } });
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

test('A is cancelled and rebuild is chosen: the branch of B is rebuilt without the commits of A and B is checked again', async () => {
  test.setTimeout(600_000);
  const { A, B } = await stackedPair('Rebuild');
  // B was built and reviewed on A's branch; it waits for the tester, who is held by A's hanging test
  const stacked = await waitCard(
    B.ref,
    'built and reviewed ahead',
    (c) => c?.stage === 'test' && c.status === 'queued',
  );
  const wt = stacked.worktree_path!;
  // B's review shift is over on the runner too, so the rebuild is not answered as busy
  await waitRunnerFree(B.ref);
  const aCommits = commitsOf(wt, stacked.stack_base_sha!, A.ref);
  expect(aCommits, "A's commits on B's branch").toContain(stacked.stack_base_sha);
  const oldHead = stacked.head_sha!;
  const before = {
    build: await shiftIds(B.id, 'build'),
    review: await shiftIds(B.id, 'review'),
    test: await shiftIds(B.id, 'test'),
  };
  expect(before.build.length).toBeGreaterThan(0);
  expect(before.review.length).toBeGreaterThan(0);

  const cancel = await api.post(`/api/cards/${A.ref}/cancel`, { data: { reason: 'No longer needed' } });
  expect(cancel.status(), await cancel.text()).toBe(200);
  await chooseRebuild(B, stacked.stack_base_sha!);

  const done = await waitFor(
    `${B.ref} rebuilt`,
    () => decisionsOf(B.id),
    (d) => d[0]?.rebuild_state === 'done',
  );
  expect(done[0]?.rebuild_result).toMatchObject({ outcome: 'rebased' });
  const newHead = done[0]!.rebuild_result.head as string;
  expect(await rebuildCommands(B.id)).toHaveLength(1);

  // git: the branch has none of A's commits, but B's own
  expect(newHead).not.toBe(oldHead);
  for (const sha of aCommits)
    expect(isAncestor(wt, sha, newHead), `A's ${sha} is not on the new branch`).toBe(false);
  expect(git(wt, 'log', '--format=%s', 'origin/main..' + newHead)).toContain(`mock build round 1: ${B.ref}`);

  // B is back in Build, off A's branch and without the edge to A
  const back = await waitCard(B.ref, 'unstacked', (c) => c?.stack_base_card_id === null);
  expect(['build', 'review', 'test', 'finalize']).toContain(back.stage);
  expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [B.id])).toHaveLength(0);
  const note = await q(
    `SELECT 1 FROM thread_messages m JOIN threads t ON t.id=m.thread_id
      WHERE t.card_id=$1 AND m.kind='system' AND m.body LIKE '%rebuilt on the working branch without the cancelled card%'`,
    [B.id],
  );
  expect(note.length).toBeGreaterThan(0);

  // B goes through its checks again: new build, review and test shifts, and the review is of the new commits
  const fin = await waitCard(B.ref, 'checked again', (c) => c?.stage === 'finalize' && c.status === 'queued');
  for (const [stage, old] of Object.entries(before)) {
    const now = await shiftIds(B.id, stage);
    expect(
      now.filter((id) => !old.includes(id)),
      `a new ${stage} shift after the rebuild`,
    ).not.toEqual([]);
  }
  expect(isAncestor(wt, newHead, fin.reviewed_sha!), 'the review is of the rebuilt commits').toBe(true);
  for (const sha of aCommits) expect(isAncestor(wt, sha, fin.reviewed_sha!)).toBe(false);

  // B lands without A's code
  const land = await api.post(`/api/cards/${B.id}/finalize`, { data: { action: 'merge' } });
  expect(land.ok(), await land.text()).toBeTruthy();
  await waitCard(B.ref, 'landed', (c) => c?.status === 'done' && !!c.landed_at);
  expect(originSubjects().filter((s) => s.endsWith(`: ${A.ref}`))).toEqual([]);
  for (const sha of aCommits) expect(originIsAncestor(sha, 'main'), `A's ${sha} is not on main`).toBe(false);
  expect(originSubjects()).toContain(`mock build round 1: ${B.ref}`);
});

test('A is reopened and lands, then B lands normally: no rebuild, no loop, no silent wait', async () => {
  test.setTimeout(600_000);
  const { A, B } = await stackedPair('Reopen');
  const stacked = await waitCard(
    B.ref,
    'built and reviewed ahead',
    (c) => c?.stage === 'test' && c.status === 'queued',
  );
  const wt = stacked.worktree_path!;
  const aCommits = commitsOf(wt, stacked.stack_base_sha!, A.ref);
  expect(aCommits).toContain(stacked.stack_base_sha);
  const aSubjects = aCommits.map((s) => subjectOf(wt, s));

  const cancel = await api.post(`/api/cards/${A.ref}/cancel`, { data: { reason: 'Cancelled by mistake' } });
  expect(cancel.status(), await cancel.text()).toBe(200);
  const open = await waitFor(
    `${B.ref} has an open decision`,
    () => decisionsOf(B.id),
    (d) => d.length === 1 && d[0]?.state === 'open',
  );
  const deskItemId = (await waitOf(B.ref))!.on.find((l) => l.awaited === 'decision')!.deskItemId!;

  const reopen = await api.post(`/api/cards/${A.id}/reopen`, {
    data: { toStage: 'test', reason: 'e2e: needed after all' },
  });
  expect(reopen.status(), await reopen.text()).toBe(200);
  const sup = await waitFor(
    'the decision is superseded',
    () => decisionsOf(B.id),
    (d) => d.every((x) => x.state === 'superseded'),
  );
  expect(sup).toHaveLength(1);
  expect(sup[0]?.id).toBe(open[0]?.id);
  expect(await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [deskItemId])).not.toEqual([
    { status: 'open' },
  ]);

  // A is tested again (the next mock attempt passes); B is tested while stacked on A; neither lands before A
  await waitCard(A.ref, 'at finalize', (c) => c?.stage === 'finalize' && c.status === 'queued');
  await waitCard(B.ref, 'at finalize, still on A', (c) => c?.stage === 'finalize' && c.status === 'queued');
  expect((await card(B.ref))?.stack_base_card_id, `${B.ref} is still stacked on ${A.ref}`).toBe(A.id);
  const w = await waitOf(B.ref);
  expect(w?.on).toEqual([expect.objectContaining({ ref: A.ref, awaited: 'landed' })]);
  expect((await card(B.ref))?.landed_at).toBeNull();

  const finA = await api.post(`/api/cards/${A.id}/finalize`, { data: { action: 'merge' } });
  expect(finA.ok(), await finA.text()).toBeTruthy();
  const landedA = await waitCard(A.ref, 'landed', (c) => c?.status === 'done' && !!c.landed_at);

  await waitCard(B.ref, 'unstacked after A landed', (c) => c?.stack_base_card_id === null);
  await waitCard(B.ref, 'at finalize again', (c) => c?.stage === 'finalize' && c.status === 'queued');
  const finB = await api.post(`/api/cards/${B.id}/finalize`, { data: { action: 'merge' } });
  expect(finB.ok(), await finB.text()).toBeTruthy();
  const landedB = await waitCard(B.ref, 'landed', (c) => c?.status === 'done' && !!c.landed_at);
  expect(new Date(landedB.landed_at!).getTime()).toBeGreaterThanOrEqual(
    new Date(landedA.landed_at!).getTime(),
  );

  // no rebuild, no loop
  expect(await rebuildCommands(B.id), 'no rebuild was asked').toEqual([]);
  expect(await events(B.id, 'CardBranchRebuildRequested')).toEqual([]);
  expect((await card(B.ref))?.stack_conflict_onto, 'no conflict build').toBeNull();
  expect(
    (await shiftIds(B.id, 'build')).length,
    'the build ahead and at most one recheck',
  ).toBeLessThanOrEqual(2);
  const restacks = (await events(B.id, 'CardRestacked')).filter((e) => e.payload.onto?.working);
  expect(restacks, 'moved onto the working branch once').toHaveLength(1);

  // A's commits are on main once, and B's own commit too
  const subjects = originSubjects();
  for (const s of aSubjects)
    expect(
      subjects.filter((x) => x === s),
      `${s} is on main once`,
    ).toHaveLength(1);
  for (const sha of aCommits) expect(originIsAncestor(sha, 'main'), `A's ${sha} is on main`).toBe(true);
  expect(subjects.filter((x) => x === `mock build round 1: ${B.ref}`)).toHaveLength(1);
});

test('the runner answers busy: not asked again at once; the next retry pass asks again and the rebuild completes', async () => {
  test.setTimeout(600_000);
  // B's review hangs, so a shift works in B's worktree and the runner answers busy
  const { A, B } = await stackedPair('Busy', { review: ['hang', 'ok'] });
  const inReview = await waitCard(
    B.ref,
    'claimed in review',
    (c) => c?.stage === 'review' && c.status === 'claimed',
  );
  const wt = inReview.worktree_path!;
  const aCommits = commitsOf(wt, inReview.stack_base_sha!, A.ref);
  expect(aCommits).toContain(inReview.stack_base_sha);

  const cancel = await api.post(`/api/cards/${A.ref}/cancel`, { data: { reason: 'No longer needed' } });
  expect(cancel.status(), await cancel.text()).toBe(200);
  await chooseRebuild(B, inReview.stack_base_sha!);

  // the runner answered, and the answer was busy: the request stays pending, nothing was rebuilt
  const cmds = await waitFor(
    'the runner answered the first request',
    () => rebuildCommands(B.id),
    (c) => c.length === 1 && c[0]?.status === 'done',
  );
  expect(cmds).toHaveLength(1);
  const pending = (await decisionsOf(B.id))[0]!;
  expect(pending.rebuild_state).toBe('pending');
  expect(pending.rebuild_result).toBeNull();
  expect(await events(B.id, 'CardBranchRebuilt')).toEqual([]);

  // dispatcher passes ran (an unrelated card is claimed in one) and nothing asked again
  const U = await createCard('Unrelated work');
  await waitFor(
    `${U.ref} has a build shift`,
    () => shiftIds(U.id, 'build'),
    (s) => s.length > 0,
  );
  expect(await rebuildCommands(B.id), 'not asked again at once').toHaveLength(1);

  // the hanging review ends; B is not claimed and shows what it waits for
  const rel = await api.post(`/api/cards/${B.id}/release`, { data: { reason: 'e2e: end the review shift' } });
  expect(rel.ok(), await rel.text()).toBeTruthy();
  await waitCard(B.ref, 'not claimed', (c) => c?.claim_id === null);
  const passesBefore = (await shiftIds(U.id, 'review')).length + (await shiftIds(U.id, 'test')).length;
  await waitFor(
    'a further dispatcher pass',
    async () => (await shiftIds(U.id, 'review')).length + (await shiftIds(U.id, 'test')).length,
    (n) => n > passesBefore || n >= 2,
  );
  expect(await rebuildCommands(B.id), 'still not asked again before the retry pass').toHaveLength(1);
  expect((await decisionsOf(B.id))[0]?.rebuild_state).toBe('pending');
  const w = await waitFor(
    `${B.ref} shows what it waits for`,
    () => waitOf(B.ref),
    (x) => x?.on.some((l) => l.ref === A.ref && l.awaited === 'update') === true,
  );
  expect(w?.on[0]?.ref).toBe(A.ref);

  // no card of the project is claimed: moving the clock only moves the retry
  const cancelU = await api.post(`/api/cards/${U.ref}/cancel`, { data: { reason: 'e2e: not needed' } });
  expect(cancelU.status(), await cancelU.text()).toBe(200);
  await waitFor('no card of the project is claimed', cardsOfProject, (rows) =>
    rows.every((r) => r.claim_id === null),
  );

  // each clock jump past the timeout is one retry pass; the first one is expected to rebuild
  let jumps = 0;
  let state = (await decisionsOf(B.id))[0]!;
  while (state.rebuild_state !== 'done') {
    expect(jumps, 'the rebuild completes within three retry passes').toBeLessThan(3);
    jumps++;
    await advanceClock(REBUILD_TIMEOUT_MS + 60_000);
    await waitFor(
      `retry pass ${jumps} asked again`,
      () => rebuildCommands(B.id),
      (c) => c.length === jumps + 1 && c[jumps]?.status === 'done',
    );
    // the command is marked done before its outcome is stored: give the outcome a moment, a real busy answer stays pending
    state = await waitFor(
      `retry pass ${jumps} outcome stored`,
      async () => (await decisionsOf(B.id))[0]!,
      (d) => d.rebuild_state === 'done',
      10_000,
    ).catch(async () => (await decisionsOf(B.id))[0]!);
  }
  expect(await rebuildCommands(B.id), 'every new request followed a clock jump').toHaveLength(jumps + 1);
  if (jumps > 1) console.log(`busy test: the rebuild needed ${jumps} retry passes`);
  expect(state.rebuild_result).toMatchObject({ outcome: 'rebased' });
  const newHead = state.rebuild_result.head as string;
  for (const sha of aCommits) expect(isAncestor(wt, sha, newHead), `A's ${sha} is gone`).toBe(false);
  expect(git(wt, 'log', '--format=%s', `origin/main..${newHead}`)).toContain(`mock build round 1: ${B.ref}`);
  const back = await waitCard(B.ref, 'unstacked and built again', (c) => c?.stack_base_card_id === null);
  expect(back.head_sha).not.toBeNull();
  expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [B.id])).toHaveLength(0);
  await waitFor(
    `${B.ref} is built again`,
    async () => (await shiftIds(B.id, 'build')).length,
    (n) => n >= 2,
  );
});
