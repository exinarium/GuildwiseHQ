import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { addProjectRepo, apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, paths, ROOT, runEmail } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';
import { appendEvents } from '../support/server-events.ts';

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
  kept: '',
  ciFix: '',
};
const CI_SHA = 'c1fa11ed'.repeat(5);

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
/**
 * An environment problem an agent reported (the question the owner would otherwise get), raised through its own
 * event so a replay (projections:rebuild) creates the item the ledger entry of its answer points at.
 */
const environmentProblem = async (title: string, key: string): Promise<string> => {
  const id = randomUUID();
  appendEvents(
    [
      {
        streamId: `desk-${id}`,
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId: id,
            projectId,
            askedBy: { kind: 'system' },
            question: title,
            subkind: 'environment_problem',
            blocking: true,
            options: [
              { id: 'env-fixed', label: 'It is fixed' },
              { id: 'env-devops', label: 'Let DevOps fix it' },
            ],
            subjectKey: `environment_problem:${key}`,
            data: { workstationId },
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId, projectId, audience: 'project' },
      },
    ],
    'operator-events',
  );
  await waitFor(
    'the environment problem is on the Desk',
    () => q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [id]),
    (r) => r[0]?.status === 'open',
    20_000,
  );
  return id;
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
  repoId = await addProjectRepo(api, projectId, {
    name: 'opl',
    remoteUrl: 'git@github.com:acme/opl.git',
    workingBranch: 'main',
  });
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
  seeded.env = await environmentProblem('The OPL test database cannot start', 'opl-db');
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

test('a red CI on the working branch: Ada files one fix card naming the failing commit, none on the next pass, no owner question', async () => {
  /**
   * A deploy held by CI that failed on the working branch, and its open failing streak. OPL has no deploy recipe, so the
   * delivery pass (the dispatcher's own timer) re-requests the hold, is refused and cancels it, which ends the streak. When
   * that happens before the operator pass, CI is no longer red and nothing is due: the seed is made again (at most 3 times).
   */
  const seedRedCi = async () => {
    const now = await advance(0);
    // the clock call also starts a delivery pass in the background: let it finish before the hold exists
    await new Promise((r) => setTimeout(r, 2_000));
    const run = (
      await q<{ id: string }>(
        `INSERT INTO deploy_runs (id, org_id, project_id, recipe_id, env, target_name, hash, commit, trigger, requested_by,
                                status, ci, ci_state, created_at, updated_at)
       VALUES (gen_random_uuid(),$1,$2,gen_random_uuid(),'local','local','e2e-hash',$3,'request','{"kind":"system"}'::jsonb,
               'waiting_ci',$4::jsonb,'failing',$5,$5) RETURNING id`,
        [
          orgId,
          projectId,
          CI_SHA,
          JSON.stringify({
            repos: [
              { repoId, repoName: 'opl', commit: CI_SHA, state: 'refused', reason: 'job "test" failed' },
            ],
          }),
          now,
        ],
      )
    )[0]!.id;
    const streakId = (
      await q<{ streak_id: string }>(
        `INSERT INTO ci_streaks (streak_id, project_id, env, opened_at) VALUES (gen_random_uuid(),$1,'local',$2) RETURNING streak_id`,
        [projectId, now],
      )
    )[0]!.streak_id;
    return { run, streakId };
  };
  const fixesOf = (streakId: string) =>
    q<{ card_id: string }>('SELECT card_id FROM ci_fix_cards WHERE streak_id=$1', [streakId]);

  let streak = '';
  for (let attempt = 1; ; attempt++) {
    const s = await seedRedCi();
    await pass();
    streak = s.streakId;
    if ((await fixesOf(streak)).length) break;
    const held = (await q<{ status: string }>('SELECT status FROM deploy_runs WHERE id=$1', [s.run]))[0]
      ?.status;
    // the hold was still there for the pass, yet no fix card: that is the failure under test
    expect(held, 'CI was still red at the pass, so Ada files the fix card').not.toBe('waiting_ci');
    expect(attempt, 'the seeded CI hold kept being re-requested before the operator pass').toBeLessThan(3);
  }
  const fixRow = () => fixesOf(streak);
  const fixes = await fixRow();
  expect(fixes, 'one fix card for the failing streak').toHaveLength(1);
  const card = (
    await q<{ ref: string; title: string; fields: unknown }>(
      'SELECT ref, title, fields FROM cards WHERE id=$1',
      [fixes[0]!.card_id],
    )
  )[0]!;
  seeded.ciFix = card.ref;
  expect(JSON.stringify(card.fields), 'the fix card names the failing commit').toContain(CI_SHA.slice(0, 7));
  const ciRows = (await logRows(`ci:${projectId}:local:${streak}`)).map((r) => r.outcome);
  expect(ciRows).toEqual(['acted']);

  // the next passes file nothing more, and the owner was asked nothing
  await pass();
  await pass();
  expect(await fixRow()).toHaveLength(1);
  expect(
    (
      await q(`SELECT 1 FROM cards c JOIN projects p ON p.id=c.project_id WHERE p.id=$1 AND c.title=$2`, [
        projectId,
        card.title,
      ])
    ).length,
  ).toBe(1);
  expect(
    (
      await q(`SELECT 1 FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE $2`, [
        orgId,
        `operator:ci:${projectId}:local:${streak}`,
      ])
    ).length,
  ).toBe(1);
  expect(await openOwnerQuestions()).toEqual([]);
});

