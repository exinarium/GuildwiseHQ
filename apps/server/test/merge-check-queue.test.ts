import { MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMergeCheckLandResult,
  applyMergeCheckResult,
  sweepMergeCheck,
} from '../src/commands/merge-check-queue.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  approve,
  cardRow,
  DIFF_SMALL,
  handoff,
  hireTeam,
  pipeline,
  testPass,
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({
    capabilities: ['runs:1', MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY],
  });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const COMMIT = 'd'.repeat(40);
const suites = [
  {
    name: 'server',
    repoId: '',
    cwd: 'apps/server',
    cmd: ['pnpm', 'test'],
    handoffCmd: ['npx', 'vitest', 'related', '--run', '{files}'],
    kind: 'unit',
    timeoutMin: 10,
    destructive: false,
    confirmed: true,
  },
];

beforeEach(async () => {
  await freshState();
  for (const t of [
    'merge_check_entries',
    'merge_check_batches',
    'merge_check_base_results',
    'merge_check_lanes',
  ])
    await q(`DELETE FROM ${t}`);
  await q(
    `UPDATE projects SET merge_check_enabled=true, post_merge_units=false,
        integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb) WHERE id=$1`,
    [w.projectId, JSON.stringify(suites.map((s) => ({ ...s, repoId: w.repoId })))],
  );
});

async function armLane(): Promise<string> {
  const [repo] = await q(
    `SELECT COALESCE(r.working_branch, p.working_branch) AS branch FROM project_repos r JOIN projects p ON p.id=r.project_id
      WHERE r.id=$1`,
    [w.repoId],
  );
  await q(`INSERT INTO merge_check_lanes (project_id, repo_id, branch, armed) VALUES ($1,$2,$3,true)`, [
    w.projectId,
    w.repoId,
    repo.branch,
  ]);
  return repo.branch;
}

/** The service merges a card by its full commit id: every report of the card binds this head. */
const HEAD = 'f'.repeat(40);

/** One shift of the pipeline, started at `head` (the pipeline helper starts every shift at a short fake head). */
async function runAt(agent: string, report: Record<string, unknown>, head: string, extra = {}) {
  const start = await p.next(agent);
  await p.startShift(r, start, head);
  await p.report(r, start.shiftId, report, extra);
  r.ended(start.shiftId, 'reported');
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
    3000,
    'shift ended',
  );
}

async function finalize(title: string, head = HEAD) {
  await hireTeam(w);
  const card = await w.card({ title });
  await runAt('Bea', handoff(), head, DIFF_SMALL);
  await runAt('Rex', approve(), head);
  await runAt('Tess', testPass(), head);
  const from = r.received.length;
  const out = await ok<any>(
    w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
  );
  return { card, out, from };
}

const result = (jobId: string, refs: Array<{ ref: string; commit: string }>, failing: string[] = []) => ({
  jobId,
  status: 'done',
  reason: null,
  reasonKind: null,
  tested: { base: BASE, merges: refs, commit: COMMIT, tree: TREE },
  conflict: null,
  suites: [
    {
      name: 'server',
      outcome: failing.length ? 'failed' : 'passed',
      reason: null,
      passed: 10,
      failed: failing.length,
      skipped: 0,
      durationMs: 1000,
      failing: failing.map((f) => ({ file: f, name: 'breaks' })),
      outputTail: failing.length ? 'FAIL breaks' : null,
      log: null,
    },
  ],
  attempts: 1,
  startedAt: 1,
  finishedAt: 2,
  durationMs: 1000,
  baseTree: 'e'.repeat(40),
  logs: failing.length ? [{ suite: 'server', text: 'full log: expected 1 to be 2' }] : [],
});

