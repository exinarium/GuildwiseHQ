import { randomUUID } from 'node:crypto';
import { POST_MERGE_UNITS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  postMergeBugContext,
  postMergeComment,
  postMergeGreenComment,
} from '../src/commands/post-merge-bugs.ts';
import {
  onPostMergeRunFinished,
  postMergeRunOutcome,
  postMergeRunsOf,
} from '../src/commands/post-merge-suites.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { freshState, hireDevopsEngineer } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', POST_MERGE_UNITS_CAPABILITY] });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const SUITE = {
  name: 'server',
  repoId: '',
  cwd: 'apps/server',
  cmd: ['pnpm', 'test'],
  kind: 'unit',
  timeoutMin: 30,
  destructive: false,
  confirmed: true,
};

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM post_merge_runs');
  await q('DELETE FROM post_merge_suite_bugs');
  await q('DELETE FROM test_suite_results WHERE post_merge_run_id IS NOT NULL');
  await q(
    `UPDATE projects SET post_merge_units=true, post_merge_known_failures='[]'::jsonb,
        integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb) WHERE id=$1`,
    [w.projectId, JSON.stringify([{ ...SUITE, repoId: w.repoId }])],
  );
});

type Failing = { file: string; name: string; message?: string };
const suite = (outcome: 'passed' | 'failed' | 'could_not_run', failing: Failing[] = [], reason?: string) => ({
  name: 'server',
  outcome,
  reason: reason ?? (outcome === 'passed' ? null : 'tests failed'),
  passed: 10,
  failed: failing.length,
  skipped: 0,
  durationMs: 100,
  failing,
  outputTail: null,
});

let clock = 0;
/** A finished run of the repository on development, inserted as GWP-187 leaves it; returns its outcome. */
async function finishedRun(o: {
  cardIds: string[];
  commit: string;
  suites?: unknown[];
  status?: 'done' | 'not_run';
  reasonKind?: string;
  workstation?: boolean;
}) {
  const id = randomUUID();
  const at = new Date(Date.UTC(2026, 11, 1) + ++clock * 60_000);
  await q(
    `INSERT INTO post_merge_runs (id, org_id, project_id, repo_id, branch, card_id, card_ids, commit, ran_commit, status,
        workstation_id, reason, reason_kind, suites, requested_at, finished_at)
     VALUES ($1,$2,$3,$4,'development',$5,$6::uuid[],$7,$7,$8,$9,$10,$11,$12::jsonb,$13,$13)`,
    [
      id,
      orgId,
      w.projectId,
      w.repoId,
      o.cardIds[o.cardIds.length - 1],
      o.cardIds,
      o.commit,
      o.status ?? 'done',
      o.workstation === false ? null : w.workstationId,
      o.status === 'not_run' ? 'the checkout failed' : null,
      o.reasonKind ?? null,
      JSON.stringify(o.suites ?? []),
      at,
    ],
  );
  const outcome = await postMergeRunOutcome(ctx().pool, id);
  if (!outcome) throw new Error('no outcome');
  return outcome;
}
const run = async (o: Parameters<typeof finishedRun>[0]) => {
  const outcome = await finishedRun(o);
  await onPostMergeRunFinished(ctx(), outcome);
  return outcome;
};

