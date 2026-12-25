import { createHash } from 'node:crypto';
import { MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY, streamId, unitSuiteKey } from '@aom/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/ceo/actions.ts';
import {
  advanceLanes,
  applyMergeCheckLandResult,
  applyMergeCheckResult,
  dispatchBatch,
  sweepMergeCheck,
} from '../src/commands/merge-check-queue.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { approve, cardRow, DIFF_SMALL, handoff, hireTeam, pipeline, testPass } from './helpers/pipeline.ts';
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

/** A new card through Build, Review and Test until it waits in Finalize. */
async function toFinalize(title: string, head: string) {
  const card = await w.card({ title });
  await runAt('Bea', handoff(), head, DIFF_SMALL);
  await runAt('Rex', approve(), head);
  await runAt('Tess', testPass(), head);
  return card;
}

async function requestFinalize(card: { id: string }) {
  const from = r.received.length;
  const out = await ok<any>(
    w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
  );
  return { out, from };
}

async function finalize(title: string, head = HEAD, hire = true) {
  if (hire) await hireTeam(w);
  const card = await toFinalize(title, head);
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
  it('a card without an armed lane lands as today and arms the lane: the next card waits for the check', async () => {
    const { from } = await finalize('Direct landing');
    await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, from);
    expect(await q('SELECT * FROM merge_check_entries')).toHaveLength(0);
    // the lane's first job: the working branch alone, on the same workstation, queued with the landing
    const base = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    expect(base.payload.job).toMatchObject({ purpose: 'baseline', merges: [] });
    expect(base.payload.job.tests.map((t: any) => t.suite.name)).toEqual(['server']);
    const [batch] = await q(`SELECT kind, status FROM merge_check_batches`);
    expect(batch).toMatchObject({ kind: 'base', status: 'running' });

    // a second card while the arming job runs lands as today too and sends no second arming job
    const second = await finalize('Direct while arming', HEAD, false);
    await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, second.from);
    expect(await q(`SELECT 1 FROM merge_check_batches`)).toHaveLength(1);

    // green on the working branch alone: the lane is armed
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      base.commandId,
      base.payload,
      true,
      result(base.payload.job.jobId, []),
    );
    const [lane] = await q('SELECT armed FROM merge_check_lanes');
    expect(lane.armed).toBe(true);

    // the next card goes through requestFinalize into the queue and is tested before it lands
    const third = await finalize('Checked after arming', HEAD, false);
    expect(third.out.state).toBe('checking');
    const run = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== base.commandId,
      5000,
      third.from,
    )) as any;
    expect(run.payload.job.merges.map((m: any) => m.ref)).toEqual([third.card.ref]);
    expect(r.received.slice(third.from).some((f: any) => f.command === 'finalize.execute')).toBe(false);
  });

  it('an arming job that did not run is not sent again by the next card for a while', async () => {
    const first = await finalize('Arming not run');
    const base = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, first.from)) as any;
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      base.commandId,
      base.payload,
      false,
      null,
      'service down',
    );
    expect((await q('SELECT armed FROM merge_check_lanes'))[0]?.armed ?? false).toBe(false);
    const second = await finalize('Arming retry later', HEAD, false);
    await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, second.from);
    expect(await q(`SELECT 1 FROM merge_check_batches`)).toHaveLength(1);
  });

  /** A card waits in an armed lane whose job ended on the service's limit: the lane pauses with one Desk item. */
  async function pausedLane(title: string) {
    await armLane();
    const { card, from } = await finalize(title);
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
      ...result(run.payload.job.jobId, []),
      status: 'timed_out',
      reasonKind: 'limit',
      reason: 'job limit',
      tested: null,
      suites: [],
    });
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    const [entry] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry.status).toBe('queued');
    // paused: advancing sends nothing
    await advanceLanes(ctx());
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).toHaveLength(1);
    const items = await q(
      `SELECT id, kind, options FROM desk_items WHERE subkind='merge_check_paused' AND status='open'`,
    );
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('escalation');
    return { card, from, run, item: items[0] };
  }

  async function expectRetested(p: Awaited<ReturnType<typeof pausedLane>>) {
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(false);
    const again = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== p.run.commandId,
      5000,
      p.from,
    )) as any;
    expect(again.payload.job.merges.map((m: any) => m.ref)).toEqual([p.card.ref]);
  }

  it('a paused lane resumes when its Desk item is answered "It is fixed": the waiting card is tested', async () => {
    const paused = await pausedLane('Paused lane answered');
    expect(paused.item.options).toEqual([{ id: 'fixed', label: 'It is fixed: test again' }]);
    // the Desk's answer form (the web Desk renders an escalation with it)
    await ok(
      w.t.req('POST', `/api/desk/${paused.item.id}/answer`, {
        cookie: w.owner.cookie,
        body: { answer: 'It is fixed: test again', optionId: 'fixed' },
      }),
    );
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [paused.item.id]))[0].status).toBe(
      'answered',
    );
    await expectRetested(paused);
  });

  it('a paused lane resumes when its "It is fixed" choice is decided (the decide route Ada and the Desk use)', async () => {
    const paused = await pausedLane('Paused lane decided');
    await ok(
      w.t.req('POST', `/api/desk/${paused.item.id}/decide`, {
        cookie: w.owner.cookie,
        body: { choiceId: 'fixed' },
      }),
    );
    await expectRetested(paused);
  });

  it('a paused lane resumes when Ada answers "It is fixed" (her answer action)', async () => {
    const paused = await pausedLane('Paused lane answered by Ada');
    const [item] = await q('SELECT * FROM desk_items WHERE id=$1', [paused.item.id]);
    const [agent] = await q(`SELECT id FROM agents LIMIT 1`);
    const env = {
      ctx: ctx(),
      owner: { id: w.owner.id },
      agentId: agent.id,
      agentName: 'Ada',
    } as unknown as Parameters<NonNullable<typeof ACTIONS.answer>['execute']>[0];
    const out = await ACTIONS.answer!.execute(env, { item: item.id, option: 'fixed' }, {
      subjectKind: 'desk',
      subjectId: item.id,
      subjectLabel: item.title,
      data: { item },
    } as never);
    // resuming the lane is not undone by re-opening the question
    expect(out.inverse).toBeUndefined();
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [item.id]))[0].status).toBe('answered');
    await expectRetested(paused);
  });

  it('a paused lane resumes when its Desk item is resolved', async () => {
    const paused = await pausedLane('Paused lane resolved');
    await ok(
      w.t.req('POST', `/api/desk/${paused.item.id}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'acknowledged' },
      }),
    );
    await expectRetested(paused);
  });

  it('a paused lane whose Desk item was closed without resuming it goes on at the next sweep', async () => {
    const paused = await pausedLane('Paused lane dismissed');
    await ok(w.t.req('POST', `/api/desk/${paused.item.id}/dismiss`, { cookie: w.owner.cookie, body: {} }));
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    await sweepMergeCheck(ctx());
    await expectRetested(paused);
  });

  it('the sweep keeps a paused lane paused while its Desk item is open', async () => {
    await pausedLane('Paused lane still asked');
    await sweepMergeCheck(ctx());
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).toHaveLength(1);
  });

  it('baseline jobs of an armed lane that keep not running pause the lane', async () => {
    const branch = await armLane();
    const [project] = await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]);
    const lane = { orgId: project.org_id, projectId: w.projectId, repoId: w.repoId, branch };
    for (let i = 0; i < 2; i++)
      await q(
        `INSERT INTO merge_check_batches (id, org_id, project_id, repo_id, branch, kind, entry_ids, card_ids, workstation_id,
            status, requested_at, finished_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'base', '{}', '{}', $5, 'not_run', now(), now() - ($6 || ' minutes')::interval)`,
        [project.org_id, w.projectId, w.repoId, branch, w.workstationId, String(10 - i)],
      );
    await withAppendTx(ctx().pool, (tx) =>
      dispatchBatch(ctx(), tx, lane, {
        kind: 'base',
        entries: [],
        workstationId: w.workstationId,
        tests: suites.map((s) => ({ suite: { ...s, repoId: w.repoId } })) as any,
        baseCommit: BASE,
      }),
    );
    const [cmd] = await q(`SELECT id, payload FROM runner_commands WHERE type='mergecheck.run'`);
    await applyMergeCheckResult(ctx(), w.workstationId, cmd.id, cmd.payload, false, null, 'service down');
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='merge_check_paused'`)).toHaveLength(1);
  });

  it('an answered landing that was not applied (server stopped) is asked again by the sweep', async () => {
    await armLane();
    const { card, from } = await finalize('Landing interrupted');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.commandId,
      run.payload,
      true,
      result(run.payload.job.jobId, [{ ref: card.ref, commit: run.payload.job.merges[0].commit }]),
    );
    const land = (await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from)) as any;
    // the runner answered, the server stopped before applying it
    await q(`UPDATE runner_commands SET status='done', done_at=now() - interval '5 minutes' WHERE id=$1`, [
      land.commandId,
    ]);
    await sweepMergeCheck(ctx());
    const again = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.land' && f.commandId !== land.commandId,
      5000,
      from,
    )) as any;
    expect(again.payload).toEqual(land.payload);
    // the answer to the second ask lands the card once
    await applyMergeCheckLandResult(ctx(), w.workstationId, again.commandId, again.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'finalized');
    expect(await q(`SELECT 1 FROM merge_check_entries WHERE status='landed'`)).toHaveLength(1);
    await sweepMergeCheck(ctx());
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`)).toHaveLength(2);
  });

  it('a landing where the second card stopped in its preparation lands neither: both are tested again', async () => {
    await armLane();
    await q('UPDATE merge_check_lanes SET paused=true');
    await hireTeam(w);
    const a = (await finalize('Prepared first', sha('head:prep:a'), false)).card;
    const b = (await finalize('Stopped second', sha('head:prep:b'), false)).card;
    await q('UPDATE merge_check_lanes SET paused=false');
    await advanceLanes(ctx());
    const [cmd] = await q(`SELECT id, payload FROM runner_commands WHERE type='mergecheck.run'`);
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      cmd.id,
      cmd.payload,
      true,
      result(
        cmd.payload.job.jobId,
        cmd.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit })),
      ),
    );
    const [land] = await q(`SELECT id, payload FROM runner_commands WHERE type='mergecheck.land'`);
    expect(land.payload.cards).toHaveLength(2);
    // the runner reports only the card that stopped; the one before it has no result
    await applyMergeCheckLandResult(ctx(), w.workstationId, land.id, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: b.id, ok: false, action: 'merge', error: 'the card head moved', headMoved: true }],
    });
    expect((await cardRow(a.id)).status).not.toBe('done');
    const entries = await q('SELECT card_id, status FROM merge_check_entries');
    expect(entries.find((e) => e.card_id === a.id)?.status).not.toBe('landed');
    expect(await q(`SELECT 1 FROM merge_check_entries WHERE status='landed'`)).toHaveLength(0);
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
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='evidence'`, [
      card.id,
    ]);
    expect(msgs.map((m) => m.body).join('\n')).toMatch(/x\.test\.ts[\s\S]*full log: expected 1 to be 2/);
    expect(
      r.received
        .slice(from)
        .some((f: any) => f.command === 'mergecheck.land' || f.command === 'finalize.execute'),
    ).toBe(false);
  });

  it('a red card goes back to Build when the runner cannot read the base tree: the baseline job supplies it', async () => {
    await armLane();
    const { card, from } = await finalize('Red card, base tree unknown');
    const noTree = (jobId: string, refs: Array<{ ref: string; commit: string }>, failing: string[] = []) => ({
      ...result(jobId, refs, failing),
      baseTree: null,
    });
    const next = async (seen: string[]) => {
      const cmd = (await r.waitFor(
        'command',
        (f) => f.command === 'mergecheck.run' && !seen.includes(f.commandId),
        5000,
        from,
      )) as any;
      seen.push(cmd.commandId);
      return cmd;
    };
    const seen: string[] = [];
    const answer = (cmd: any, body: unknown) =>
      applyMergeCheckResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, true, body);

    const run = await next(seen);
    const sha = run.payload.job.merges[0].commit;
    const mine = [{ ref: card.ref, commit: sha }];
    await answer(run, noTree(run.payload.job.jobId, mine, ['apps/server/test/x.test.ts']));
    // nothing known about the base yet: the working branch alone, only the failing test
    const base = await next(seen);
    expect(base.payload.job).toMatchObject({ purpose: 'baseline', merges: [], base: { commit: BASE } });
    const baseTree = 'a'.repeat(40);
    await answer(base, {
      ...noTree(base.payload.job.jobId, []),
      tested: { base: BASE, merges: [], commit: BASE, tree: baseTree },
    });
    expect(await q(`SELECT base_tree FROM merge_check_batches WHERE kind='base'`)).toEqual([
      { base_tree: baseTree },
    ]);

    // tested again: the same base commit now has a known tree, so the failure is the card's own
    const again = await next(seen);
    await answer(again, noTree(again.payload.job.jobId, mine, ['apps/server/test/x.test.ts']));
    const confirm = await next(seen);
    expect(confirm.payload.job.tests[0].files).toEqual(['apps/server/test/x.test.ts']);
    await answer(confirm, noTree(confirm.payload.job.jobId, mine, ['apps/server/test/x.test.ts']));

    const row = await cardRow(card.id);
    expect(row.stage).toBe('build');
    const [entry] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry.status).toBe('red');
    expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind='base'`)).toHaveLength(1);
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='evidence'`, [
      card.id,
    ]);
    expect(msgs.map((m) => m.body).join('\n')).toMatch(/x\.test\.ts[\s\S]*full log: expected 1 to be 2/);
  });

  describe('on a server clock ahead of wall time (the test clock moved forward)', () => {
    const AHEAD_MS = 10 * 3600_000;
    beforeEach(() => ctx().clock.setOffset(AHEAD_MS));
    afterEach(() => ctx().clock.setOffset(0));
    /** A stamp written from the server clock: at or after the moment the clock was read before the action. */
    const onServerClock = (stamp: Date | string, before: Date) =>
      expect(new Date(stamp).getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);

    it('the arming job is timed on the server clock: the sweep does not end it before it is sent', async () => {
      const before = ctx().clock.now();
      const { from } = await finalize('Arming on the server clock');
      const base = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
      const [batch] = await q(`SELECT kind, status, requested_at, deadline_at FROM merge_check_batches`);
      expect(batch).toMatchObject({ kind: 'base', status: 'running' });
      onServerClock(batch.requested_at, before);
      expect(new Date(batch.deadline_at).getTime()).toBeGreaterThan(before.getTime());

      await sweepMergeCheck(ctx());
      expect((await q(`SELECT status FROM merge_check_batches`))[0].status).toBe('running');
      const [cmd] = await q(`SELECT status, last_error FROM runner_commands WHERE id=$1`, [base.commandId]);
      expect(cmd.last_error).toBeNull();
      expect(cmd.status).not.toBe('failed');

      // green: the lane arms as it does at wall time
      await applyMergeCheckResult(
        ctx(),
        w.workstationId,
        base.commandId,
        base.payload,
        true,
        result(base.payload.job.jobId, []),
      );
      expect((await q('SELECT armed FROM merge_check_lanes'))[0].armed).toBe(true);
    });

    it('a queued card and the red verdict that sends it back are stamped on the server clock', async () => {
      await armLane();
      await q(
        `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
         SELECT $1,$2,branch,$3,'other','[]',gen_random_uuid() FROM merge_check_lanes`,
        [w.projectId, w.repoId, 'e'.repeat(40)],
      );
      const before = ctx().clock.now();
      const { card, from } = await finalize('Red on the server clock');
      const [queued] = await q('SELECT queued_at FROM merge_check_entries WHERE card_id=$1', [card.id]);
      onServerClock(queued.queued_at, before);
      const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
      const mine = [{ ref: card.ref, commit: run.payload.job.merges[0].commit }];
      await sweepMergeCheck(ctx());
      expect((await q(`SELECT status FROM merge_check_batches`))[0].status).toBe('running');
      await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
        ...result(run.payload.job.jobId, mine, ['apps/server/test/x.test.ts']),
      });
      const confirm = (await r.waitFor(
        'command',
        (f) => f.command === 'mergecheck.run' && f.commandId !== run.commandId,
        5000,
        from,
      )) as any;
      await applyMergeCheckResult(
        ctx(),
        w.workstationId,
        confirm.commandId,
        confirm.payload,
        true,
        result(confirm.payload.job.jobId, mine, ['apps/server/test/x.test.ts']),
      );
      expect((await cardRow(card.id)).stage).toBe('build');
      const [failed] = await q(
        `SELECT payload FROM events WHERE type='MergeCheckFailed' AND payload->>'cardId'=$1`,
        [card.id],
      );
      onServerClock(failed.payload.at, before);
    });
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

