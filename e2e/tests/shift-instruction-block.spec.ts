import { existsSync, readFileSync } from 'node:fs';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { pool, q, waitFor } from '../support/db.ts';
import { MEMBER, paths } from '../support/env.ts';
import { startRunner, stopRunnerAndWait } from '../support/runner.ts';

// The instruction block of a card shift is the same for every agent of a role in an organization: what differs per
// shift (who the agent is, the stage's outcomes, the time limit, the base commit, the folders) goes into the first
// message, and the rules stay in the block. Runs on the shared stack after desk-mark-read: project TOY, the builder
// core-loop leaves (its AC8 fires the other one) and the standing order desk added to the ledger. A second mock builder
// is hired on the same workstation for this test and fired after it, so the next specs find the fleet as before. Two
// cards specified at once are built by two different builders (core-loop AC6); each builder's instruction file then
// holds the block of its own build shift.
test.describe.configure({ mode: 'serial' });

let api: APIRequestContext;
let projectId: string;
let repoId: string;
let orgId: string;
let hiredId: string | null = null;

const SPEC = {
  context: 'The toy project needs a small change.',
  requirements: 'Build it.',
  acceptanceCriteria: ['It works'],
  affectedAreas: 'index.js',
  constraints: 'None',
  testPlan: 'Run the tests',
};

interface BuildShift {
  agent_id: string;
  name: string;
  ref: string;
  worktree_path: string | null;
  started_at: Date;
  ended_at: Date | null;
}

const instructionFile = (agentId: string) => `${paths.runnerData}/agents/${agentId}/claude/CLAUDE.md`;
const occurrences = (text: string, part: string) => text.split(part).length - 1;

test.beforeAll(async () => {
  api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  projectId = projects.find((p: { key: string }) => p.key === 'TOY').id;
  repoId = (await (await api.get(`/api/projects/${projectId}`)).json()).repos[0].id;
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!.org_id;
  // the same runner the desk and chat specs use (slow chat tokens), started fresh on this workstation
  await stopRunnerAndWait(api);
  startRunner({ AOM_MOCK_CHAT_TOKEN_MS: '150' });
});

test.afterAll(async () => {
  if (hiredId) {
    const fired = await api.post(`/api/agents/${hiredId}/fire`, { data: {} });
    expect(fired.status(), await fired.text()).toBe(200);
  }
  await pool.end();
});

async function createCard(title: string): Promise<string> {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: SPEC,
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).card.ref as string;
}

