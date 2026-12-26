import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { q, waitFor } from '../../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT } from '../../support/env.ts';
import { git, makeRemote, pushTo, type Remote } from '../fixtures/remotes.ts';
import { addRepo, createProject, hire, newOwner, person } from '../support/flow.ts';
import { type Host, release, startHost, stopHost, waitReached } from '../support/host.ts';

// [D13] [D14] The whole line at Hands-off, with no real model: a card is filed through intake, specified, built, reviewed and
// tested by scripted agents, its branch breaks on the way (a real add/add conflict with `development`, pushed to the fixture
// origin while the builder is held), DevOps repairs it and the card is merged, with nobody acting as the owner after the intake.
//
// The branch failure is a card rebase conflict. The server files that DevOps request itself (origin `conflict`, requested by
// the system) and keeps that origin: the runner moves the card branch (`conflict-ff`) after "Resolved:". At Hands-off Ada
// follows the request and closes it as hers (`ada_closed_at`, outcome on the card) through the operator pass, which runs every
// 5 minutes of server time (the test clock is advanced to take it). She files and merges nothing herself.
// The scripted DevOps engineer is `ScenarioAdapter` (`[scn:buildgate=NAME;repair=on|off]` in the card title). The second case
// switches the repair off with the same scenario and checks the card does not reach merged.
test.describe.configure({ mode: 'serial' });

const OWNER = person('d13owner');
const hdr = { Origin: BASE_URL };
let api: APIRequestContext;
let host: Host;
let orgId: string;

let remote: Remote;
let projectId: string;

test.afterAll(async () => {
  if (host) await stopHost(host);
});

