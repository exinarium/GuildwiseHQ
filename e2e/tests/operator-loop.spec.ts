import { execFileSync } from 'node:child_process';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

/**
 * Ada as the operator (GW2-07): inside the signal sweep, once per organization every few minutes, Ada checks the board and
 * acts within the owner's involvement level. The owner is at Check-ins: a claim with no activity for hours is put back, a
 * complete draft nobody holds is started (a person's own draft is not), an environment problem an agent reported goes to
 * DevOps as Ada's request, and a second pass does nothing again. None of it asks the owner anything. The daily report on
 * the Desk has a "What I did" section listing each action with its card or request and the reason. At Hands-on the next
 * pass only reports; back at Check-ins it acts, with no restart.
 *
 * One owner of their own organization, the built-in CEO, a paired (not started) mock workstation whose DevOps engineer takes
 * the environment request. The server clock is moved forward to reach the thresholds (2 hours idle, 30 minutes quiet).
 */
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: runEmail('operator'),
  name: 'E2E Operator Owner',
  password: 'operator-password-12345',
};
const HOME = paths.runnerHome('operator');
const hdr = { Origin: BASE_URL };

let api: APIRequestContext;
let page: Page;
let orgId: string;
let adaId: string;
let projectId: string;
let workstationId: string;
let repoId: string;
const seeded = {
  idle: { id: '', ref: '' },
  ready: { id: '', ref: '' },
  held: { id: '', ref: '' },
  thin: { id: '', ref: '' },
  env: '',
};

const FIELDS = {
  context: 'The operator page lists what Ada did.',
  requirements: 'Show the list.',
  acceptanceCriteria: ['The list is shown'],
  affectedAreas: 'src/',
  constraints: 'none',
  testPlan: 'Open the page',
};

