import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept, storagePath } from '../support/api.ts';
import { pool, q, TEST_OR_LATER, transitionsFor, waitFor, waitForCardsInStage } from '../support/db.ts';
import { ADMIN, BASE_URL, MEMBER, OTHER, paths, shotPath } from '../support/env.ts';
import { killRunner, startRunner } from '../support/runner.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

test.describe.configure({ mode: 'serial' });
test.use({ storageState: storagePath('member') });

let page: Page;
let api: APIRequestContext;
let projectId: string;
let repoId: string;

const SPEC = {
  context: 'The toy project needs a feature.',
  requirements: 'Add the thing.',
  acceptanceCriteria: ['It works', 'It is tested'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext({ storageState: storagePath('member') })).newPage();
  api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  const toy = projects.find((p: { key: string }) => p.key === 'TOY');
  projectId = toy.id;
  repoId = (await (await api.get(`/api/projects/${projectId}`)).json()).repos[0].id;
});

test.afterAll(async () => {
  await pool.end();
});

/** Creates + specifies a card over the API (the UI form is exercised for TOY-1). */
async function createCard(title: string, mock?: Record<string, string[]>): Promise<string> {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge', // the API takes pr or merge (push_branch was retired)
      fields: { ...SPEC, ...(mock ? { mock } : {}) },
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  expect(body.missing ?? []).toEqual([]);
  return body.card.ref as string;
}

async function waitHanging(shiftId: string): Promise<void> {
  await waitFor(
    `mock shift ${shiftId} hanging`,
    async () => {
      try {
        return readFileSync(`${paths.runnerData}/logs/shifts/${shiftId}.jsonl`, 'utf8');
      } catch {
        return '';
      }
    },
    (log) => log.includes('mock hanging'),
    120_000,
  );
}

const column = (ref: string) => page.getByTestId(`card-tile-${ref}`);

async function openBoard(): Promise<void> {
  await page.goto('/p/TOY/board');
  await expect(page.getByTestId('board')).toBeVisible();
}

/** No card is ever held by two agents: replay card_transitions and check the claim holder. */
async function assertExclusiveClaims(refs: string[]): Promise<void> {
  for (const ref of refs) {
    let holder: string | null = null;
    for (const t of await transitionsFor(ref)) {
      if (t.to_status === 'claimed') {
        expect(holder, `${ref} claimed by ${t.agent_id} while held by ${holder}`).toBeNull();
        holder = t.agent_id;
      } else {
        holder = null;
      }
    }
  }
}