test('a submodule pin that lags the latest merge: Ada asks for the pin bump once, at Check-ins and at Hands-off, and asks the owner nothing', async () => {
  /**
   * Project OPN: a deploy repository (opn-cloud) that holds two source repositories as submodules (opn-core, opn-api). The
   * deploy repository is on the paired workstation; its approved recipe deploys "staging" after a merge. Each source has a
   * merged card and an open "pin was not updated" notice (the one the submodule-pin path leaves when it could not move the
   * pin). The project stays out of recipe mode, so only the operator pass asks for the pin (the delivery path does not).
   */
  const proj = await api.post('/api/projects', { data: { key: 'OPN', name: 'Operator pins' } });
  expect(proj.status(), await proj.text()).toBe(201);
  const opn = (await proj.json()).project.id as string;
  const repo = (name: string) =>
    addProjectRepo(api, opn, {
      name,
      remoteUrl: `git@github.com:acme/${name}.git`,
      workingBranch: 'main',
    });
  const deployRepo = await repo('opn-cloud');
  const sources = { core: await repo('opn-core'), api: await repo('opn-api') };
  await q(
    `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at) VALUES ($1,$2,'/tmp/opn-cloud',now())`,
    [workstationId, deployRepo],
  );
  // a runner that can move a submodule pin (the paired mock reports a development version)
  await q(`UPDATE workstations SET runner_version='0.1.64' WHERE id=$1`, [workstationId]);
  expect(
    (await q<{ status: string }>('SELECT status FROM workstations WHERE id=$1', [workstationId]))[0]?.status,
  ).toBe('active');
  const recipe = {
    version: 1,
    environments: [
      {
        name: 'staging',
        targets: ['local'],
        repo: 'opn-cloud',
        script: 'deploy.sh',
        args: [],
        triggers: ['after_merge'],
        timeoutSec: 600,
        health: { path: '/health', timeoutSec: 60 },
        secrets: [],
        docker: false,
        releasedBy: 'owner',
        gate: 'none',
      },
    ],
  };
  await q(
    `INSERT INTO delivery_recipes (id, org_id, project_id, vault_id, path, status, present, version, observed_hash, approved_hash,
                                   parsed, approved_parsed, created_at, updated_at)
     VALUES (gen_random_uuid(),$1,$2,$3,'projects/opn/delivery','approved',true,1,$4,$4,$5::jsonb,$5::jsonb,now(),now())`,
    [orgId, opn, `e2e-vault-${opn.slice(0, 8)}`, 'b'.repeat(64), JSON.stringify(recipe)],
  );

  /** A card of `source` merged at `sha`, and the open notice that its pin in opn-cloud was not moved. */
  const lagging = async (source: string, name: string, sha: string) => {
    const res = await api.post('/api/cards', {
      data: {
        projectId: opn,
        repoId: source,
        title: `Merged into ${name}`,
        cardType: 'feature',
        completionAction: 'merge',
        fields: FIELDS,
        specify: false,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    const cardId = (await res.json()).card.id as string;
    const now = await advance(0);
    await q(
      `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, org_id, project_id, audience, created_at)
       VALUES ($1,1,'CardFinalized',$2::jsonb,'system',$3,$4,'project',$5)`,
      [
        `e2e-merge-${cardId}`,
        // a whole event (the action and the stage it moves to), so a replay (projections:rebuild) can apply it
        JSON.stringify({ cardId, action: 'merge', resultRef: { mergeCommit: sha }, toStage: 'done' }),
        orgId,
        opn,
        now,
      ],
    );
    return (
      await q<{ id: string }>(
        `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, body, subject_key, data, created_at, updated_at)
         VALUES (gen_random_uuid(),$1,$2,'alert','submodule_pin',$3,'The pin was not updated.',$4,$5::jsonb,$6,$6) RETURNING id`,
        [
          orgId,
          opn,
          `OPN: the ${name} pin in opn-cloud was not updated`,
          `submodule_pin:${opn}:${deployRepo}:${source}`,
          JSON.stringify({ projectId: opn, repoId: deployRepo, sourceRepoId: source }),
          now,
        ],
      )
    )[0]!.id;
  };
  const bumps = (source: string) =>
    q<{ payload: { commit: string; envs: string[]; workingBranch: string } }>(
      `SELECT payload FROM runner_commands WHERE type='repo.bump_submodule' AND workstation_id=$1
         AND payload->>'repoId'=$2 AND payload->>'sourceRepoId'=$3`,
      [workstationId, deployRepo, source],
    );
  const noticeStatus = async (id: string) =>
    (await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status;
  const pinActions = (source: string) =>
    q(`SELECT 1 FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE $2`, [
      orgId,
      `operator:pin:${opn}:${deployRepo}:${source}:%`,
    ]);

  for (const [level, source, name, sha] of [
    ['check_ins', sources.core, 'opn-core', 'c0de'.repeat(10)],
    ['hands_off', sources.api, 'opn-api', 'a91a'.repeat(10)],
  ] as const) {
    await setLevel(level);
    const notice = await lagging(source, name, sha);
    await pass();
    await pass();
    // exactly one pin request through the submodule-pin path, for the latest merge, to the environments it deploys
    const sent = await bumps(source);
    expect(sent, `${level}: one pin bump for ${name}`).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({ commit: sha, envs: ['staging'], workingBranch: 'main' });
    expect((await logRows(`pin:${opn}:${deployRepo}:${source}:${sha}`)).map((r) => r.outcome)).toEqual([
      'acted',
    ]);
    expect(await pinActions(source), `${level}: one Ada action for ${name}`).toHaveLength(1);
    // the notice is closed by the request; nothing asked of the owner
    expect(await noticeStatus(notice)).not.toBe('open');
    expect(await openOwnerQuestions(), `${level}: no owner question for a pin`).toEqual([]);
    // another pass adds nothing
    await pass();
    expect(await bumps(source)).toHaveLength(1);
    expect(await pinActions(source)).toHaveLength(1);
  }
  await setLevel('check_ins');
});

test('an environment problem the owner keeps ("Ask me") is left for the owner on the Desk, not acted on', async () => {
  const cur = (await (await api.get('/api/ceo/policy')).json()).policy;
  const put = await api.put('/api/ceo/policy', {
    data: {
      policy: {
        ...cur,
        involvement: {
          level: 'check_ins',
          kinds: { environment_problem: 'owner' },
          handSet: ['environment_problem'],
        },
      },
      confirmDelegation: true,
      confirmInvolvement: true,
    },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  seeded.kept = await environmentProblem('The OPL cache volume is full', 'opl-cache');
  const requestsBefore = (await q(`SELECT 1 FROM devops_requests WHERE org_id=$1`, [orgId])).length;

  await pass();
  await pass();
  expect((await logRows('env:environment_problem:opl-cache')).map((r) => r.outcome)).toEqual([
    'left_for_owner',
  ]);
  // still the owner's open question, unanswered; no DevOps request, no Ada action, no second Desk item
  expect(
    (await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [seeded.kept]))[0]?.status,
  ).toBe('open');
  expect((await q(`SELECT 1 FROM devops_requests WHERE org_id=$1`, [orgId])).length).toBe(requestsBefore);
  expect(
    (
      await q(
        `SELECT 1 FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE 'operator:env:environment_problem:opl-cache%'`,
        [orgId],
      )
    ).length,
  ).toBe(0);
  expect((await openOwnerQuestions()).map((i) => i.id)).toEqual([seeded.kept]);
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
  for (const kind of ['stuck', 'draft_ready', 'environment', 'ci_red', 'pin_lag'])
    expect(
      dto?.ceoReport?.operator?.some((e) => e.kind === kind && e.outcome === 'acted' && !!e.why),
      `${kind} is listed as done with its reason`,
    ).toBe(true);
  expect(
    dto?.ceoReport?.operator?.some(
      (e) => e.kind === 'environment' && e.outcome === 'left_for_owner' && !!e.why,
    ),
    'the problem the owner kept is listed as left for them, with the reason',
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
  // nothing new for the owner (the environment problem they kept for themselves is still theirs)
  expect((await openOwnerQuestions()).filter((i) => i.id !== seeded.kept)).toEqual([]);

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
  // the card Ada put back and the draft she started are links to their card pages (a card can have more than one entry,
  // e.g. the started draft is later queued with nobody to take it, so the link is looked for in the entry of the action)
  const entries = pane.getByTestId('ceo-report-operator-entry');
  for (const [ref, did] of [
    [seeded.idle.ref, `${seeded.idle.ref} is back in the queue`],
    [seeded.ready.ref, `${seeded.ready.ref} is specified`],
  ] as const)
    await expect(
      entries.filter({ hasText: did }).locator(`a[href$="/cards/${ref}"]`),
      `a link to ${ref} in the report`,
    ).toHaveCount(1, { timeout: 5_000 });
});

test('each "What I did" link opens its place: the fix card, the DevOps request thread, and the Desk item left for the owner', async () => {
  const [report] = await q<{ id: string }>(
    `SELECT id FROM desk_items WHERE org_id=$1 AND subkind='ceo_report' ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  const [req] = await q<{ id: string; summary: string }>(
    `SELECT id, summary FROM devops_requests WHERE org_id=$1 AND context->>'deskItemId'=$2`,
    [orgId, seeded.env],
  );
  expect(req, 'the DevOps request Ada filed for the environment problem').toBeTruthy();
  const open = async () => {
    await page.goto('/desk');
    await page.getByTestId(`desk-card-${report!.id}`).click();
    const block = page.getByTestId(`desk-item-${report!.id}`).getByTestId('ceo-report-operator');
    await expect(block).toBeVisible();
    return block;
  };

  let block = await open();
  await expect(block.getByRole('heading', { name: /^What I did \(\d+\)$/ })).toBeVisible();
  // every entry has its reason
  const entries = block.getByTestId('ceo-report-operator-entry');
  const n = await entries.count();
  expect(n).toBeGreaterThanOrEqual(5);
  for (let i = 0; i < n; i++) await expect(entries.nth(i)).toContainText('Why:');

  // the CI fix card Ada filed opens the card page
  // (scoped to the CI entry: the fix card can also have a draft or spec-task entry that links to it, depending on timing)
  const fix = entries.filter({ hasText: 'has failed' }).locator(`a[href$="/cards/${seeded.ciFix}"]`);
  await expect(fix).toHaveCount(1);
  await fix.click();
  await expect(page).toHaveURL(new RegExp(`/cards/${seeded.ciFix}$`));
  await expect(page.getByText(seeded.ciFix).first()).toBeVisible();

  // the environment entry opens the DevOps request thread on the Workstations page
  block = await open();
  const devops = block.locator(`a[href="/settings/computers?devopsRequest=${req!.id}"]`);
  await expect(devops).toHaveCount(1);
  await devops.click();
  await expect(page).toHaveURL(new RegExp(`/settings/computers\\?devopsRequest=${req!.id}$`));
  const row = page.locator(`#devops-request-${req!.id}`);
  // the link alone must show the request: the owner has never opened this workstation's details (fresh browser context,
  // no remembered rows), so the page itself opens the workstation the request runs on
  await expect(
    row,
    'the DevOps request link shows the request without opening the workstation by hand',
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Hide details of Operator Box' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('devops-request-link.png'), fullPage: true });
  await expect(row.getByRole('button', { expanded: true }).first()).toBeVisible();
  await expect(row.getByTestId('devops-thread')).toBeVisible();

  // a request the owner cannot see (unknown id) leaves the Workstations page as it is: no row opened, no error page
  const fresh = await page
    .context()
    .browser()!
    .newContext({ storageState: await api.storageState(), viewport: { width: 1280, height: 900 } });
  const other = await fresh.newPage();
  await other.goto(`/settings/computers?devopsRequest=${randomUUID()}`);
  await expect(other.getByRole('button', { name: 'Show details of Operator Box' })).toBeVisible();
  await expect(other.getByRole('button', { name: 'Hide details of Operator Box' })).toHaveCount(0);
  await expect(other.locator('[id^="devops-request-"]')).toHaveCount(0);
  await fresh.close();

  // the problem the owner kept carries the "Left for you" chip and opens its Desk item
  block = await open();
  const kept = entries.filter({ hasText: 'Left for you' });
  await expect(kept).toHaveCount(1);
  await expect(kept).toContainText('The OPL cache volume is full');
  const desk = kept.locator(`a[href="/desk/${seeded.kept}"]`);
  await expect(desk).toHaveCount(1);
  await desk.click();
  await expect(page).toHaveURL(new RegExp(`/desk/${seeded.kept}$`));
  await expect(page.getByTestId(`desk-item-${seeded.kept}`)).toContainText('The OPL cache volume is full');
  await page.screenshot({ path: test.info().outputPath('desk-item-left-for-owner.png'), fullPage: true });
});

test('Ada records each decision with its reason, subject, level and time; the owner corrects it and the correction is linked', async () => {
  // the CI fix card of the earlier test was filed by Ada herself: her decision memory names the card and the reason
  const decisions = async () => {
    const r = await api.get('/api/ceo/memories?kind=decision');
    expect(r.ok(), await r.text()).toBeTruthy();
    return (await r.json()).memories as any[];
  };
  const list = await decisions();
  expect(list.length, 'Ada recorded decisions for her loop actions').toBeGreaterThan(0);
  const fix = list.find((m) => m.class === 'ci.fix_card' && (m.decision?.refs ?? []).includes(seeded.ciFix));
  expect(fix, `a decision memory names the fix card ${seeded.ciFix}`).toBeTruthy();
  expect(fix.kind).toBe('decision');
  expect(fix.decision.level, 'the involvement level at the time').toBe('check_ins');
  expect(String(fix.text), 'the recorded reason').toContain('CI on local has failed');
  expect(String(fix.text).length, 'the memory states the decision and a reason').toBeGreaterThan(30);
  expect(fix.createdAt ?? fix.created_at, 'the time is stored').toBeTruthy();

  // the Memory tab (default list) never shows Ada's own decisions as the owner's rules
  const dflt = (await (await api.get('/api/ceo/memories')).json()).memories as any[];
  expect(dflt.filter((m) => m.kind === 'decision')).toHaveLength(0);

  // the owner corrects the action: the correction is stored next to the decision
  const action = (
    await q<{ id: string }>(`SELECT id FROM ceo_actions WHERE org_id=$1 AND idem_key LIKE $2`, [
      orgId,
      `operator:ci:${projectId}:local:%`,
    ])
  )[0]!;
  const c = await api.post('/api/ceo/corrections', {
    headers: hdr,
    data: {
      actionId: action.id,
      text: 'A red CI on local needs me first, ask before filing.',
      remedy: 'none',
    },
  });
  expect(c.ok(), await c.text()).toBeTruthy();
  const after = (await decisions()).find((m) => m.id === fix.id);
  expect(after.corrections?.length, 'the correction is linked to the original decision').toBeGreaterThan(0);
});