/** Moves the server clock and runs the housekeeping (the signal sweep, so the operator pass) at once. */
const advance = async (ms: number): Promise<Date> => {
  const r = await api.post('/api/test/clock', { data: { advanceMs: ms } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return new Date((await r.json()).now as string);
};
/** One operator pass: past the operator interval (5 minutes). */
const pass = () => advance(6 * 60_000);

const setLevel = async (level: 'hands_on' | 'check_ins' | 'hands_off') => {
  const cur = await api.get('/api/ceo/policy');
  expect(cur.status(), await cur.text()).toBe(200);
  const policy = (await cur.json()).policy;
  const put = await api.put('/api/ceo/policy', {
    data: {
      policy: { ...policy, involvement: { level } },
      confirmDelegation: true,
      confirmInvolvement: true,
    },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  expect((await (await api.get('/api/ceo/policy')).json()).involvement.level).toBe(level);
};

const createCard = async (title: string, specify: boolean, fields: Record<string, unknown> = FIELDS) => {
  const res = await api.post('/api/cards', {
    data: { projectId, repoId, title, cardType: 'feature', completionAction: 'merge', fields, specify },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).card as { id: string; ref: string };
};

/** A card claimed by an agent three hours ago (server time) with no shift since. */
const idleClaim = async (title: string, now: Date) => {
  const c = await createCard(title, false);
  await q(
    `UPDATE cards SET status='claimed', claim_id=gen_random_uuid(), claimed_by_agent_id=$2, claimed_at=$3 WHERE id=$1`,
    [c.id, adaId, new Date(now.getTime() - 3 * 3_600_000)],
  );
  return c;
};

/** The first event of the card says an agent (the BA) made it, the way a draft from a scoping task starts. */
const madeByAgent = async (cardId: string) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // seeding only: the event log is append-only, the trigger is skipped for this one row
    await client.query(`SET LOCAL session_replication_role = 'replica'`);
    await client.query(
      `UPDATE events SET actor_kind='agent', actor_id=$2 WHERE type='CardCreated' AND payload->>'cardId'=$1`,
      [cardId, adaId],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

const logRows = (key: string) =>
  q<{ id: string; outcome: string; kind: string; status: string; ceo_action_id: string | null }>(
    `SELECT id, outcome, kind, status, ceo_action_id FROM ceo_operator_log WHERE org_id=$1 AND key LIKE $2 ORDER BY first_seen_at`,
    [orgId, key],
  );
const cardRow = async (id: string) =>
  (
    await q<{ status: string; stage: string; claim_id: string | null }>(
      'SELECT status, stage, claim_id FROM cards WHERE id=$1',
      [id],
    )
  )[0]!;
const openOwnerQuestions = () =>
  q<{ id: string; title: string; subkind: string | null }>(
    `SELECT id, title, subkind FROM desk_items WHERE org_id=$1 AND kind='question' AND status='open'`,
    [orgId],
  );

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
  await pool.end();
});

test('setup: Ada active, the owner at Check-ins, a paired workstation with its DevOps engineer, project OPL', async () => {
  const ceo = (
    await q<{ enabled: boolean; paused: boolean; agent_id: string | null }>(
      'SELECT enabled, paused, agent_id FROM ceo_settings WHERE org_id=$1',
      [orgId],
    )
  )[0];
  expect(ceo, 'the organization has its CEO').toBeTruthy();
  expect(ceo).toMatchObject({ enabled: true, paused: false });
  adaId = ceo!.agent_id as string;
  expect(adaId).toBeTruthy();
  // the owner's reporting clock is UTC, so the report time below is plain
  await q(`UPDATE users SET timezone='UTC' WHERE email=$1`, [OWNER.email]);
  await setLevel('check_ins');

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Operator Box', HOME);
  const ws = await waitFor(
    'the workstation is paired',
    async () => (await (await api.get('/api/workstations')).json()).workstations as Array<{ id: string }>,
    (w) => w.length === 1,
    30_000,
  );
  workstationId = ws[0]!.id;
  await waitFor(
    'its DevOps engineer',
    () =>
      q(`SELECT id FROM agents WHERE is_devops AND status='active' AND workstation_id=$1 AND org_id=$2`, [
        workstationId,
        orgId,
      ]),
    (r) => r.length === 1,
    30_000,
  );

  const proj = await api.post('/api/projects', { data: { key: 'OPL', name: 'Operator project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id as string;
  expect(projectId).toBeTruthy();
  // the project's repository (a card needs one before it can be specified)
  repoId = (
    await q<{ id: string }>(
      `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
       VALUES (gen_random_uuid(),$1,'opl','git@github.com:acme/opl.git','github.com/acme/opl','main','github') RETURNING id`,
      [projectId],
    )
  )[0]!.id;
});

test('at Check-ins Ada puts back an idle claim, starts a complete agent draft, sends an environment problem to DevOps, once', async () => {
  const now = await advance(0);
  seeded.idle = await idleClaim('Idle claim nobody works on', now);
  seeded.ready = await createCard('Complete draft from the BA', false);
  await madeByAgent(seeded.ready.id);
  seeded.held = await createCard('The owner’s own draft', false);
  // an agent draft that still misses its requirements and acceptance criteria: underspecified, so not started
  seeded.thin = await createCard('Agent draft with only a context', false, { context: 'x' });
  await madeByAgent(seeded.thin.id);
  // an environment problem an agent reported (the question the owner would otherwise get)
  seeded.env = (
    await q<{ id: string }>(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, blocking, options, subject_key, data, created_at, updated_at)
       VALUES (gen_random_uuid(),$1,$2,'question','environment_problem','The OPL test database cannot start',true,$3::jsonb,
               'environment_problem:opl-db',$4::jsonb,$5,$5) RETURNING id`,
      [
        orgId,
        projectId,
        JSON.stringify([
          { id: 'env-fixed', label: 'It is fixed' },
          { id: 'env-devops', label: 'Let DevOps fix it' },
        ]),
        JSON.stringify({ workstationId }),
        now,
      ],
    )
  )[0]!.id;
  expect(seeded.env).toBeTruthy();

  // nobody is still writing the drafts (30 minutes quiet), then a first and a second pass
  await advance(40 * 60_000);
  await pass();

  // the idle claim is back in the queue, once
  const idle = await logRows(`stuck:${seeded.idle.id}:idle:%`);
  expect(idle.map((r) => r.outcome)).toEqual(['acted']);
  expect((await cardRow(seeded.idle.id)).claim_id).toBeNull();
  // the complete agent draft is started; the owner's own draft and the underspecified one are not touched
  expect((await logRows(`draft:${seeded.ready.id}`)).map((r) => r.outcome)).toEqual(['acted']);
  expect((await cardRow(seeded.ready.id)).status).not.toBe('draft');
  for (const c of [seeded.held, seeded.thin]) {
    expect(await logRows(`draft:${c.id}`), c.ref).toHaveLength(0);
    expect((await cardRow(c.id)).status, c.ref).toBe('draft');
  }
  // the environment problem went to DevOps as Ada's own request, once
  expect((await logRows('env:environment_problem:opl-db')).map((r) => r.outcome)).toEqual(['acted']);
  const reqs = await q<{ origin: string; requested_by_kind: string; requested_by_name: string }>(
    `SELECT origin, requested_by_kind, requested_by_name FROM devops_requests WHERE org_id=$1`,
    [orgId],
  );
  expect(reqs).toHaveLength(1);
  expect(reqs[0]).toMatchObject({ origin: 'ceo', requested_by_kind: 'agent' });
  expect(
    (await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [seeded.env]))[0]?.status,
  ).toBe('answered');
  // one action each, across both passes
  const acts = await q<{ idem_key: string }>(
    `SELECT idem_key FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE 'operator:%' ORDER BY idem_key`,
    [orgId],
  );
  expect(acts).toHaveLength(3);
  // none of it asked the owner anything
  expect(await openOwnerQuestions()).toEqual([]);

  // a third pass adds nothing
  await pass();
  expect(
    (await q(`SELECT 1 FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE 'operator:%'`, [orgId])).length,
  ).toBe(3);
  expect((await q(`SELECT 1 FROM devops_requests WHERE org_id=$1`, [orgId])).length).toBe(1);
});

test('the daily report on the Desk has "What I did" with each action, its card or request and the reason', async () => {
  // the report time: a minute from now (owner's clock is UTC); keep clear of midnight so the local date does not turn
  let now = await advance(0);
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 40) now = await advance(25 * 60_000);
  const at = new Date(now.getTime() + 60_000);
  const hhmm = `${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`;
  const put = await api.put('/api/ceo/settings', { data: { reportAt: hhmm }, headers: hdr });
  expect(put.status(), await put.text()).toBe(200);
  await advance(3 * 60_000);
  await waitFor(
    'the daily review is queued',
    () => q(`SELECT id FROM ceo_wakes WHERE org_id=$1 AND reason='daily_review'`, [orgId]),
    (r) => r.length === 1,
    30_000,
  );
  // Ada's workstation is not running: the review nobody wrote in two hours is posted by the server
  await advance(2 * 3_600_000 + 5 * 60_000);
  const [report] = await waitFor(
    'the daily report',
    () =>
      q<{ id: string; body: string }>(
        `SELECT id, body FROM desk_items WHERE org_id=$1 AND subkind='ceo_report' ORDER BY created_at DESC`,
        [orgId],
      ),
    (r) => r.length >= 1,
    30_000,
  );
  expect(report!.body).toContain('## What I did');

  // the API gives the entries too
  const items = (await (await api.get('/api/desk?status=all')).json()).items as Array<{
    id: string;
    ceoReport?: {
      operator?: Array<{ kind: string; outcome: string; did: string; why?: string; link?: unknown }>;
    };
  }>;
  const dto = items.find((i) => i.id === report!.id);
  expect(dto?.ceoReport?.operator?.length ?? 0).toBeGreaterThanOrEqual(3);
  for (const kind of ['stuck', 'draft_ready', 'environment'])
    expect(
      dto?.ceoReport?.operator?.some((e) => e.kind === kind && e.outcome === 'acted' && !!e.why),
      `${kind} is listed as done with its reason`,
    ).toBe(true);

  // what the owner sees
  await page.goto('/desk');
  await page.getByTestId(`desk-card-${report!.id}`).click();
  const pane = page.getByTestId(`desk-item-${report!.id}`);
  await expect(pane).toContainText('What I did');
  await expect(pane).toContainText(seeded.idle.ref);
  await expect(pane).toContainText(seeded.ready.ref);
  await expect(pane).toContainText('The OPL test database cannot start');
  await expect(pane).toContainText('Why:');
  await page.screenshot({ path: test.info().outputPath('daily-report.png'), fullPage: true });
});

test('a change of level applies on the next pass: Hands-on only reports, Check-ins acts again, no restart', async () => {
  await setLevel('hands_on');
  const now = await advance(0);
  const idle = await idleClaim('Idle claim at Hands-on', now);
  await pass();
  const [row] = await logRows(`stuck:${idle.id}:idle:%`);
  expect(row?.outcome).toBe('reported');
  expect((await cardRow(idle.id)).claim_id).not.toBeNull();
  expect(await openOwnerQuestions()).toEqual([]);

  await setLevel('check_ins');
  await pass();
  const after = await logRows(`stuck:${idle.id}:idle:%`);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ id: row!.id, outcome: 'acted' });
  expect((await cardRow(idle.id)).claim_id).toBeNull();
});

test('the "What I did" entries in the report link to the cards Ada acted on', async () => {
  const [report] = await q<{ id: string }>(
    `SELECT id FROM desk_items WHERE org_id=$1 AND subkind='ceo_report' ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  await page.goto('/desk');
  await page.getByTestId(`desk-card-${report!.id}`).click();
  const pane = page.getByTestId(`desk-item-${report!.id}`);
  await expect(pane).toContainText('What I did');
  // the card Ada put back and the draft she started are links to their card pages
  for (const ref of [seeded.idle.ref, seeded.ready.ref])
    await expect(pane.locator(`a[href$="/cards/${ref}"]`), `a link to ${ref} in the report`).toHaveCount(1, {
      timeout: 5_000,
    });
});