// ------------------------------------------------------------------------------------------------ a fake service

const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
const treeOf = (refs: string[]): string => sha(`tree:${[...refs].sort().join(',')}`);

/** A merge-check service and its origin: which refs are on the working branch, and which tests fail on a tree. */
interface FakeService {
  landed: string[];
  bases: Map<string, string[]>;
  /** The failing test files of the suite `server` on these refs, in run job `n` (1 for the first). */
  fails: (refs: Set<string>, n: number) => string[];
  /** The suites asked for that ran and the ones that could not run, per job. */
  jobs: Array<{ purpose: string; refs: string[]; files: string[]; ran: string[]; notRun: string[] }>;
  landings: Array<{ refs: string[]; tree: string }>;
  /** Runs once, right before the first landing is answered (another push to the working branch). */
  beforeLand?: (() => void) | undefined;
  /** The suites that could not run in run job `n` (1 for the first); none when not set. */
  cannotRun?: ((n: number, purpose: string) => string[]) | undefined;
}

function fakeService(fails: (refs: Set<string>, n: number) => string[]): FakeService {
  return { landed: [], bases: new Map(), fails, jobs: [], landings: [] };
}

/** The result of one suite asked for: `server` fails with `failing`; any other suite passes; or it could not run. */
function suiteResult(name: string, failing: string[], notRun: boolean) {
  const [base] = result('', [], name === 'server' ? failing : []).suites;
  if (notRun)
    return {
      ...base,
      name,
      outcome: 'could_not_run',
      reason: 'tool missing',
      passed: 0,
      failed: 0,
      failing: [],
    };
  return { ...base, name };
}