describe('merge check queue', () => {
  it('a card without an armed lane lands as today', async () => {
    const { from } = await finalize('Direct landing');
    await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, from);
    expect(await q('SELECT * FROM merge_check_entries')).toHaveLength(0);
  });

  it('(a) one green card waits for the check and lands exactly the tested result', async () => {
    await armLane();
    const { card, out, from } = await finalize('Green card');
    expect(out.state).toBe('checking');
    expect((await cardRow(card.id)).finalize_state).toBe('checking');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    expect(run.payload.job.merges.map((m: any) => m.ref)).toEqual([card.ref]);
    expect(run.payload.job.tests.map((t: any) => t.suite.name)).toEqual(['server']);
    expect(r.received.slice(from).some((f: any) => f.command === 'finalize.execute')).toBe(false);

    const sha = run.payload.job.merges[0].commit;
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.commandId,
      run.payload,
      true,
      result(run.payload.job.jobId, [{ ref: card.ref, commit: sha }]),
    );
    const land = (await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from)) as any;
    expect(land.payload).toMatchObject({ baseSha: BASE, tree: TREE });
    expect(land.payload.cards.map((c: any) => c.sha)).toEqual([sha]);

    await applyMergeCheckLandResult(ctx(), w.workstationId, land.commandId, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'finalized');
    const [entry] = await q('SELECT * FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry).toMatchObject({ status: 'landed', merge_commit: 'a1b2c3d4e5' });

    // a redelivered landing answer changes nothing
    await applyMergeCheckLandResult(ctx(), w.workstationId, land.commandId, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    expect(await q(`SELECT * FROM merge_check_entries WHERE status='landed'`)).toHaveLength(1);
  });

  it('(b) a red card goes back to Build with the failing tests and the log; nothing lands', async () => {
    const branch = await armLane();
    await q(
      `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
       VALUES ($1,$2,$3,$4,'other','[]',gen_random_uuid())`,
      [w.projectId, w.repoId, branch, 'e'.repeat(40)],
    );
    const { card, from } = await finalize('Red card');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    const sha = run.payload.job.merges[0].commit;
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.commandId,
      run.payload,
      true,
      result(run.payload.job.jobId, [{ ref: card.ref, commit: sha }], ['apps/server/test/x.test.ts']),
    );
    // a red batch of one is confirmed once on the same candidate, only the failing files
    const confirm = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== run.commandId,
      5000,
      from,
    )) as any;
    expect(confirm.payload.job.base.commit).toBe(BASE);
    expect(confirm.payload.job.tests[0].files).toEqual(['apps/server/test/x.test.ts']);
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      confirm.commandId,
      confirm.payload,
      true,
      result(confirm.payload.job.jobId, [{ ref: card.ref, commit: sha }], ['apps/server/test/x.test.ts']),
    );

    const row = await cardRow(card.id);
    expect(row.stage).toBe('build');
    expect(row.finalize_state).toBeNull();
    const [entry] = await q('SELECT * FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry.status).toBe('red');
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='evidence'`, [card.id]);
    expect(msgs.map((m) => m.body).join('\n')).toMatch(/x\.test\.ts[\s\S]*full log: expected 1 to be 2/);
    expect(
      r.received
        .slice(from)
        .some((f: any) => f.command === 'mergecheck.land' || f.command === 'finalize.execute'),
    ).toBe(false);
  });

  it('(g) a batch past its deadline goes back to the queue and is sent again; a late answer is ignored', async () => {
    await armLane();
    const { card, from } = await finalize('Restart');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    await q(`UPDATE merge_check_batches SET deadline_at = now() - interval '1 minute'`);
    await sweepMergeCheck(ctx());
    const [entry] = await q('SELECT * FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry.attempts).toBe(1);
    const again = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== run.commandId,
      5000,
      from,
    )) as any;
    expect(again.payload.job.jobId).not.toBe(run.payload.job.jobId);
    // the old job's answer arrives late: nothing changes
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.commandId,
      run.payload,
      true,
      result(run.payload.job.jobId, [{ ref: card.ref, commit: run.payload.job.merges[0].commit }]),
    );
    expect(r.received.slice(from).some((f: any) => f.command === 'mergecheck.land')).toBe(false);
  });
});