const isAncestor = (origin: string, a: string, b: string): boolean => {
  try {
    git(origin, 'merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};

interface CardInfo {
  id: string;
  ref: string;
}
interface Fault {
  card: CardInfo;
  introSeq: number;
  devSha: string;
}

/**
 * The only owner actions of the file: the intake call itself. Everything after it comes from scripted agents, the runner or the
 * server; the only thing this function does besides reading is pushing the conflicting commit to the fixture origin (another
 * person's work on `development`, not an owner action on the card) and opening the builder's gate.
 */
async function fileAndBreak(gate: string, repair: 'on' | 'off'): Promise<Fault> {
  // free text, no ticket key: the only project of the organization is the BA's mapping, and no external ticket is written back
  const title = `Hands-off repair [scn:buildgate=${gate};repair=${repair}]`;
  // After the clock jump of D13 the server closes the runner's socket (4408); the intake is refused with 409 ba_offline until
  // the runner is back. Wait for the connection, then post and retry only that one answer (the `connected` column can still
  // say true for a moment before the close is recorded).
  await waitFor(
    'the workstation is connected again',
    () =>
      q<{ connected: boolean }>(`SELECT connected FROM workstations WHERE id=$1`, [host.workstationId]).catch(
        () => [] as Array<{ connected: boolean }>,
      ),
    (r) => r[0]?.connected === true,
    60_000,
  );
  const { res } = await waitFor(
    "the BA's workstation did not come back online after the clock jump",
    async () => {
      const r = await api.post('/api/intakes', { data: { note: title } });
      const offline = r.status() === 409 && (await r.text()).includes('ba_offline');
      return { res: r, offline };
    },
    (x) => !x.offline,
    60_000,
  );
  expect(res.status(), await res.text()).toBeLessThan(300);
  // from here on the owner does nothing: every event after this one is written by an agent, the runner or the server
  const introSeq = Number(
    (await q<{ n: string }>('SELECT max(seq) AS n FROM events WHERE org_id=$1', [orgId]))[0]?.n,
  );
  const card = (
    await waitFor(
      'the card the BA drafted from the intake',
      () =>
        q<CardInfo>(`SELECT id, ref FROM cards WHERE project_id=$1 AND title LIKE $2`, [
          projectId,
          `%[scn:buildgate=${gate};%`,
        ]),
      (r) => r.length === 1,
      120_000,
    )
  )[0] as CardInfo;
  // the builder is held at its gate: the card worktree exists and the card's file is not written yet. Another person now
  // pushes the same path to `development` with other content: the rebase before test is a real add/add conflict.
  await waitReached(host.gateDir, gate, 150_000);
  const devSha = pushTo(
    remote,
    'development',
    `.guildwise-mock/${card.ref}.txt`,
    'the development side\n',
    `Change ${card.ref} on development`,
  );
  release(host.gateDir, gate);
  return { card, introSeq, devSha };
}

const conflictRequests = (cardId: string) =>
  q<{
    id: string;
    status: string;
    result_summary: string | null;
    context: { conflictMove?: { status?: string; sha?: string } } | null;
  }>(
    `SELECT id, status, result_summary, context FROM devops_requests WHERE card_id=$1 AND origin='conflict' ORDER BY created_at`,
    [cardId],
  );

/** The server clock moves forward only; the operator pass takes one organization every 5 minutes of that clock. */
const operatorPass = async (): Promise<void> => {
  const r = await api.post('/api/test/clock', { data: { advanceMs: 6 * 60_000 }, headers: hdr });
  expect(r.ok(), await r.text()).toBeTruthy();
};

const adaClose = (reqId: string) =>
  q<{ ada_closed_at: Date | null; ada_close_outcome: string | null; origin: string }>(
    `SELECT ada_closed_at, ada_close_outcome, origin FROM devops_requests WHERE id=$1`,
    [reqId],
  );

const conflictWakes = (reqId: string) =>
  q<{ reason: string; detail: Record<string, unknown> }>(
    `SELECT reason, detail FROM ceo_wakes WHERE detail->>'request'=$1`,
    [reqId],
  );

const cardRow = async (cardId: string) =>
  (
    await q<{ stage: string; status: string; merge_commit: string | null }>(
      `SELECT stage, status, finalize_result->>'mergeCommit' AS merge_commit FROM cards WHERE id=$1`,
      [cardId],
    )
  )[0];

const cardThread = async (cardId: string): Promise<string[]> =>
  (
    await q<{ body: string }>(
      `SELECT payload->>'body' AS body FROM events WHERE type='ThreadMessagePosted'
        AND payload->>'threadId' IN (SELECT id::text FROM threads WHERE card_id=$1)`,
      [cardId],
    )
  ).map((m) => m.body);

/** The owner's Desk, through the API the Desk page uses: the open items that concern this card and need an answer. */
async function deskNeedingAnswer(cardId: string): Promise<Array<{ kind: string; subkind: string | null }>> {
  const res = await api.get('/api/desk');
  expect(res.status(), await res.text()).toBe(200);
  const items = (await res.json()).items as Array<{
    kind: string;
    subkind: string | null;
    blocking: boolean;
    options: unknown[];
    affectedCardIds: string[];
    card?: { id: string } | null;
  }>;
  return items
    .filter((i) => i.card?.id === cardId || i.affectedCardIds.includes(cardId))
    .filter(
      (i) =>
        ['question', 'approval', 'escalation'].includes(i.kind) || i.blocking || (i.options?.length ?? 0) > 0,
    )
    .map((i) => ({ kind: i.kind, subkind: i.subkind }));
}

test('[D13] setup: Hands-off, Ada, a scripted runner, one project on a `development` working branch', async () => {
  api = await newOwner(OWNER);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  // every organization gets its built-in CEO (the e2e server runs without the lean team flow)
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  const cur = (await (await api.get('/api/ceo/policy')).json()).policy;
  const put = await api.put('/api/ceo/policy', {
    data: {
      policy: { ...cur, involvement: { level: 'hands_off' } },
      confirmDelegation: true,
      confirmInvolvement: true,
    },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  expect((await (await api.get('/api/ceo/policy')).json()).involvement.level).toBe('hands_off');

  remote = makeRemote('d13-repair', { 'README.md': '# toy\n' }, undefined, 'development');
  host = await startHost(api, {
    password: OWNER.password,
    name: 'd13-box',
    repoRoot: remote.repoRoot,
    policy: { devopsRequests: 'auto' },
    // many short mock shifts: the pause between the mock agent's steps is not what is tested here
    extraEnv: { AOM_MOCK_STEP_MS: '30' },
  });
  projectId = await createProject(api, 'HOR', 'Hands-off repair');
  await addRepo(api, projectId, remote.origin, 'd13-repair', 'development');
  for (const [name, roleKey, seniority] of [
    ['Bo', 'builder', 'junior'],
    ['Rae', 'reviewer', 'senior'],
    ['Tess', 'tester', 'junior'],
    ['Ben', 'ba', 'senior'],
  ] as const)
    await hire(api, { name, roleKey, seniority, workstationId: host.workstationId, projectId });
  await waitFor(
    'the workstation holds the repository',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    60_000,
  );
});

test('[D13] hands-off: a card filed through intake is merged after DevOps repairs its conflict with development', async () => {
  test.setTimeout(300_000);
  const { card, introSeq, devSha } = await fileAndBreak('hor', 'on');

  // the card reaches merged, with nobody acting for the owner
  const merged = await waitFor(
    'the card is done with a merge commit',
    () => cardRow(card.id),
    (c) => c?.status === 'done' && !!c.merge_commit,
    240_000,
  );
  const mergeCommit = merged?.merge_commit as string;

  // AC1: the merge commit is on development of the origin (checked with git), and so are both repair commits
  expect(isAncestor(remote.origin, mergeCommit, 'development'), 'merge commit is on development').toBe(true);
  expect(
    isAncestor(remote.origin, devSha, mergeCommit),
    'the development-side commit is under the merge',
  ).toBe(true);
  const reqs = await conflictRequests(card.id);
  expect(reqs, 'exactly one conflict request for the card').toHaveLength(1);
  const move = reqs[0]?.context?.conflictMove;
  expect(move?.status).toBe('applied');
  expect(
    isAncestor(remote.origin, move?.sha as string, 'development'),
    'the resolution commit is on development',
  ).toBe(true);

  // AC2: the request is closed (done), its outcome is on the card
  expect(reqs[0]?.status).toBe('done');
  expect(reqs[0]?.result_summary).toMatch(/^Resolved:/);
  expect(reqs[0]?.result_summary).toContain('Applied: the runner moved');
  expect(
    (await cardThread(card.id)).some((b) => b.startsWith("The runner applied DevOps's resolution")),
  ).toBe(true);

  // Ada follows the request and closes it as hers; the origin stays 'conflict' (one operator pass per 5 minutes of server time)
  const reqId = reqs[0]?.id as string;
  const closed = await waitFor(
    'Ada closed the conflict request',
    async () => {
      await operatorPass();
      return adaClose(reqId);
    },
    (r) => !!r[0]?.ada_closed_at,
    90_000,
  );
  expect(closed[0]?.origin).toBe('conflict');
  expect(closed[0]?.ada_close_outcome).toBe('fixed');
  expect(
    (await cardThread(card.id)).some((b) => b.includes(`closed DevOps request ${reqId.slice(0, 8)}: fixed`)),
    'the card thread shows the close',
  ).toBe(true);
  expect(
    await q(`SELECT 1 FROM desk_items WHERE card_id=$1 AND status='open' AND subkind='conflict_attempt'`, [
      card.id,
    ]),
    'no open conflict notice',
  ).toHaveLength(0);

  // AC3: nothing that needed an answer from the owner was ever left open for this card
  expect(await deskNeedingAnswer(card.id)).toEqual([]);
  expect(
    await q(`SELECT 1 FROM desk_items WHERE card_id=$1 AND status='open' AND subkind='conflict_unresolved'`, [
      card.id,
    ]),
  ).toHaveLength(0);

  // AC4: no event of a user (the owner) after the intake call
  const byUser = await q<{ type: string }>(
    `SELECT type FROM events WHERE org_id=$1 AND seq>$2 AND actor_kind='user'`,
    [orgId, introSeq],
  );
  expect(
    byUser.map((e) => e.type),
    'events written by a user after the intake',
  ).toEqual([]);
});

test('[D14] hands-off: with the repair switched off the same card is not merged', async () => {
  test.setTimeout(300_000);
  const { card, introSeq, devSha } = await fileAndBreak('hof', 'off');

  // DevOps is asked and reports "Not resolved:" (a second attempt and then the Desk escalation follow; the test does not wait for them)
  const first = await waitFor(
    'DevOps reported on the conflict',
    () => conflictRequests(card.id),
    (r) => r.some((x) => x.status === 'done' || x.status === 'failed'),
    240_000,
  );

  // AC5: no resolution was applied and the card is not merged
  expect(first.length).toBeGreaterThanOrEqual(1);
  for (const r of first.filter((x) => x.status === 'done' || x.status === 'failed')) {
    expect(r.result_summary ?? '').toMatch(/^Not resolved:/);
    expect(r.context?.conflictMove?.status ?? null).not.toBe('applied');
  }
  const c = await cardRow(card.id);
  expect(c?.status).not.toBe('done');
  expect(c?.merge_commit ?? null).toBeNull();
  expect(
    git(remote.origin, 'ls-tree', '-r', '--name-only', 'development'),
    'no file of the card build reached development',
  ).not.toContain(`${card.ref}.test.txt`);
  expect(isAncestor(remote.origin, devSha, 'development')).toBe(true);

  // Ada follows the failed attempt: the server closes it as not fixed and she is woken exactly once, however many passes run
  const reqId = (first.find((x) => x.status === 'done' || x.status === 'failed') as { id: string }).id;
  await waitFor(
    'Ada closed the failed conflict request as not fixed',
    async () => {
      await operatorPass();
      return adaClose(reqId);
    },
    (r) => !!r[0]?.ada_closed_at,
    90_000,
  );
  expect((await adaClose(reqId))[0]?.ada_close_outcome).toBe('not_fixed');
  expect((await adaClose(reqId))[0]?.origin).toBe('conflict');
  await operatorPass();
  await operatorPass();
  const wakes = await conflictWakes(reqId);
  expect(wakes, 'exactly one wake for the failed attempt').toHaveLength(1);
  expect(wakes[0]?.reason).toBe('operator_stuck');
  expect(JSON.stringify(wakes[0]?.detail)).toContain('conflict_failed');
  const thread = await cardThread(card.id);
  expect(
    thread.some((b) => /attempt 2 of 2/i.test(b) || b.includes(`closed DevOps request ${reqId.slice(0, 8)}`)),
    'the second attempt or Ada decision is on the card thread',
  ).toBe(true);

  // the owner still did nothing after the intake
  const byUser = await q<{ type: string }>(
    `SELECT type FROM events WHERE org_id=$1 AND seq>$2 AND actor_kind='user'`,
    [orgId, introSeq],
  );
  expect(byUser.map((e) => e.type)).toEqual([]);
});