function tipOf(svc: FakeService): string {
  const c = sha(`base:${svc.landed.join(',')}`);
  svc.bases.set(c, [...svc.landed]);
  return c;
}

/** Answers the lane's commands, as the runner would, until the lane has nothing left to do. */
async function serve(svc: FakeService): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const [cmd] = await q(
      `SELECT id, type, payload FROM runner_commands
        WHERE type IN ('mergecheck.run','mergecheck.land') AND status IN ('pending','sent') ORDER BY created_at, id LIMIT 1`,
    );
    if (!cmd) return;
    if (cmd.type === 'mergecheck.run') {
      const job = cmd.payload.job;
      const base = job.base.commit ?? tipOf(svc);
      const onBase = svc.bases.get(base) ?? [];
      const refs: string[] = job.merges.map((m: any) => m.ref);
      const all = [...onBase, ...refs];
      const files: string[] = job.tests.flatMap((t: any) => t.files ?? []);
      const n = svc.jobs.length + 1;
      const failing = svc.fails(new Set(all), n).filter((f) => files.length === 0 || files.includes(f));
      const names: string[] = job.tests.map((t: any) => t.suite.name);
      const notRun = svc.cannotRun?.(n, job.purpose) ?? [];
      svc.jobs.push({
        purpose: job.purpose,
        refs,
        files,
        ran: names.filter((s) => !notRun.includes(s)),
        notRun: names.filter((s) => notRun.includes(s)),
      });
      const merges = job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
      await applyMergeCheckResult(ctx(), w.workstationId, cmd.id, cmd.payload, true, {
        ...result(job.jobId, merges, failing),
        suites: names.map((s) => suiteResult(s, failing, notRun.includes(s))),
        tested: { base, merges, commit: sha(`commit:${all.join(',')}`), tree: treeOf(all) },
        baseTree: treeOf(onBase),
      });
      continue;
    }
    const pl = cmd.payload;
    svc.beforeLand?.();
    svc.beforeLand = undefined;
    const now = tipOf(svc);
    if (pl.baseSha !== now) {
      await applyMergeCheckLandResult(ctx(), w.workstationId, cmd.id, pl, true, {
        landingId: pl.landingId,
        baseMoved: true,
        baseNow: now,
        cards: [],
      });
      continue;
    }
    const refs: string[] = pl.cards.map((c: any) => c.finalize.ref);
    svc.landed.push(...refs);
    svc.landings.push({ refs, tree: pl.tree });
    tipOf(svc);
    await applyMergeCheckLandResult(ctx(), w.workstationId, cmd.id, pl, true, {
      landingId: pl.landingId,
      cards: pl.cards.map((c: any) => ({
        cardId: c.finalize.cardId,
        ok: true,
        action: 'merge',
        mergeCommit: sha(`merge:${c.finalize.ref}`).slice(0, 12),
      })),
    });
  }
  throw new Error('the lane did not settle');
}

/** Cards that reach Finalize while the lane is paused wait together; resuming sends them as one batch. */
async function queueTogether(titles: string[]) {
  await armLane();
  await q('UPDATE merge_check_lanes SET paused=true');
  await hireTeam(w);
  const cards = [];
  for (const [i, t] of titles.entries()) cards.push((await finalize(t, sha(`head:${t}:${i}`), false)).card);
  await q('UPDATE merge_check_lanes SET paused=false');
  await advanceLanes(ctx());
  return cards;
}

const landedRefs = (svc: FakeService) => svc.landings.flatMap((l) => l.refs);