test('AC3: hire two builders and a reviewer (mock runtime); the hire form has no role limits', async () => {
  await page.goto('/agents');
  const hire = async (role: string, name: string, seniority?: string) => {
    await page.getByRole('button', { name: 'Hire agent' }).first().click();
    const form = page.getByRole('form', { name: 'Hire agent' });
    await form.getByLabel('Role', { exact: true }).selectOption({ label: role });
    if (seniority) await form.getByLabel('Seniority').selectOption(seniority);
    await form.getByLabel('Runtime').selectOption('mock');
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('button', { name: 'Hire', exact: true }).click();
    await expect(page.getByTestId(`agent-${name}`)).toBeVisible();
  };
  await hire('Builder', 'Alan');
  await hire('Builder', 'Grace');
  await hire('Reviewer', 'Linus', 'senior');

  // M9 removed the first-run cap: the form offers every role and no limits are shown.
  await page.getByRole('button', { name: 'Hire agent' }).first().click();
  const form = page.getByRole('form', { name: 'Hire agent' });
  await expect(form.getByRole('option', { name: 'Builder', exact: true })).toBeEnabled();
  await expect(page.getByTestId('hire-caps')).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('AC4: create TOY-1 with all required fields and a mock script, then specify it', async () => {
  // the completion action is an expert-mode control (simple mode hides it): switch expert mode on for this form only
  expect((await api.put('/api/auth/git-expert', { data: { enabled: true } })).ok()).toBe(true);
  await page.goto('/cards/new');
  const form = page.getByRole('form', { name: 'New card' });
  await form.getByLabel('Title', { exact: true }).fill('Add the thing');
  await form.getByLabel('Repository').selectOption({ label: 'toy' });
  await form.getByLabel('Context', { exact: true }).fill(SPEC.context);
  await form.getByLabel('Requirements').fill(SPEC.requirements);
  await form.getByLabel('Acceptance criteria').fill(SPEC.acceptanceCriteria.join('\n'));
  await form.getByLabel('Affected areas').fill(SPEC.affectedAreas);
  await form.getByLabel('Constraints').fill(SPEC.constraints);
  await form.getByLabel('Test plan').fill(SPEC.testPlan);
  await form.getByLabel('Mock script').fill('{"review":["changes","ok"]}');
  await form.getByRole('button', { name: 'Specify', exact: true }).click();
  await expect(page).toHaveURL(/\/cards\/TOY-1$/);
  expect((await api.put('/api/auth/git-expert', { data: { enabled: false } })).ok()).toBe(true);
  const row = (await q('SELECT status, stage, fields FROM cards WHERE ref=$1', ['TOY-1']))[0];
  expect(['queued', 'claimed']).toContain(row?.status);
  expect(row?.fields).toMatchObject({ mock: { review: ['changes', 'ok'] } });
});

test('AC4 (negative): an incomplete card cannot be specified; the UI lists what is missing', async () => {
  // Server-side check through the card page: a draft with only a title.
  const res = await api.post('/api/cards', {
    data: { projectId, title: 'Incomplete draft', cardType: 'feature' },
  });
  expect(res.status()).toBe(201);
  const ref = (await res.json()).card.ref as string;
  const direct = await api.post(`/api/cards/${ref}/specify`);
  expect(direct.status()).toBe(422);
  expect((await direct.json()).error.code).toBe('missing_fields');
  await page.goto(`/cards/${ref}`);
  await page.getByRole('button', { name: 'Specify', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Missing' })).toContainText('Requirements');
  // Creating with specify:true and missing fields saves a draft and reports what is missing.
  const partial = await api.post('/api/cards', {
    data: { projectId, title: 'Partial', cardType: 'feature', specify: true },
  });
  expect(partial.status()).toBe(201);
  expect((await partial.json()).missing.length).toBeGreaterThan(0);
  await api.post(`/api/cards/${ref}/cancel`, { data: { reason: 'e2e cleanup' } });
  await api.post(`/api/cards/${(await partial.json()).card.ref}/cancel`, { data: { reason: 'e2e cleanup' } });
});

test('AC4c: a draft can be edited on its card page; the edit is in the timeline; a closed card cannot be edited', async () => {
  const res = await api.post('/api/cards', {
    data: { projectId, title: 'Typo in the titel', cardType: 'feature', fields: { context: 'old context' } },
  });
  expect(res.status()).toBe(201);
  const ref = (await res.json()).card.ref as string;
  await page.goto(`/cards/${ref}`);
  await page.getByTestId('edit-card').click();
  const form = page.getByRole('form', { name: 'Edit card' });
  await expect(form.getByLabel('Title', { exact: true })).toHaveValue('Typo in the titel');
  await expect(form.getByLabel('Context', { exact: true })).toHaveValue('old context');
  await form.getByLabel('Title', { exact: true }).fill('');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(form.getByText('Title is required')).toBeVisible();
  await form.getByLabel('Title', { exact: true }).fill('Fixed the title');
  await form.getByLabel('Requirements').fill('Now with requirements');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`${ref} Fixed the title`) })).toBeVisible();
  await expect(page.getByText('Now with requirements')).toBeVisible();
  await expect(
    page.getByTestId('timeline-activity').filter({ hasText: 'Edited title, requirements' }),
  ).toBeVisible();
  const row = (await q('SELECT title, fields FROM cards WHERE ref=$1', [ref]))[0];
  expect(row?.title).toBe('Fixed the title');
  // a closed card is refused by the server and the page offers no Edit (a claimed card: server suite)
  await api.post(`/api/cards/${ref}/cancel`, { data: { reason: 'e2e cleanup' } });
  const closed = await api.patch(`/api/cards/${ref}`, { data: { title: 'Too late' } });
  expect(closed.status()).toBe(409);
  await expect(page.getByTestId('edit-card')).toHaveCount(0);
});