const bugCards = () => q(`SELECT * FROM cards WHERE origin='post_merge_suite' ORDER BY created_at`);
const messages = (cardId: string) =>
  q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 ORDER BY created_at`, [cardId]);
const bugRow = async (cardId: string) =>
  (await q('SELECT * FROM post_merge_suite_bugs WHERE card_id=$1', [cardId]))[0];
const envItems = () =>
  q(`SELECT * FROM desk_items WHERE subject_key LIKE 'post-merge-env:%' ORDER BY created_at`);
const mergedCard = async (title: string, paths: string[] = []) => {
  const c = await w.card({ title });
  if (paths.length)
    await q(
      `INSERT INTO card_diffs (card_id, sha, body, bytes, paths, created_at) VALUES ($1, 'abc', '', 0, $2::jsonb, now())`,
      [c.id, JSON.stringify(paths)],
    );
  return c;
};

const A = { file: 'apps/server/test/a.test.ts', name: 'adds > two' };
const B = { file: 'apps/server/test/b.test.ts', name: 'reads' };
const X = { file: 'apps/server/test/x.test.ts', name: 'new one' };

describe('a failing post-merge suite opens one bug card', () => {
  it('opens exactly one card with the suite, capped messages, the range since the last green run and the candidates', async () => {
    const a = await mergedCard('Older green merge', ['src/old.ts']);
    await run({ cardIds: [a.id], commit: 'g000000000green', suites: [suite('passed')] });
    const b = await mergedCard('Changed the adder', ['src/add.ts', 'src/util.ts']);
    const c = await mergedCard('Changed the reader', ['src/read.ts']);
    const long = `${'expected 2 to be 3\n'.repeat(70)}END-OF-MESSAGE`.slice(0, 1500);
    await run({
      cardIds: [b.id, c.id],
      commit: 'r111111111red',
      suites: [
        suite('failed', [
          { ...A, message: long },
          { ...B, message: 'boom' },
        ]),
      ],
    });
    const cards = await bugCards();
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card).toMatchObject({
      card_type: 'bug',
      origin: 'post_merge_suite',
      stage: 'build',
      status: 'queued',
      priority: 3,
      completion_action: 'merge',
      repo_id: w.repoId,
    });
    const wf = await q(
      `SELECT d.key FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.workflow_id WHERE v.id=$1`,
      [card.workflow_version_id],
    ).catch(() => []);
    const projectWf = (await q('SELECT workflow_key FROM projects WHERE id=$1', [w.projectId]))[0]
      .workflow_key;
    if (wf.length) expect(wf[0].key).toBe(projectWf);
    const context = String(card.fields.context);
    expect(context).toContain('unit suite "server"');
    expect(context).toContain('`apps/server/test/a.test.ts` > adds > two');
    expect(context).toContain('`apps/server/test/b.test.ts` > reads');
    expect(context).toContain('r111111111red');
    expect(context).toContain('g000000000green..r111111111red');
    expect(context).toContain(b.ref);
    expect(context).toContain(c.ref);
    expect(context).toContain('`src/add.ts`');
    expect(context).not.toContain(a.ref);
    expect(context).toContain('Command: `pnpm test` in `apps/server`');
    expect(context).toContain('expected 2 to be 3');
    expect(card.fields.requirements).toContain('green on development');
    expect(await bugRow(card.id)).toMatchObject({ state: 'failing', suite: 'server', repo_id: w.repoId });
    expect((await messages(card.id)).some((m) => m.body.startsWith('Opened by the post-merge run'))).toBe(
      true,
    );
  });

  it('the same failures again add one comment and no card; the same run twice adds nothing', async () => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'r1', suites: [suite('failed', [A, B])] });
    const [card] = await bugCards();
    const before = (await messages(card.id)).length;
    const r2 = await run({ cardIds: [b.id], commit: 'r2abcdef', suites: [suite('failed', [A, B])] });
    expect(await bugCards()).toHaveLength(1);
    const after = await messages(card.id);
    expect(after).toHaveLength(before + 1);
    expect(after[after.length - 1].body).toContain('r2abcdef');
    expect(after[after.length - 1].body).not.toContain('NEW');
    await onPostMergeRunFinished(ctx(), r2);
    expect(await messages(card.id)).toHaveLength(before + 1);
  });

  it('an extra failing test goes onto the open card marked new; the failing set is stored', async () => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'r1', suites: [suite('failed', [A, B])] });
    const [card] = await bugCards();
    await run({
      cardIds: [b.id],
      commit: 'r3',
      suites: [suite('failed', [A, B, { ...X, message: 'X broke' }])],
    });
    expect(await bugCards()).toHaveLength(1);
    const last = (await messages(card.id)).at(-1);
    expect(last.body).toContain('- NEW `apps/server/test/x.test.ts` > new one');
    expect(last.body).not.toContain('NEW `apps/server/test/a.test.ts`');
    expect(last.data.newFailures).toBe(1);
    const row = await bugRow(card.id);
    expect(row.failing).toHaveLength(3);
    expect(row.seen.map((s: any) => s.file)).toContain(X.file);
  });

  it('a green run comments "suite green again" once and does not close the card', async () => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'r1', suites: [suite('failed', [A])] });
    const [card] = await bugCards();
    await run({ cardIds: [b.id], commit: 'c0ffee1234567', suites: [suite('passed')] });
    const msgs = await messages(card.id);
    expect(msgs.at(-1).body).toContain('suite green again at c0ffee1234');
    expect((await bugCards())[0].status).toBe('queued');
    expect((await bugRow(card.id)).state).toBe('green');
    await run({ cardIds: [b.id], commit: 'c0ffee2', suites: [suite('passed')] });
    expect(await messages(card.id)).toHaveLength(msgs.length);
  });

  it.each([
    ['cancelled', `UPDATE cards SET status='cancelled' WHERE id=$1`],
    ['done', `UPDATE cards SET status='done' WHERE id=$1`],
    ['merged', `UPDATE cards SET merged_into_working_at=now() WHERE id=$1`],
  ])('after the open card is %s a new failure opens a new card', async (_label, sql) => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'r1', suites: [suite('failed', [A])] });
    const [card] = await bugCards();
    await q(sql, [card.id]);
    await run({ cardIds: [b.id], commit: 'r2', suites: [suite('failed', [A])] });
    expect(await bugCards()).toHaveLength(2);
  });

  it('a failed suite that names no test still opens one card', async () => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'r1', suites: [suite('failed', [], '3 tests failed')] });
    const cards = await bugCards();
    expect(cards).toHaveLength(1);
    expect(String(cards[0].fields.context)).toContain('the suite failed without naming a test');
  });
});

describe('a suite that could not run', () => {
  it('raises one DevOps Desk item, no bug card, counts repeats and is resolved by the next verdict', async () => {
    await hireDevopsEngineer(w);
    const b = await mergedCard('B');
    const reason = 'the test service postgres did not accept a connection';
    await run({ cardIds: [b.id], commit: 'n1', suites: [suite('could_not_run', [], reason)] });
    expect(await bugCards()).toHaveLength(0);
    let items = await envItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'escalation', subkind: 'environment_problem', status: 'open' });
    expect(items[0].subject_key).toBe(`post-merge-env:${w.projectId}:${w.repoId}:server`);
    expect(items[0].data.workstationId).toBe(w.workstationId);
    expect(items[0].options.map((o: any) => o.id)).toEqual(['env-fixed', 'env-devops']);
    expect(items[0].body).toContain(reason);
    await run({ cardIds: [b.id], commit: 'n2', suites: [suite('could_not_run', [], reason)] });
    items = await envItems();
    expect(items).toHaveLength(1);
    expect(items[0].repeat_count).toBe(2);
    await run({ cardIds: [b.id], commit: 'n3', suites: [suite('passed')] });
    expect((await envItems())[0].status).not.toBe('open');
    expect(await bugCards()).toHaveLength(0);
  });

  it('without a workstation the item has no "Let DevOps fix it" option', async () => {
    const b = await mergedCard('B');
    await run({
      cardIds: [b.id],
      commit: 'n1',
      workstation: false,
      suites: [suite('could_not_run', [], 'x')],
    });
    const [item] = await envItems();
    expect(item.options.map((o: any) => o.id)).toEqual(['env-fixed']);
  });

  it('a run whose checkout failed raises one item for the whole repository; transient kinds raise none', async () => {
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'n1', status: 'not_run', reasonKind: 'never_picked_up' });
    await run({ cardIds: [b.id], commit: 'n1', status: 'not_run', reasonKind: 'no_workstation' });
    expect(await envItems()).toHaveLength(0);
    await run({ cardIds: [b.id], commit: 'n1', status: 'not_run', reasonKind: 'checkout' });
    const items = await envItems();
    expect(items).toHaveLength(1);
    expect(items[0].subject_key).toBe(`post-merge-env:${w.projectId}:${w.repoId}:*`);
    expect(await bugCards()).toHaveLength(0);
  });
});

describe('known environment-only failures', () => {
  const KNOWN = { file: 'apps/server/test/installer.test.ts', name: 'installs the service' };
  const setKnown = (entries: unknown[], cookie = w.owner.cookie, status = 200) =>
    ok<any>(
      w.t.req('PUT', `/api/projects/${w.projectId}/post-merge-known-failures`, { cookie, body: { entries } }),
      status,
    );
  const entry = {
    repoId: null,
    suite: 'Server',
    file: './apps/server/test/installer.test.ts',
    test: '',
    environment: 'CI container',
    reason: 'needs systemd',
  };

  it('only the project Owner or an organization Owner/Admin edits the list; duplicates are refused', async () => {
    const member = await addMember(w, `mem-${randomUUID().slice(0, 6)}`);
    await setKnown([entry], member.cookie, 403);
    const body = await setKnown([entry]);
    expect(body.project.postMergeKnownFailures).toHaveLength(1);
    expect(body.project.postMergeKnownFailures[0].id).toBeTruthy();
    await setKnown([entry, entry], w.owner.cookie, 400);
    const events = await q(
      `SELECT 1 FROM events WHERE type='ProjectPostMergeKnownFailuresSet' AND stream_id LIKE $1`,
      [`%${w.projectId}%`],
    );
    const n = events.length;
    await setKnown([{ ...body.project.postMergeKnownFailures[0] }]);
    expect(
      (
        await q(`SELECT 1 FROM events WHERE type='ProjectPostMergeKnownFailuresSet' AND stream_id LIKE $1`, [
          `%${w.projectId}%`,
        ])
      ).length,
    ).toBe(n);
  });

  it('a run failing only in a known test opens no card, shows it as known and counts as green', async () => {
    await setKnown([entry]);
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'k1', suites: [suite('failed', [KNOWN])] });
    expect(await bugCards()).toHaveLength(0);
    const page = await postMergeRunsOf(ctx().pool, w.projectId);
    const dev = page.repos.find((x) => x.branch === 'development');
    expect(dev?.latest?.verdict).toBe('passed');
    expect(dev?.latest?.suites[0]?.failing).toEqual([
      { label: `${KNOWN.file} > ${KNOWN.name}`, known: 'needs systemd' },
    ]);
    expect(dev?.latest?.suites[0]?.known).toBe(1);
    // the known-only run is the start of the next card's range
    await run({ cardIds: [b.id], commit: 'k2red', suites: [suite('failed', [A])] });
    const [card] = await bugCards();
    expect(String(card.fields.context)).toContain('k1..k2red');
  });

  it('with an open card a known failure is left out of the comment and of the stored set', async () => {
    await setKnown([entry]);
    const b = await mergedCard('B');
    await run({ cardIds: [b.id], commit: 'k1', suites: [suite('failed', [A])] });
    const [card] = await bugCards();
    await run({ cardIds: [b.id], commit: 'k2', suites: [suite('failed', [A, KNOWN])] });
    const last = (await messages(card.id)).at(-1);
    expect(last.body).toContain('Known environment-only failures ignored: 1');
    expect(last.body).not.toContain('installer');
    const row = await bugRow(card.id);
    expect(row.seen.map((s: any) => s.file)).not.toContain(KNOWN.file);
  });
});

describe('the outcome and one failing suite', () => {
  it('the outcome carries the workstation the run went to', async () => {
    const o = await finishedRun({ cardIds: [randomUUID()], commit: 'w1', suites: [] });
    const ws = (await q('SELECT name FROM workstations WHERE id=$1', [w.workstationId]))[0];
    expect(o).toMatchObject({ workstationId: w.workstationId, workstationName: ws.name });
  });

  it('a suite that cannot be applied does not stop the others', async () => {
    const b = await mergedCard('B');
    const o = await finishedRun({ cardIds: [b.id], commit: 'm1', suites: [suite('failed', [A])] });
    const bad = { ...o, suites: [{ ...suite('failed', [A]), name: 'x'.repeat(70) } as never, ...o.suites] };
    await onPostMergeRunFinished(ctx(), { ...bad, cardId: b.id });
    expect((await bugCards()).length).toBeGreaterThanOrEqual(1);
  });
});

describe('texts', () => {
  const s = {
    name: 'server',
    outcome: 'failed' as const,
    failing: [],
    reason: null,
    environment: null,
    outputTail: null,
    cmd: ['pnpm', 'test'],
    cwd: 'apps/server',
  };
  it('the context says when there is no earlier green run and caps everything at 20,000 characters', () => {
    const text = postMergeBugContext({
      suite: s,
      repoName: 'core',
      branch: 'development',
      cardRef: 'GWP-1',
      runId: randomUUID(),
      workstationName: 'Desk',
      commit: 'abc',
      green: null,
      failing: Array.from({ length: 60 }, (_, i) => ({
        file: `t${i}.test.ts`,
        name: 'x',
        message: 'm'.repeat(1500),
      })),
      known: [],
      candidates: Array.from({ length: 25 }, (_, i) => ({ ref: `GWP-${i}`, title: 't', paths: ['a'] })),
    });
    expect(text).toContain('no earlier green post-merge run of this suite on development');
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text).toContain('+10 more');
  });
  it('the comment marks only new failures as new and lists those no longer failing', () => {
    const text = postMergeComment({
      suite: 'server',
      branch: 'development',
      cardRef: 'GWP-2',
      commit: '0123456789abc',
      failing: [A, X],
      previous: [A, B],
      seen: [A, B],
      knownCount: 0,
    });
    expect(text).toContain('at 0123456789 (development, after GWP-2)');
    expect(text).toContain('- NEW `apps/server/test/x.test.ts` > new one');
    expect(text).toContain('Still failing:\n- `apps/server/test/a.test.ts` > adds > two');
    expect(text).toContain('No longer failing:\n- `apps/server/test/b.test.ts` > reads');
    expect(text).not.toContain('Known environment-only');
  });
  it('the green comment', () => {
    expect(
      postMergeGreenComment({
        commit: 'abcdef0123456',
        runId: '12345678-0000',
        suite: 'server',
        branch: 'dev',
      }),
    ).toMatch(/^suite green again at abcdef0123 \(post-merge run 12345678/);
  });
});