describe('merge check queue: batches against a fake service', () => {
  it('(c) two cards green alone and red together: only the earlier one lands', {
    timeout: 120_000,
  }, async () => {
    const [a, b] = await queueTogether(['Alone A', 'Alone B']);
    const svc = fakeService((s) => (s.has(a.ref) && s.has(b.ref) ? ['apps/server/test/ab.test.ts'] : []));
    await serve(svc);
    expect(landedRefs(svc)).toEqual([a.ref]);
    expect((await cardRow(a.id)).status).toBe('done');
    const rowB = await cardRow(b.id);
    expect(rowB.stage).toBe('build');
    expect(svc.landed).not.toContain(b.ref);
    // B was tested alone on the branch with A before it went back
    expect(svc.jobs.some((j) => j.refs.length === 1 && j.refs[0] === b.ref)).toBe(true);
  });

  it('(d) one red card in a batch of four: the other three land, only it goes back', {
    timeout: 180_000,
  }, async () => {
    const cards = await queueTogether(['Four A', 'Four B', 'Four C', 'Four D']);
    const red = cards[2];
    const svc = fakeService((s) => (s.has(red.ref) ? ['apps/server/test/c.test.ts'] : []));
    await serve(svc);
    expect(svc.jobs[0]?.refs).toEqual(cards.map((c) => c.ref));
    expect(new Set(landedRefs(svc))).toEqual(new Set([cards[0].ref, cards[1].ref, cards[3].ref]));
    for (const c of [cards[0], cards[1], cards[3]]) expect((await cardRow(c.id)).status).toBe('done');
    expect((await cardRow(red.id)).stage).toBe('build');
    const [entry] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [red.id]);
    expect(entry.status).toBe('red');
  });

  it('(e) the working branch moves before the landing: the card is tested again and lands the new tested tree', {
    timeout: 120_000,
  }, async () => {
    const [a] = await queueTogether(['Moved base']);
    const svc = fakeService(() => []);
    svc.beforeLand = () => svc.landed.push('OUTSIDE-1');
    await serve(svc);
    const runs = svc.jobs.filter((j) => j.purpose === 'merge' && j.refs.includes(a.ref));
    expect(runs).toHaveLength(2);
    expect(svc.landings).toEqual([{ refs: [a.ref], tree: treeOf(['OUTSIDE-1', a.ref]) }]);
    expect((await cardRow(a.id)).status).toBe('done');
    const [entry] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [a.id]);
    expect(entry.status).toBe('landed');
  });

  it('(f) a test that also fails on the working branch: cards land, one fix card, a second occurrence updates it', {
    timeout: 180_000,
  }, async () => {
    const svc = fakeService(() => ['apps/server/test/base.test.ts']);
    const [a] = await queueTogether(['Base failure A']);
    // B reaches Finalize before the fix card exists (the fix card would take the next shifts of the team)
    const b = await toFinalize('Base failure B', sha('head:b'));
    await serve(svc);
    expect((await cardRow(a.id)).status).toBe('done');
    expect(svc.jobs.some((j) => j.purpose === 'baseline')).toBe(true);
    const bugs = await q('SELECT card_id FROM post_merge_suite_bugs WHERE project_id=$1', [w.projectId]);
    expect(bugs).toHaveLength(1);
    const notes = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [a.id]);
    expect(notes.map((m) => m.body).join('\n')).toMatch(/without this card too, not held for it/);

    // the next card: the branch now holds A, the test still fails there; not B's fault, the same fix card
    const { out } = await requestFinalize(b);
    expect(out.state).toBe('checking');
    await serve(svc);
    expect((await cardRow(b.id)).status).toBe('done');
    expect(landedRefs(svc)).toEqual([a.ref, b.ref]);
    const again = await q('SELECT card_id FROM post_merge_suite_bugs WHERE project_id=$1', [w.projectId]);
    expect(again).toEqual(bugs);
  });
});

/** The card was moved out of the merge check (back to Build, blocked, by hand) while its entry was open. */
const leaveCheck = (cardId: string) =>
  q(`UPDATE cards SET finalize_state=NULL, status='queued', stage='build' WHERE id=$1`, [cardId]);

describe('merge check queue: a card that left the merge check', () => {
  it('a queued entry whose card left is withdrawn before it is tested; the card is not touched', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await q('UPDATE merge_check_lanes SET paused=true');
    await hireTeam(w);
    const a = (await finalize('Stays A', sha('head:stay:a'), false)).card;
    const b = (await finalize('Leaves B', sha('head:leave:b'), false)).card;
    await leaveCheck(b.id);
    await q('UPDATE merge_check_lanes SET paused=false');
    await advanceLanes(ctx());

    const [entryB] = await q('SELECT status, note FROM merge_check_entries WHERE card_id=$1', [b.id]);
    expect(entryB).toMatchObject({ status: 'withdrawn', note: 'the card left the merge check' });
    const rowB = await cardRow(b.id);
    expect(rowB).toMatchObject({ stage: 'build', finalize_state: null });

    const svc = fakeService(() => []);
    await serve(svc);
    expect(svc.jobs.map((j) => j.refs)).toEqual([[a.ref]]);
    expect(landedRefs(svc)).toEqual([a.ref]);
    expect((await cardRow(a.id)).status).toBe('done');
  });

  it('a running job whose card left is cancelled in the service; the other cards are tested again without it', {
    timeout: 120_000,
  }, async () => {
    const [a, b] = await queueTogether(['Running A', 'Running B']);
    const [first] = await q(
      `SELECT id, type, payload FROM runner_commands WHERE type='mergecheck.run' AND status IN ('pending','sent')`,
    );
    expect(first.payload.job.merges.map((m: any) => m.ref)).toEqual([a.ref, b.ref]);
    const [batch] = await q(`SELECT id FROM merge_check_batches WHERE status='running'`);

    await leaveCheck(b.id);
    await advanceLanes(ctx());

    const cancels = await q(`SELECT payload FROM runner_commands WHERE type='mergecheck.cancel'`);
    expect(cancels.map((c) => c.payload)).toEqual([{ jobId: batch.id }]);
    const [old] = await q('SELECT status FROM merge_check_batches WHERE id=$1', [batch.id]);
    expect(old.status).toBe('cancelled');
    const [entryB] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [b.id]);
    expect(entryB.status).toBe('withdrawn');
    const [retry] = await q(
      `SELECT payload FROM runner_commands WHERE type='mergecheck.run' AND id<>$1 AND status IN ('pending','sent')`,
      [first.id],
    );
    expect(retry.payload.job.merges.map((m: any) => m.ref)).toEqual([a.ref]);

    // the cancelled job's answer arrives anyway: it is ignored, nothing lands from it
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      first.id,
      first.payload,
      true,
      result(
        batch.id,
        first.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit })),
      ),
    );
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`)).toHaveLength(0);

    // a second advance does not cancel the job again
    await advanceLanes(ctx());
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.cancel'`)).toHaveLength(1);

    const svc = fakeService(() => []);
    await serve(svc);
    expect(landedRefs(svc)).toEqual([a.ref]);
    expect((await cardRow(a.id)).status).toBe('done');
    expect((await cardRow(b.id)).stage).toBe('build');
  });
});

/** A card that has landed; a card of the batch gets it as a dependency later (it was not one when it queued). */
async function landedDependency(title: string) {
  const d = await w.card({ title });
  await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [d.id]);
  return d;
}

/** `card` depends on `dep`, which is opened again (it no longer counts as landed). */
async function reopenDependency(card: { id: string }, dep: { id: string }) {
  await q('INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1,$2)', [card.id, dep.id]);
  await q(`UPDATE cards SET status='blocked', stage='build', merged_into_working_at=NULL WHERE id=$1`, [
    dep.id,
  ]);
}

const pendingRun = async () =>
  (
    await q(
      `SELECT id, payload FROM runner_commands WHERE type='mergecheck.run' AND status IN ('pending','sent')
        ORDER BY created_at, id LIMIT 1`,
    )
  )[0];