/** Number of stage changes a card has made so far (from the persisted transitions). */
async function hopCount(ref: string): Promise<number> {
  return (await transitionsFor(ref)).filter((t) => t.from_stage && t.from_stage !== t.to_stage).length;
}

/**
 * The tile (with the badge, when given) is in the column, or the card has already made `movedOnAfter` stage changes,
 * that is it went through that column and left it before the page looked. Waits as long as neither holds.
 */
async function seenOrMovedOn(
  columnName: string,
  ref: string,
  movedOnAfter: number,
  badge?: string,
): Promise<void> {
  // The test's own limit follows the time spent here (as with waitFor).
  await withWaitBudget(240_000, () =>
    expect
      .poll(
        async () => {
          let tile = page.getByTestId(`column-${columnName}`).getByTestId(`card-tile-${ref}`);
          if (badge) tile = tile.getByTitle(badge);
          if ((await tile.count()) > 0) return 'seen';
          return (await hopCount(ref)) >= movedOnAfter ? 'moved on' : 'waiting';
        },
        {
          message: `${ref} in the ${columnName} column (or moved on)`,
          timeout: 240_000,
          intervals: [250, 500, 1000],
        },
      )
      .not.toBe('waiting'),
  );
}

test('AC5: TOY-1 goes In progress -> Review -> Rework -> Review -> Test with two build handoffs', async () => {
  await openBoard();
  // Live board: the tile appears in the In progress column with a builder, within 30 s, without reloading.
  await expect(page.getByTestId('column-In progress').getByTestId('card-tile-TOY-1')).toBeVisible({
    timeout: 30_000,
  });
  await expect(column('TOY-1').getByTestId('tile-assignee')).toBeVisible();
  // The card leaves each column quickly on a slow machine, so a tile can only be looked for while the card is still
  // there: the board must show it, or the persisted transitions must already show the card moved on.
  await seenOrMovedOn('Review', 'TOY-1', 3);
  // Rework: the bounced card is queued in the Rework column for a fraction of a second (the dispatcher hands it
  // straight back to the same builder), then shows in In progress carrying the rework-round badge.
  await seenOrMovedOn('In progress', 'TOY-1', 4, 'Rework round');
  await page.screenshot({ path: shotPath('board-rework.png') });
  await seenOrMovedOn('Review', 'TOY-1', 5);
  // Test is final here, so the tile stays once it is there.
  await withWaitBudget(180_000, () =>
    expect(page.getByTestId('column-Test').getByTestId('card-tile-TOY-1')).toBeVisible({
      timeout: 180_000,
    }),
  );
  await page.screenshot({ path: shotPath('board-test-column.png') });

  const stages = (await transitionsFor('TOY-1')).map(
    (t) => `${t.from_stage ?? 'new'}>${t.to_stage}:${t.to_status}`,
  );
  // build -> review -> build (rework) -> review -> test, each hop through a claim.
  const hops = (await transitionsFor('TOY-1'))
    .filter((t) => t.from_stage && t.from_stage !== t.to_stage)
    .map((t) => `${t.from_stage}>${t.to_stage}`);
  expect(hops, stages.join(', ')).toEqual([
    'spec>build',
    'build>review',
    'review>build',
    'build>review',
    'review>test',
  ]);

  await page.goto('/cards/TOY-1');
  const handoffs = page.getByTestId('handoff');
  await expect(handoffs.filter({ hasText: 'build: handoff' })).toHaveCount(2);
  await expect(handoffs.filter({ hasText: 'review: changes' })).toHaveCount(1);
  await expect(handoffs.filter({ hasText: 'review: approve' })).toHaveCount(1);
  await expect(page.getByTestId('handoff-review').filter({ hasText: 'missed requirement' })).toBeVisible();
  // Same builder both times.
  const builders = await q<{ agent_id: string }>(
    `SELECT DISTINCT t.agent_id FROM card_transitions t JOIN cards c ON c.id=t.card_id
      WHERE c.ref='TOY-1' AND t.to_status='claimed' AND t.to_stage='build'`,
  );
  expect(builders).toHaveLength(1);

  // The card branch exists in the worktree with the mock commits.
  const card = (
    await q<{ branch_name: string; worktree_path: string }>(
      'SELECT branch_name, worktree_path FROM cards WHERE ref=$1',
      ['TOY-1'],
    )
  )[0];
  expect(card?.branch_name).toMatch(/^guildwise\/toy-1-/);
  // the card's branch is shown in expert mode only
  expect((await api.put('/api/auth/git-expert', { data: { enabled: true } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByText(card?.branch_name ?? '').first()).toBeVisible();
  expect((await api.put('/api/auth/git-expert', { data: { enabled: false } })).ok()).toBe(true);
  expect(existsSync(card?.worktree_path ?? '/nonexistent')).toBeTruthy();
  const log = execFileSync('git', ['-C', card?.worktree_path ?? '', 'log', '--format=%s', 'main..HEAD'], {
    encoding: 'utf8',
  });
  expect(log).toContain('mock build round 1: TOY-1');
  expect(log).toContain('mock build round 2: TOY-1');
  const branches = execFileSync('git', ['-C', paths.toyClone, 'branch', '--list', 'guildwise/toy-1-*'], {
    encoding: 'utf8',
  });
  expect(branches).toContain('guildwise/toy-1-');
  await assertExclusiveClaims(['TOY-1']);
});

test('AC6: two cards specified at once are claimed by two different builders concurrently', async () => {
  const [a, b] = await Promise.all([createCard('Concurrent A'), createCard('Concurrent B')]);
  // Both shifts held their card at the same time. The claims are read from the persisted transitions (a claim and the
  // move that ends it), so a slow machine cannot miss the moment both were claimed.
  const claimed = await waitFor(
    'both cards claimed at once by different builders',
    async () => {
      const spans: { agent: string | null; from: number; to: number }[] = [];
      for (const ref of [a, b]) {
        const ts = await transitionsFor(ref);
        const i = ts.findIndex((t) => t.to_status === 'claimed' && t.to_stage === 'build');
        const first = ts[i];
        if (!first) return [];
        const end = ts.slice(i + 1).find((t) => t.to_status !== 'claimed' || t.to_stage !== 'build');
        spans.push({
          agent: first.agent_id,
          from: first.at.getTime(),
          to: end ? end.at.getTime() : Number.POSITIVE_INFINITY,
        });
      }
      const [x, y] = spans;
      return x && y && x.from < y.to && y.from < x.to ? spans : [];
    },
    (r) => r.length === 2,
    90_000,
  );
  expect(new Set(claimed.map((r) => r.agent)).size).toBe(2);
  await openBoard();
  await seenOrMovedOn('In progress', a, 2);
  await seenOrMovedOn('In progress', b, 2);
  await page.screenshot({ path: shotPath('board-concurrent.png') });

  // Let both finish their pipeline so the next tests start from an idle fleet. Under load this takes longer, not
  // differently (no tester is hired, so the reviewer tests: Test or any later stage counts), so wait while the cards
  // still move, under one limit.
  await waitForCardsInStage('both cards reach Test or later', [a, b], TEST_OR_LATER);
  await assertExclusiveClaims(['TOY-1', a, b]);
  // And across everything so far: no card has two holders at any time.
  const dup = await q(
    `SELECT card_id FROM card_transitions WHERE to_status='claimed' GROUP BY card_id, event_seq HAVING count(*) > 1`,
  );
  expect(dup).toHaveLength(0);
});

test('AC7a: killing the runner mid-shift and restarting it within the lease keeps the claim', async () => {
  const ref = await createCard('Survives a runner restart', { build: ['hang', 'ok'] });
  const before = await waitFor(
    'card claimed with a running shift',
    () =>
      q<{ claim_id: string; claimed_by_agent_id: string; claim_shift_id: string; status: string }>(
        `SELECT c.claim_id, c.claimed_by_agent_id, c.claim_shift_id, s.status FROM cards c JOIN shifts s ON s.id=c.claim_shift_id WHERE c.ref=$1 AND c.claim_id IS NOT NULL`,
        [ref],
      ),
    (r) => r[0]?.status === 'running',
  );
  // The mock records its attempt number early; wait until it is demonstrably hanging so the restart sees attempt 2.
  await waitHanging(before[0]?.claim_shift_id ?? '');
  killRunner('SIGKILL');
  startRunner();
  await waitFor(
    'card advanced to review by the same agent after the restart',
    () => q<{ stage: string }>('SELECT stage FROM cards WHERE ref=$1', [ref]),
    (r) => r[0]?.stage === 'review' || r[0]?.stage === 'test',
    240_000,
  );
  const trans = await transitionsFor(ref);
  // The claim was never released in between: the first transition after the claim is the handoff to review.
  const claimIdx = trans.findIndex((t) => t.to_status === 'claimed' && t.to_stage === 'build');
  expect(trans[claimIdx]?.agent_id).toBe(before[0]?.claimed_by_agent_id);
  expect(trans[claimIdx + 1]?.to_stage).toBe('review');
  const reasons = await q<{ reason: string }>(
    `SELECT payload->>'reason' AS reason FROM events WHERE type='ClaimReleased' AND payload->>'cardId' = (SELECT id::text FROM cards WHERE ref=$1)`,
    [ref],
  );
  expect(reasons.map((r) => r.reason)).not.toContain('runner_lost_shift');
  const shifts = await q(
    `SELECT id FROM shifts WHERE card_id=(SELECT id FROM cards WHERE ref=$1) AND stage='build'`,
    [ref],
  );
  expect(shifts).toHaveLength(1); // the same shift continued
});

test('AC8: firing a builder holding a card releases it and another builder claims it', async () => {
  const ref = await createCard('Fire the holder', { build: ['hang', 'ok'] });
  const first = await waitFor(
    'card claimed',
    () =>
      q<{ claimed_by_agent_id: string; name: string }>(
        `SELECT c.claimed_by_agent_id, a.name FROM cards c JOIN agents a ON a.id=c.claimed_by_agent_id WHERE c.ref=$1 AND c.claim_id IS NOT NULL`,
        [ref],
      ),
    (r) => r.length === 1,
  );
  // Wait for the observable precondition (the first shift is really running, hanging) instead of racing it.
  const running = await waitFor(
    'the first shift is running',
    () =>
      q<{ id: string; status: string }>(
        `SELECT s.id, s.status FROM shifts s JOIN cards c ON c.id=s.card_id WHERE c.ref=$1 AND s.agent_id=$2 AND s.ended_at IS NULL`,
        [ref, first[0]?.claimed_by_agent_id],
      ),
    (r) => r.some((x) => x.status === 'running'),
    240_000,
  );
  // The stand-in counts its attempt after the shift is running; fire only once it is demonstrably hanging, so the
  // next builder gets attempt 2 ('ok') and not the first attempt again.
  await waitHanging(running.find((x) => x.status === 'running')?.id ?? '');
  await page.goto('/agents');
  await page.getByRole('button', { name: `Fire ${first[0]?.name}` }).click();
  await expect(page.getByTestId('fire-releases')).toContainText(ref);
  await page.getByRole('dialog').getByRole('button', { name: /fire/i }).last().click();
  const holder = await waitFor(
    'another builder holds the card or finished it',
    () =>
      q<{ agent_id: string | null }>(
        `SELECT t.agent_id FROM card_transitions t JOIN cards c ON c.id=t.card_id WHERE c.ref=$1 AND t.to_status='claimed' ORDER BY t.id`,
        [ref],
      ),
    (r) => r.length >= 2,
    240_000,
  );
  expect(holder[1]?.agent_id).not.toBe(first[0]?.claimed_by_agent_id);
  const released = await transitionsFor(ref);
  expect(
    released.some(
      (t) =>
        t.reason.toLowerCase().includes('retire') ||
        t.reason.toLowerCase().includes('fire') ||
        t.to_status === 'queued',
    ),
  ).toBeTruthy();
  await assertExclusiveClaims([ref]);
  // The second builder must finish the build (attempt 2 is 'ok'). If it hangs, the first attempt was never counted
  // and no free builder is left for the next test: fail here, not later.
  await waitFor(
    `${ref}: the second builder finished the build (it would hang if the first attempt was not counted)`,
    () => q<{ stage: string }>('SELECT stage FROM cards WHERE ref=$1', [ref]),
    (r) => r[0]?.stage === 'review' || r[0]?.stage === 'test',
    240_000,
  );
  const count = readFileSync(`${paths.runnerData}/mock-state/${ref}.build.count`, 'utf8').trim();
  expect(count, 'both build attempts of the stand-in were counted').toBe('2');
});

test("AC9: a second user sees none of the first user's projects, cards or agents (UI and API)", async ({
  browser,
}) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OTHER);
  const other = await apiAs(OTHER.email, OTHER.password);
  expect((await (await other.get('/api/projects')).json()).projects).toEqual([]);
  expect((await (await other.get('/api/agents')).json()).agents).toEqual([]);
  expect((await (await other.get('/api/workstations')).json()).workstations).toEqual([]);
  const board = await other.get(`/api/board?projectId=${projectId}`);
  expect([403, 404]).toContain(board.status());
  expect([403, 404]).toContain((await other.get('/api/cards/TOY-1')).status());
  expect([403, 404]).toContain((await other.get(`/api/projects/${projectId}`)).status());

  const ctx = await browser.newContext({ storageState: undefined });
  const p = await ctx.newPage();
  await p.goto('/login');
  await p.getByLabel('Email').fill(OTHER.email);
  await p.getByLabel('Password').fill(OTHER.password);
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  // a new organization with no project lands on the bare setup page; open the screens directly
  await p.waitForURL((u) => u.pathname !== '/login');
  await p.goto('/projects');
  await expect(p.getByText('TOY')).toHaveCount(0);
  await p.goto('/agents');
  // the first-run state of a Team with no project and no agent (board w-17)
  await expect(p.getByText('So far it is you and Ada')).toBeVisible();
  await expect(p.getByTestId('agent-Ada')).toHaveCount(0);
  await p.goto('/cards/TOY-1');
  await expect(p.getByText('Add the thing')).toHaveCount(0);
  await ctx.close();
});

test('AC7b: runner killed and the server clock advanced 1 h requeues the card with the last handoff attached', async () => {
  const ref = await createCard('Lease expiry', { review: ['changes'], build: ['ok', 'hang'] });
  const hung = await waitFor(
    'second build shift running (after a review bounce)',
    () =>
      q<{ rework_round: number; status: string }>(
        `SELECT c.rework_round, c.status FROM cards c JOIN shifts s ON s.id=c.claim_shift_id AND s.status='running' WHERE c.ref=$1 AND c.stage='build'`,
        [ref],
      ),
    (r) => (r[0]?.rework_round ?? 0) >= 1,
    300_000,
  );
  expect(hung[0]?.status).toBe('claimed');
  const shiftNow = await q<{ claim_shift_id: string }>('SELECT claim_shift_id FROM cards WHERE ref=$1', [
    ref,
  ]);
  await waitHanging(shiftNow[0]?.claim_shift_id ?? '');
  killRunner('SIGKILL');
  const adv = await fetch(`${BASE_URL}/api/test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL },
    body: JSON.stringify({ advanceMs: 3_600_000 + 60_000 }),
  });
  expect(adv.ok).toBeTruthy();
  const row = await waitFor(
    'card requeued',
    () =>
      q<{ status: string; stage: string; claim_id: string | null }>(
        'SELECT status, stage, claim_id FROM cards WHERE ref=$1',
        [ref],
      ),
    (r) => r[0]?.status === 'queued',
    120_000,
  );
  expect(row[0]).toMatchObject({ stage: 'build', claim_id: null });
  const rel = await q<{ reason: string; last: string | null }>(
    `SELECT payload->>'reason' AS reason, payload->>'lastHandoffId' AS last FROM events
      WHERE type='ClaimReleased' AND payload->>'cardId'=(SELECT id::text FROM cards WHERE ref=$1) ORDER BY seq DESC LIMIT 1`,
    [ref],
  );
  expect(rel[0]?.reason).toBe('lease_expired');
  expect(rel[0]?.last).toBeTruthy();
  await page.goto(`/cards/${ref}`);
  await expect(page.getByTestId('thread')).toContainText(/last handoff/i);
  await expect(page.getByTestId('card-column')).toContainText('Rework'); // bounced once, so it sits in the Rework column
});