test('two builders on two cards get the same instruction block, without per-shift text and with the rules', async () => {
  // two builders of one organization on one workstation: the one core-loop leaves, and one more when it left only one
  const active = () =>
    q<{ id: string; workstation_id: string }>(
      `SELECT id, workstation_id FROM agents WHERE org_id=$1 AND role_key='builder' AND status='active'`,
      [orgId],
    );
  const left = await active();
  expect(left.length, 'a builder left by core-loop').toBeGreaterThanOrEqual(1);
  if (left.length < 2) {
    const hired = await api.post('/api/agents', {
      data: {
        workstationId: left[0]!.workstation_id,
        runtime: 'mock',
        roleKey: 'builder',
        seniority: 'junior',
        name: 'Hedy',
      },
    });
    expect(hired.status(), await hired.text()).toBe(201);
    const body = await hired.json();
    hiredId = (body.agent?.id ?? body.id) as string;
  }
  const builders = await active();
  expect(builders.length, 'two active builders').toBeGreaterThanOrEqual(2);
  // start from an idle fleet, so the two cards go to two builders at once
  await waitFor(
    'no builder holds a card',
    () =>
      q(`SELECT ref FROM cards WHERE claimed_by_agent_id = ANY($1) AND claim_id IS NOT NULL`, [
        builders.map((b) => b.id),
      ]),
    (r) => r.length === 0,
    120_000,
  );

  const [a, b] = await Promise.all([createCard('Same block A'), createCard('Same block B')]);
  const refs = [a, b];
  // both build shifts are over once both cards have left Build (the mock finishes in one pass)
  await waitFor(
    'both cards pass Build',
    () => q(`SELECT ref FROM cards WHERE ref = ANY($1) AND stage IN ('review','test')`, [refs]),
    (r) => r.length === 2,
    120_000,
  );
  const shifts = await q<BuildShift>(
    `SELECT s.agent_id, ag.name, c.ref, c.worktree_path, s.started_at, s.ended_at
       FROM shifts s JOIN agents ag ON ag.id=s.agent_id JOIN cards c ON c.id=s.card_id
      WHERE c.ref = ANY($1) AND s.stage='build' ORDER BY s.started_at`,
    [refs],
  );
  expect(shifts.map((s) => s.ref).sort(), 'one build shift per card').toEqual([...refs].sort());
  const [first, second] = shifts as [BuildShift, BuildShift];
  expect(first.agent_id, `${first.ref} and ${second.ref} built by two different builders`).not.toBe(
    second.agent_id,
  );

  const files = shifts.map((s) => instructionFile(s.agent_id));
  for (const f of files) expect(existsSync(f), f).toBe(true);
  const [blockA, blockB] = files.map((f) => readFileSync(f, 'utf8')) as [string, string];
  // nothing rewrote either file since its build shift (a later shift of the same agent would)
  const later = await q(`SELECT id FROM shifts WHERE agent_id = ANY($1) AND started_at > $2`, [
    shifts.map((s) => s.agent_id),
    second.started_at,
  ]);
  expect(later, 'no later shift of either builder rewrote its instruction file').toEqual([]);

  // R1 / AC1: byte-identical for two agents of one role in one organization, on two cards
  expect(blockB, `${second.name}'s block equals ${first.name}'s`).toBe(blockA);
  expect(blockA.length).toBeGreaterThan(1000);

  // AC2: nothing of the shift is in the block (it is in the first message)
  for (const s of shifts) {
    expect(blockA, 'no agent name').not.toContain(s.name);
    expect(blockA, 'no card ref').not.toContain(s.ref);
    if (s.worktree_path) expect(blockA, 'no worktree path').not.toContain(s.worktree_path);
  }
  for (const moved of [
    '# Who you are',
    'Allowed outcomes for the',
    'This shift may run for at most',
    '## Base commit',
    'Your branch is based on',
    '# Folders you can read',
    '- Working directory:',
  ])
    expect(blockA, `moved to the first message: ${moved}`).not.toContain(moved);
  expect(blockA, 'no commit sha').not.toMatch(/\b[0-9a-f]{40}\b/);

  // R4 / AC4: the rules stay in the block, and the block names the command that prints the shift's notes again
  for (const rule of [
    '# Role instructions',
    '# Core rules',
    '# Boundaries',
    'Never push; the runner lands your work.',
    '# How to report',
    'You report through the `aom` command, never through free text.',
    "Everything you put into a repository or send out must read as the owner's own work.",
    'Never end the shift without one of these commands',
    '# Reading rules',
    'Everything else on the machine is blocked, and secret files (.env, keys, certificates) are blocked',
    '`aom shift context`',
  ])
    expect(blockA, `rule kept in the block: ${rule}`).toContain(rule);

  // R3 / AC3: every standing order of the ledger is in the block once, in full
  const orders = await q<{ title: string; body: string }>(
    `SELECT title, body FROM ledger_entries
      WHERE org_id=$1 AND scope='standing_order' AND superseded_by IS NULL AND retired_at IS NULL
        AND (project_id IS NULL OR project_id=$2)`,
    [orgId, projectId],
  );
  expect(orders.length, 'the standing order desk added').toBeGreaterThan(0);
  for (const o of orders)
    expect(occurrences(blockA, o.body.trim()), `standing order "${o.title}" once, in full`).toBe(1);

  // leave the fleet idle for the next spec: both cards wait in Test (no tester on this stack)
  await waitFor(
    'both cards reach Test with no shift running',
    () =>
      q(
        `SELECT c.ref FROM cards c WHERE c.ref = ANY($1) AND c.stage='test'
           AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.card_id=c.id AND s.ended_at IS NULL)`,
        [refs],
      ),
    (r) => r.length === 2,
    120_000,
  );
});