const eventsOf = async (type: string, cardId: string) =>
  q('SELECT 1 FROM events WHERE type=$1 AND stream_id=$2', [type, streamId.card(cardId)]);

/** The answer the service gave to a job, sent again (a redelivered result). */
const redeliver = (cmd: any) =>
  applyMergeCheckResult(
    ctx(),
    w.workstationId,
    cmd.id,
    cmd.payload,
    true,
    result(
      cmd.payload.job.jobId,
      cmd.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit })),
    ),
  );

/** B could not land from the [A, B, C] result: A and C were tested again without it and landed; B stays out. */
async function expectSentBack(
  svc: FakeService,
  cards: Array<{ id: string; ref: string }>,
  first: any,
  reason: RegExp,
) {
  const [a, b, c] = cards as [any, any, any];
  expect(svc.jobs.map((j) => j.refs)).toEqual([
    [a.ref, b.ref, c.ref],
    [a.ref, c.ref],
  ]);
  expect(landedRefs(svc)).toEqual([a.ref, c.ref]);
  for (const x of [a, c]) {
    expect((await cardRow(x.id)).status).toBe('done');
    expect(await eventsOf('FinalizeRequested', x.id)).toHaveLength(1);
  }
  const lands = await q(`SELECT payload FROM runner_commands WHERE type='mergecheck.land'`);
  expect(lands.flatMap((l) => l.payload.cards.map((x: any) => x.finalize.ref))).not.toContain(b.ref);
  const entries = await q('SELECT card_id, status, note FROM merge_check_entries');
  expect(entries.filter((e) => e.status === 'landed').map((e) => e.card_id)).toEqual(
    expect.arrayContaining([a.id, c.id]),
  );
  const entryB = entries.find((e) => e.card_id === b.id);
  expect(entryB.status).toBe('withdrawn');
  expect(entryB.note).toMatch(reason);
  // B stays in Finalize with the reason: not a rework round, nothing of it merged
  const rowB = await cardRow(b.id);
  expect(rowB).toMatchObject({ stage: 'finalize', finalize_state: 'failed' });
  expect(rowB.finalize_error).toMatch(reason);
  expect(await eventsOf('MergeCheckFailed', b.id)).toHaveLength(0);
  // the [A, B, C] batch is finished and never tested again, neither now nor at its deadline
  const [old] = await q('SELECT status, verdict FROM merge_check_batches WHERE id=$1', [
    first.payload.job.jobId,
  ]);
  expect(old).toMatchObject({ status: 'done', verdict: 'green' });
  expect(
    await q(`SELECT 1 FROM merge_check_entries WHERE note LIKE '%could not be requested%'`),
  ).toHaveLength(0);
  await sweepMergeCheck(ctx());
  await serve(svc);
  expect(svc.jobs).toHaveLength(2);
  // the same answer again lands nothing twice
  await redeliver(first);
  expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`)).toHaveLength(1);
  for (const x of [a, b, c])
    expect((await eventsOf('FinalizeRequested', x.id)).length).toBeLessThanOrEqual(1);
}

describe('merge check queue: a card of a green batch that cannot land', () => {
  it('a dependency of the second card opened again during the check: the first and third land, it goes back', {
    timeout: 180_000,
  }, async () => {
    const dep = await landedDependency('Dependency D');
    const cards = await queueTogether(['Gate A', 'Gate B', 'Gate C']);
    const [, b] = cards as [any, any, any];
    const first = await pendingRun();
    expect(first.payload.job.merges.map((m: any) => m.ref)).toEqual(cards.map((c) => c.ref));
    await reopenDependency(b, dep);

    const svc = fakeService(() => []);
    await serve(svc);
    await expectSentBack(svc, cards, first, new RegExp(`waits for ${dep.ref}`));
    const notes = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [b.id]);
    expect(notes.map((m) => m.body).join('\n')).toMatch(
      new RegExp(`Not merged: ${b.ref} waits for ${dep.ref} to land before it merges`),
    );
  });

  it('preparing the landing of one card fails: the others land after a test without it, it goes back with the reason', {
    timeout: 180_000,
  }, async () => {
    const cards = await queueTogether(['Error A', 'Error B', 'Error C']);
    const [, b] = cards as [any, any, any];
    const first = await pendingRun();
    await q('UPDATE cards SET branch_name=NULL WHERE id=$1', [b.id]);

    const svc = fakeService(() => []);
    await serve(svc);
    await expectSentBack(svc, cards, first, /no worktree/);
    const notes = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [b.id]);
    expect(notes.map((m) => m.body).join('\n')).toMatch(
      new RegExp(`Not merged: the merge check could not prepare ${b.ref} for landing`),
    );
  });

  it('an SQL error while writing one card’s landing is isolated: the others land, that card goes back', {
    timeout: 180_000,
  }, async () => {
    const cards = await queueTogether(['Sql A', 'Sql B', 'Sql C']);
    const [, b] = cards as [any, any, any];
    const first = await pendingRun();
    await q(`CREATE OR REPLACE FUNCTION merge_check_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type = 'FinalizeRequested' AND NEW.stream_id = '${streamId.card(b.id)}' THEN
          RAISE EXCEPTION 'refused by the test';
        END IF;
        RETURN NEW;
      END $$`);
    await q(`CREATE TRIGGER merge_check_test_refuse BEFORE INSERT ON events
      FOR EACH ROW EXECUTE FUNCTION merge_check_test_refuse()`);
    try {
      const svc = fakeService(() => []);
      await serve(svc);
      await expectSentBack(svc, cards, first, /refused by the test/);
    } finally {
      await q('DROP TRIGGER IF EXISTS merge_check_test_refuse ON events');
      await q('DROP FUNCTION IF EXISTS merge_check_test_refuse()');
    }
  });

  it('the same green answer applied twice lands the card once', { timeout: 120_000 }, async () => {
    const [a] = await queueTogether(['Twice A']);
    const run = await pendingRun();
    await redeliver(run);
    await redeliver(run);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`)).toHaveLength(1);
    expect(
      await q(`SELECT 1 FROM events WHERE type='MergeCheckLandingRequested' AND payload->>'batchId'=$1`, [
        run.payload.job.jobId,
      ]),
    ).toHaveLength(1);
    expect(await eventsOf('FinalizeRequested', (a as any).id)).toHaveLength(1);
  });

  it('a queued card whose dependency opened again leaves the queue before it is tested; the others are tested', {
    timeout: 120_000,
  }, async () => {
    const dep = await landedDependency('Dependency Q');
    await armLane();
    await q('UPDATE merge_check_lanes SET paused=true');
    await hireTeam(w);
    const a = (await finalize('Queued A', sha('head:queued:a'), false)).card;
    const b = (await finalize('Queued B', sha('head:queued:b'), false)).card;
    await reopenDependency(b, dep);
    await q('UPDATE merge_check_lanes SET paused=false');
    await advanceLanes(ctx());

    const [entryB] = await q('SELECT status, note FROM merge_check_entries WHERE card_id=$1', [b.id]);
    expect(entryB.status).toBe('withdrawn');
    expect(entryB.note).toMatch(new RegExp(`waits for ${dep.ref}`));
    expect(await cardRow(b.id)).toMatchObject({ stage: 'finalize', finalize_state: 'failed' });
    const notes = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [b.id]);
    expect(notes.map((m) => m.body).join('\n')).toMatch(/it was not tested/);

    const svc = fakeService(() => []);
    await serve(svc);
    expect(svc.jobs.map((j) => j.refs)).toEqual([[a.ref]]);
    expect(landedRefs(svc)).toEqual([a.ref]);
  });
});

// ------------------------------------------------------------------------------------------------ switching it off

const switchOff = () =>
  ok<any>(
    w.t.req('PUT', `/api/projects/${w.projectId}/merge-check`, {
      cookie: w.owner.cookie,
      body: { enabled: false },
    }),
  );
const executesOf = async (cardId: string) =>
  q(`SELECT id, status FROM runner_commands WHERE type='finalize.execute' AND payload->>'cardId'=$1`, [
    cardId,
  ]);
const notesOf = async (cardId: string) =>
  (await q(`SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at`, [cardId])).map(
    (m) => m.body as string,
  );

describe('merge check queue: switching it off with real cards', () => {
  it('one card lands, one the order rule refuses waits and lands after its predecessor, a running one lands once', {
    timeout: 240_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    // C is tested: its job runs
    const c = (await finalize('Switch C', sha('head:switch:c'), false)).card;
    const run = await pendingRun();
    expect(run.payload.job.merges.map((m: any) => m.ref)).toEqual([c.ref]);
    // A and B wait behind it; B must land after P, which has not landed yet
    const a = (await finalize('Switch A', sha('head:switch:a'), false)).card;
    const b = (await finalize('Switch B', sha('head:switch:b'), false)).card;
    const pred = await w.card({ title: 'Switch P' });
    // P is open and not offered to anyone, so the only work for the dispatcher below is B
    await q(`UPDATE cards SET status='blocked' WHERE id=$1`, [pred.id]);
    await q('INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1,$2)', [b.id, pred.id]);
    expect(
      (await q('SELECT status FROM merge_check_entries ORDER BY position')).map((e) => e.status),
    ).toEqual(['testing', 'queued', 'queued']);

    // the owner switches it off: no conflict, the check is off, nothing rolled back
    await switchOff();
    const proj = await ok<any>(w.t.req('GET', `/api/projects/${w.projectId}`, { cookie: w.owner.cookie }));
    expect(proj.project.mergeCheck).toBe(false);
    expect((await q('SELECT status FROM merge_check_entries')).every((e) => e.status === 'withdrawn')).toBe(
      true,
    );

    // A lands without the check
    expect(await executesOf(a.id)).toHaveLength(1);
    expect(await eventsOf('FinalizeRequested', a.id)).toHaveLength(1);

    // B waits in Finalize with a note naming P
    expect(await executesOf(b.id)).toHaveLength(0);
    expect(await eventsOf('FinalizeRequested', b.id)).toHaveLength(0);
    const rowB = await cardRow(b.id);
    expect(rowB).toMatchObject({ stage: 'finalize', status: 'queued', finalize_state: 'failed' });
    expect(rowB.finalize_error).toMatch(new RegExp(`waits for ${pred.ref}`));
    expect((await notesOf(b.id)).join('\n')).toMatch(
      new RegExp(`Not merged: ${b.ref} waits for ${pred.ref} to land before it merges`),
    );
    const [entryB] = await q('SELECT note FROM merge_check_entries WHERE card_id=$1', [b.id]);
    expect(entryB.note).toMatch(new RegExp(`waits for ${pred.ref}`));

    // C's job is cancelled in the service and C lands once
    const cancels = await q(`SELECT payload FROM runner_commands WHERE type='mergecheck.cancel'`);
    expect(cancels.map((x) => x.payload)).toEqual([{ jobId: run.payload.job.jobId }]);
    const [batchC] = await q('SELECT status FROM merge_check_batches WHERE id=$1', [run.payload.job.jobId]);
    expect(batchC.status).toBe('cancelled');
    expect(await executesOf(c.id)).toHaveLength(1);
    expect(await eventsOf('FinalizeRequested', c.id)).toHaveLength(1);

    // the BA is not offered B while P has not landed
    await w.hire('Ben', 'ba', 'senior');
    await r.barrier();
    await w.t.app.ctx.services.dispatcher.run();
    expect(
      await q(`SELECT 1 FROM shifts s JOIN agents g ON g.id=s.agent_id WHERE g.name='Ben' AND s.card_id=$1`, [
        b.id,
      ]),
    ).toHaveLength(0);

    // P lands (merge check still off): B goes on through the normal finalize, without a merge check run
    await q(`UPDATE cards SET status='done', stage='done' WHERE id=$1`, [pred.id]);
    const runsBefore = (await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).length;
    const from = r.received.length;
    const start = await p.next('Ben');
    expect(start.brief.card.ref).toBe(b.ref);
    await p.startShift(r, start, sha('head:switch:b'));
    const res = await p.report(r, start.shiftId, {
      kind: 'outcome',
      outcomeId: 'finalized',
      note: 'ready',
      data: {},
    });
    expect(res).toMatchObject({ accepted: true });
    r.ended(start.shiftId, 'reported');
    const cmdB = (await r.waitFor(
      'command',
      (f) => f.command === 'finalize.execute' && f.payload.cardId === b.id,
      15_000,
      from,
    )) as any;
    expect(await executesOf(b.id)).toHaveLength(1);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).toHaveLength(runsBefore);
    expect(
      await q('SELECT 1 FROM merge_check_entries WHERE card_id=$1 AND status<>$2', [b.id, 'withdrawn']),
    ).toHaveLength(0);
    expect((await cardRow(b.id)).finalize_error).toBeNull();
    r.send('command.result', {
      commandId: cmdB.commandId,
      ok: true,
      result: { ok: true, action: 'merge', mergeCommit: 'abc1234567' },
    });
    await until(async () => (await cardRow(b.id)).status === 'done', 5000, 'B landed');
  });

  it('a late result of the cancelled job changes nothing; the runner command is completed', {
    timeout: 180_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const c = (await finalize('Late C', sha('head:late:c'), false)).card;
    const run = await pendingRun();
    await switchOff();
    expect(await executesOf(c.id)).toHaveLength(1);

    const snapshot = async () => ({
      card: await q('SELECT stage, status, finalize_state, finalize_error, claim_id FROM cards WHERE id=$1', [
        c.id,
      ]),
      notes: await notesOf(c.id),
      entries: await q('SELECT id, status, note, attempts FROM merge_check_entries ORDER BY id'),
      batches: await q('SELECT id, status, verdict FROM merge_check_batches ORDER BY id'),
      cards: (await q('SELECT count(*)::int AS n FROM cards'))[0].n,
      cardEvents: (
        await q('SELECT count(*)::int AS n FROM events WHERE stream_id=$1', [streamId.card(c.id)])
      )[0].n,
      lands: await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`),
      executes: await executesOf(c.id),
      desk: (await q('SELECT count(*)::int AS n FROM desk_items'))[0].n,
    });
    const before = await snapshot();
    const merges = run.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
    const jobId = run.payload.job.jobId;
    // pass, fail and a job that did not run
    await applyMergeCheckResult(ctx(), w.workstationId, run.id, run.payload, true, result(jobId, merges));
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.id,
      run.payload,
      true,
      result(jobId, merges, ['apps/server/test/late.test.ts']),
    );
    await applyMergeCheckResult(ctx(), w.workstationId, run.id, run.payload, false, null, 'service down');
    // the sweep never picks it up, also past its deadline
    await q(`UPDATE merge_check_batches SET deadline_at=now() - interval '1 day' WHERE id=$1`, [jobId]);
    await sweepMergeCheck(ctx());
    expect(await snapshot()).toEqual(before);
    expect(await eventsOf('MergeCheckFailed', c.id)).toHaveLength(0);
    // acknowledged, also after the failed answer: the cancelled job is never delivered again
    const [cmd] = await q('SELECT status FROM runner_commands WHERE id=$1', [run.id]);
    expect(cmd.status).toBe('done');
  });

  it('a card that cannot be prepared goes back to Finalize with the reason; the switch-off still takes effect', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await q('UPDATE merge_check_lanes SET paused=true');
    await hireTeam(w);
    const a = (await finalize('Prepared A', sha('head:prep:a'), false)).card;
    const b = (await finalize('Unprepared B', sha('head:prep:b'), false)).card;
    await q('UPDATE cards SET branch_name=NULL WHERE id=$1', [b.id]);
    await switchOff();
    const [proj] = await q('SELECT merge_check_enabled FROM projects WHERE id=$1', [w.projectId]);
    expect(proj.merge_check_enabled).toBe(false);
    expect(await executesOf(a.id)).toHaveLength(1);
    expect(await executesOf(b.id)).toHaveLength(0);
    expect(await eventsOf('FinalizeRequested', b.id)).toHaveLength(0);
    const rowB = await cardRow(b.id);
    expect(rowB).toMatchObject({ stage: 'finalize', finalize_state: 'failed' });
    expect(rowB.finalize_error).toMatch(/no worktree/);
    expect((await notesOf(b.id)).join('\n')).toMatch(
      new RegExp(`Not merged: the merge check was switched off, but ${b.ref} could not be landed`),
    );
    const [entryB] = await q('SELECT status, note FROM merge_check_entries WHERE card_id=$1', [b.id]);
    expect(entryB.status).toBe('withdrawn');
    expect(entryB.note).toMatch(/could not be landed/);
  });
});

// ------------------------------------------------------------------------------------------------ what a landing covered

const server = suites[0] as (typeof suites)[number];
const web = { ...server, name: 'web', cwd: 'apps/web' };
const coveredSuiteResult = (name: string, failing: string[] = []) => ({
  ...result('', [], failing).suites[0],
  name,
});

/** A failing post-merge bug card of one suite, as an earlier run after a merge left it. */
async function failingBug(suite: string): Promise<string> {
  const card = await w.card({ title: `Bug of ${suite}` });
  await q(
    `INSERT INTO post_merge_suite_bugs (card_id, project_id, repo_id, suite, suite_key, state, created_at, updated_at)
     VALUES ($1,$2,$3,$4,lower($4),'failing',now(),now())`,
    [card.id, w.projectId, w.repoId, suite],
  );
  return card.id;
}
const bugState = async (cardId: string) =>
  (await q('SELECT state FROM post_merge_suite_bugs WHERE card_id=$1', [cardId]))[0]?.state;

describe('merge check queue: the suites a landing covered', () => {
  beforeEach(async () => {
    await q('DELETE FROM post_merge_suite_bugs');
    await q(
      `UPDATE projects SET integration_tests = jsonb_set(integration_tests, '{suites}', $2::jsonb) WHERE id=$1`,
      [w.projectId, JSON.stringify([server, web].map((s) => ({ ...s, repoId: w.repoId })))],
    );
  });

  it('a green cards batch records every suite it ran whole; passed covered suites are judged green only after landing', async () => {
    await armLane();
    const { card, from } = await finalize('Covered by a cards batch');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    const [batch] = await q(`SELECT suite_keys FROM merge_check_batches WHERE kind='cards'`);
    expect(batch.suite_keys).toEqual({ server: unitSuiteKey(server), web: unitSuiteKey(web) });

    const serverBug = await failingBug('server');
    const otherBug = await failingBug('docs');
    await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
      ...result(run.payload.job.jobId, [{ ref: card.ref, commit: run.payload.job.merges[0].commit }]),
      suites: [coveredSuiteResult('server'), coveredSuiteResult('web')],
    });
    const land = (await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from)) as any;
    const [landing] = await q('SELECT status, covered_suites FROM merge_check_entries WHERE card_id=$1', [
      card.id,
    ]);
    expect(landing.status).toBe('landing');
    expect(landing.covered_suites).toEqual([
      { name: 'server', key: unitSuiteKey(server), passed: true },
      { name: 'web', key: unitSuiteKey(web), passed: true },
    ]);
    // not landed yet: nothing is judged green
    expect(await bugState(serverBug)).toBe('failing');

    await applyMergeCheckLandResult(ctx(), w.workstationId, land.commandId, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    expect(await bugState(serverBug)).toBe('green');
    // a suite the merge check did not run is not judged
    expect(await bugState(otherBug)).toBe('failing');
  });

  it('a card that could not land judges no suite green', async () => {
    await armLane();
    const { card, from } = await finalize('Covered, but not landed');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    const serverBug = await failingBug('server');
    await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
      ...result(run.payload.job.jobId, [{ ref: card.ref, commit: run.payload.job.merges[0].commit }]),
      suites: [coveredSuiteResult('server'), coveredSuiteResult('web')],
    });
    const land = (await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from)) as any;
    await applyMergeCheckLandResult(ctx(), w.workstationId, land.commandId, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: false, action: 'merge', error: 'merge failed' }],
    });
    expect(await bugState(serverBug)).toBe('failing');
  });

  it('a confirm landing takes the whole suites from the cards job on the same tree; the flaky suite is not covered', async () => {
    const branch = await armLane();
    await q(
      `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
       VALUES ($1,$2,$3,$4,'other','[]',gen_random_uuid())`,
      [w.projectId, w.repoId, branch, 'e'.repeat(40)],
    );
    const { card, from } = await finalize('Covered by a confirm batch');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    const mine = [{ ref: card.ref, commit: run.payload.job.merges[0].commit }];
    await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
      ...result(run.payload.job.jobId, mine, ['apps/server/test/x.test.ts']),
      suites: [coveredSuiteResult('server', ['apps/server/test/x.test.ts']), coveredSuiteResult('web')],
    });
    const confirm = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== run.commandId,
      5000,
      from,
    )) as any;
    expect(confirm.payload.job.tests.map((t: any) => t.suite.name)).toEqual(['server']);
    const [confirmBatch] = await q(`SELECT suite_keys FROM merge_check_batches WHERE kind='confirm'`);
    expect(confirmBatch.suite_keys ?? {}).toEqual({});

    const serverBug = await failingBug('server');
    const webBug = await failingBug('web');
    // the failing file passes on the second run: green, server flaky
    await applyMergeCheckResult(ctx(), w.workstationId, confirm.commandId, confirm.payload, true, {
      ...result(confirm.payload.job.jobId, mine),
      suites: [coveredSuiteResult('server')],
    });
    const land = (await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from)) as any;
    const [landing] = await q('SELECT status, covered_suites FROM merge_check_entries WHERE card_id=$1', [
      card.id,
    ]);
    expect(landing.status).toBe('landing');
    expect(landing.covered_suites).toEqual([{ name: 'web', key: unitSuiteKey(web), passed: true }]);
    expect(await bugState(webBug)).toBe('failing');

    await applyMergeCheckLandResult(ctx(), w.workstationId, land.commandId, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    expect(await bugState(webBug)).toBe('green');
    // flaky: it runs again after the merge, so it is not judged here
    expect(await bugState(serverBug)).toBe('failing');
  });

  it('a confirm landing on another tree than the cards job covers nothing', async () => {
    const branch = await armLane();
    await q(
      `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
       VALUES ($1,$2,$3,$4,'other','[]',gen_random_uuid())`,
      [w.projectId, w.repoId, branch, 'e'.repeat(40)],
    );
    const { card, from } = await finalize('Confirm on another tree');
    const run = (await r.waitFor('command', (f) => f.command === 'mergecheck.run', 5000, from)) as any;
    const mine = [{ ref: card.ref, commit: run.payload.job.merges[0].commit }];
    await applyMergeCheckResult(ctx(), w.workstationId, run.commandId, run.payload, true, {
      ...result(run.payload.job.jobId, mine, ['apps/server/test/x.test.ts']),
      suites: [coveredSuiteResult('server', ['apps/server/test/x.test.ts']), coveredSuiteResult('web')],
    });
    const confirm = (await r.waitFor(
      'command',
      (f) => f.command === 'mergecheck.run' && f.commandId !== run.commandId,
      5000,
      from,
    )) as any;
    const other = result(confirm.payload.job.jobId, mine);
    await applyMergeCheckResult(ctx(), w.workstationId, confirm.commandId, confirm.payload, true, {
      ...other,
      tested: { ...other.tested, tree: '9'.repeat(40) },
      suites: [coveredSuiteResult('server')],
    });
    await r.waitFor('command', (f) => f.command === 'mergecheck.land', 5000, from);
    const [landing] = await q('SELECT covered_suites FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(landing.covered_suites ?? []).toEqual([]);
  });
});

describe('merge check queue: a suite that could not run', () => {
  const web = { ...suites[0], name: 'web', cwd: 'apps/web' };
  beforeEach(async () => {
    await q(
      `UPDATE projects SET integration_tests = jsonb_set(integration_tests, '{suites}', $2::jsonb) WHERE id=$1`,
      [w.projectId, JSON.stringify([...suites, web].map((s) => ({ ...s, repoId: w.repoId })))],
    );
  });
  const X = 'apps/server/test/x.test.ts';
  /** The requeues of the entries of these cards (events are kept across tests), in order. */
  const requeued = (cards: Array<{ id: string }>) =>
    q(
      `SELECT payload FROM events WHERE type='MergeCheckEntryRequeued'
          AND payload->>'entryId' IN (SELECT id::text FROM merge_check_entries WHERE card_id = ANY($1::uuid[]))
        ORDER BY seq`,
      [cards.map((c) => c.id)],
    ).then((rs) => rs.map((e) => e.payload));
  const failedOnce = (refs: Set<string>, n: number) => (n === 1 && refs.size > 0 ? [X] : []);

  it('one card: a failure next to a suite that could not run is not confirmed; the card lands after a full run', {
    timeout: 120_000,
  }, async () => {
    const [a] = await queueTogether(['Part run A']);
    const svc = fakeService(failedOnce);
    svc.cannotRun = (n) => (n === 1 ? ['web'] : []);
    await serve(svc);
    expect(svc.jobs[0]).toMatchObject({ refs: [a.ref], ran: ['server'], notRun: ['web'] });
    // no confirm job of only the failing file: the next job runs every suite in full
    expect(svc.jobs.every((j) => j.files.length === 0)).toBe(true);
    expect(svc.jobs[1]).toMatchObject({ refs: [a.ref], ran: ['server', 'web'], notRun: [] });
    expect(svc.jobs).toHaveLength(2);
    expect(landedRefs(svc)).toEqual([a.ref]);
    expect((await cardRow(a.id)).status).toBe('done');
    const [req] = await requeued([a]);
    expect(req).toMatchObject({ reason: 'not_run', attempts: 1 });
    expect(req.note).toBe('the merge check did not run: suite web could not run: tool missing');
  });

  it('one card: nothing lands while the suite keeps not running, even when the failing test passes again', {
    timeout: 120_000,
  }, async () => {
    const [a] = await queueTogether(['Never runs A']);
    const svc = fakeService(failedOnce);
    svc.cannotRun = () => ['web'];
    await serve(svc);
    expect(svc.jobs.map((j) => j.notRun)).toEqual([['web'], ['web'], ['web']]);
    expect(landedRefs(svc)).toEqual([]);
    expect(
      await q(`SELECT 1 FROM runner_commands WHERE type IN ('mergecheck.land','finalize.execute')`),
    ).toHaveLength(0);
    expect((await cardRow(a.id)).status).not.toBe('done');
  });

  it('three cards: all wait without a split while a suite could not run, then land as the normal rules decide', {
    timeout: 180_000,
  }, async () => {
    const cards = await queueTogether(['Part three A', 'Part three B', 'Part three C']);
    const red = cards[2];
    const svc = fakeService((s) => (s.has(red.ref) ? ['apps/server/test/c.test.ts'] : []));
    svc.cannotRun = (n) => (n === 1 ? ['web'] : []);
    await serve(svc);
    const all = cards.map((c) => c.ref);
    expect(svc.jobs[0]).toMatchObject({ refs: all, notRun: ['web'] });
    // the part run neither splits nor lands: the same three are tested again in full
    expect(svc.jobs[1]).toMatchObject({ refs: all, ran: ['server', 'web'], notRun: [] });
    const first = (await requeued(cards)).slice(0, 3);
    expect(first.map((p) => [p.reason, p.attempts, p.batchCap])).toEqual([
      ['not_run', 1, null],
      ['not_run', 1, null],
      ['not_run', 1, null],
    ]);
    expect(new Set(landedRefs(svc))).toEqual(new Set([cards[0].ref, cards[1].ref]));
    // only the first job was a part run: every later verdict (split, confirm, landing) came from jobs where web ran
    expect(svc.jobs.filter((j) => j.notRun.length > 0)).toHaveLength(1);
    expect((await cardRow(red.id)).stage).toBe('build');
  });

  it('a real failure still sends the card back with its failing tests once every suite ran', {
    timeout: 120_000,
  }, async () => {
    const [a] = await queueTogether(['Part run red A']);
    const svc = fakeService((s) => (s.size > 0 && [...s].some((x) => x === a.ref) ? [X] : []));
    svc.cannotRun = (n) => (n === 1 ? ['web'] : []);
    await serve(svc);
    expect(svc.jobs[0]?.notRun).toEqual(['web']);
    expect(landedRefs(svc)).toEqual([]);
    const row = await cardRow(a.id);
    expect(row.stage).toBe('build');
    const [failed] = await q(
      `SELECT payload FROM events WHERE type='MergeCheckFailed' AND payload->>'cardId'=$1`,
      [a.id],
    );
    expect(failed.payload.failing).toEqual([{ suite: 'server', failing: [{ file: X, name: 'breaks' }] }]);
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='evidence'`, [a.id]);
    expect(msgs.map((m) => m.body).join('\n')).toMatch(/x\.test\.ts[\s\S]*full log: expected 1 to be 2/);
  });

  it('a failure next to a suite that never runs pauses the lane after the not-run limit, with a Desk item', {
    timeout: 120_000,
  }, async () => {
    const [a] = await queueTogether(['Paused part run A']);
    const svc = fakeService(() => [X]);
    svc.cannotRun = () => ['web'];
    await serve(svc);
    expect(svc.jobs).toHaveLength(3);
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    const items = await q(`SELECT body FROM desk_items WHERE subkind='merge_check_paused' AND status='open'`);
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain('suite web could not run: tool missing');
    const [entry] = await q('SELECT status, attempts FROM merge_check_entries WHERE card_id=$1', [a.id]);
    expect(entry).toMatchObject({ status: 'queued', attempts: 3 });
    expect(
      await q(`SELECT 1 FROM runner_commands WHERE type IN ('mergecheck.land','finalize.execute')`),
    ).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM events WHERE type='MergeCheckFailed' AND payload->>'cardId'=$1`, [a.id]),
    ).toHaveLength(0);
  });
});
