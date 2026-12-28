import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, runEmail, shotPath } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';
import { git } from '../support/vault.ts';

// The merge check before finalize: a merge card of a lane that ran green on the working branch alone waits in the queue
// of its working branch ('checking') and lands only when its check is green, with exactly the tested tree; a red card
// goes back to Build with the failing tests and the log and never reaches the working branch; a job that ends on the
// service's limit pauses the lane with one Desk item, and answering it on the Desk page tests the waiting card again.
// One user, one paired runner (mock runtime) on the toy repo, a builder and a reviewer. The merge-check service on the
// runner is a scripted stand-in on the service's socket (HTTP over a Unix socket, the real service's API): the real
// runner announces merge-check:1 because the socket exists, hands it every `mergecheck.run` job and lands a green chain
// itself with `mergecheck.land` (no rebase, final tree compared with the tested one, one push).
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const OWNER = { email: runEmail('mergeq'), name: 'E2E MergeQ', password: 'mergeq-password-12345' };
const HOME = paths.runnerHome('mergeq');
const SOCKET = join(HOME, 'merge-check', 'sock', 'service.sock');
let page: Page;
let api: APIRequestContext;
let projectId: string;
let repoId: string;

// ------------------------------------------------------------------------------------- the scripted merge-check service

type Verdict = 'pass' | 'fail' | 'limit' | 'hold';
interface Job {
  jobId: string;
  purpose: 'merge' | 'request' | 'baseline';
  base: { branch: string; commit: string };
  merges: Array<{ ref: string; branch: string; commit: string }>;
  tests: Array<{ suite: { name: string } }>;
}
interface Held {
  job: Job;
  view: Record<string, unknown>;
  logs: Record<string, string>;
}

/** The failing test of the red card and the line of its full log that must reach the card. */
const FAILING = { file: 'test/total.test.js', name: 'adds the shipping fee' };
const LOG_LINE = 'AssertionError: expected 12 to equal 15 (full log line from the merge check)';

class FakeService {
  readonly jobs = new Map<string, Held>();
  /** Every job as it arrived, in order. */
  readonly arrived: Job[] = [];
  /** What the next job gets; per card ref (a job with that card merged), else `byDefault`. */
  readonly byRef = new Map<string, Verdict>();
  byDefault: Verdict = 'pass';
  private server: Server | null = null;

  verdictFor(job: Job): Verdict {
    for (const m of job.merges) {
      const v = this.byRef.get(m.ref);
      if (v) return v;
    }
    return this.byDefault;
  }

  /** What the real service would test: the merges onto the base, in order, in the runner's clone of the toy repo. */
  private tested(job: Job): {
    base: string;
    merges: Array<{ ref: string; commit: string }>;
    commit: string;
    tree: string;
  } {
    let tree = git(paths.toyClone, 'rev-parse', `${job.base.commit}^{tree}`).trim();
    let head = job.base.commit;
    for (const m of job.merges) {
      tree = git(paths.toyClone, 'merge-tree', '--write-tree', head, m.commit)
        .trim()
        .split('\n')[0] as string;
      head = git(
        paths.toyClone,
        'commit-tree',
        tree,
        '-p',
        head,
        '-p',
        m.commit,
        '-m',
        `merge-check ${m.ref}`,
      ).trim();
    }
    return {
      base: job.base.commit,
      merges: job.merges.map((m) => ({ ref: m.ref, commit: m.commit })),
      commit: head,
      tree,
    };
  }

  private finish(h: Held, verdict: Exclude<Verdict, 'hold'>): void {
    const now = Date.now();
    const name = h.job.tests[0]?.suite.name ?? 'unit';
    const failed = verdict === 'fail';
    const result =
      verdict === 'limit'
        ? {
            jobId: h.job.jobId,
            status: 'timed_out',
            reason: 'the job ran out of its time limit',
            reasonKind: 'limit',
            tested: null,
            conflict: null,
            suites: [],
          }
        : {
            jobId: h.job.jobId,
            status: 'done',
            reason: null,
            reasonKind: null,
            tested: this.tested(h.job),
            conflict: null,
            suites: [
              {
                name,
                outcome: failed ? 'failed' : 'passed',
                reason: null,
                passed: 7,
                failed: failed ? 1 : 0,
                skipped: 0,
                durationMs: 1200,
                failing: failed ? [FAILING] : [],
                outputTail: failed ? `FAIL ${FAILING.file} > ${FAILING.name}` : null,
                log: failed ? 'unit.log' : null,
              },
            ],
          };
    if (failed) h.logs['unit.log'] = `RUN ${FAILING.file}\n${LOG_LINE}\n`;
    h.view = {
      ...h.view,
      state: 'done',
      position: null,
      result: { ...result, attempts: 1, startedAt: now - 1200, finishedAt: now, durationMs: 1200 },
    };
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  }

  async listen(): Promise<void> {
    mkdirSync(join(SOCKET, '..'), { recursive: true, mode: 0o700 });
    rmSync(SOCKET, { force: true });
    this.server = createServer(async (req, res) => {
      const json = (status: number, b: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      const url = new URL(req.url ?? '/', 'http://service');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // v1, jobs, <id>, logs, <name>
      if (url.pathname === '/v1/health')
        return json(200, { version: 'e2e', packageDir: '', unavailable: null });
      if (req.method === 'POST' && url.pathname === '/v1/jobs') {
        const job = (await this.body(req)) as Job;
        const h: Held = {
          job,
          logs: {},
          view: {
            jobId: job.jobId,
            state: 'running',
            position: null,
            acceptedAt: Date.now(),
            startedAt: Date.now(),
            attempts: 1,
            result: null,
          },
        };
        this.jobs.set(job.jobId, h);
        this.arrived.push(job);
        const v = this.verdictFor(job);
        if (v !== 'hold') this.finish(h, v);
        return json(202, h.view);
      }
      if (req.method === 'GET' && url.pathname === '/v1/jobs')
        return json(
          200,
          [...this.jobs.values()].map((h) => h.view),
        );
      const h = parts[2] ? this.jobs.get(parts[2]) : undefined;
      if (!h) return json(404, { error: 'no such job' });
      if (req.method === 'DELETE') {
        h.view = { ...h.view, state: 'done' };
        return json(202, { cancelled: true });
      }
      if (parts[3] === 'logs') {
        const text = h.logs[parts[4] ?? ''];
        if (text === undefined) return json(404, { error: 'no such log' });
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end(text);
      }
      // a long poll: up to a second for the job to end
      const until = Date.now() + Math.min(Number(url.searchParams.get('waitMs') ?? 0), 1000);
      while (h.view.state !== 'done' && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      return json(200, h.view);
    });
    await new Promise<void>((resolve) => this.server?.listen(SOCKET, resolve));
  }

  /** Ends a held job now. */
  release(jobId: string, verdict: Exclude<Verdict, 'hold'>): void {
    const h = this.jobs.get(jobId);
    if (h) this.finish(h, verdict);
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

const service = new FakeService();
const jobsWith = (ref: string) => service.arrived.filter((j) => j.merges.some((m) => m.ref === ref));
const waitJob = (what: string, pred: (j: Job) => boolean, ms = 60_000) =>
  waitFor(
    what,
    async () => service.arrived.find(pred) ?? null,
    (j) => !!j,
    ms,
  ) as Promise<Job>;

// ----------------------------------------------------------------------------------------------------------- helpers

interface CardRow {
  id: string;
  ref: string;
  stage: string;
  status: string;
  finalize_state: string | null;
  head_sha: string | null;
}
const card = async (ref: string) => (await q<CardRow>('SELECT * FROM cards WHERE ref=$1', [ref]))[0];
const waitCard = async (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 120_000) =>
  (await waitFor(`${ref} ${what}`, () => card(ref), pred, ms)) as CardRow;
const thread = async (cardId: string) =>
  (
    await q<{ body: string }>(
      'SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at, event_seq',
      [cardId],
    )
  ).map((m) => m.body);
const entries = (cardId: string) =>
  q<{ status: string; branch: string }>('SELECT status, branch FROM merge_check_entries WHERE card_id=$1', [
    cardId,
  ]);
const lane = async () =>
  (
    await q<{ armed: boolean; paused: boolean }>(
      'SELECT armed, paused FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2',
      [projectId, repoId],
    )
  )[0];
const pauseItems = () =>
  q<{ id: string; title: string; status: string }>(
    `SELECT id, title, status FROM desk_items WHERE project_id=$1 AND subkind='merge_check_paused' ORDER BY created_at`,
    [projectId],
  );
interface BatchRow {
  kind: string;
  status: string;
  verdict: string | null;
  base_tree: string | null;
  card_ids: string[];
}
/** Every service job of the project's lane, oldest first. */
const batches = () =>
  q<BatchRow>(
    'SELECT kind, status, verdict, base_tree, card_ids FROM merge_check_batches WHERE project_id=$1 ORDER BY requested_at',
    [projectId],
  );
/** The fix cards the merge check opened for the unit suite (one per suite while it fails). */
const fixCards = () =>
  q<{
    card_id: string;
    state: string;
    seen: Array<{ file: string; name: string }>;
    last_run_id: string | null;
  }>(
    `SELECT b.card_id, b.state, b.seen, b.last_run_id FROM post_merge_suite_bugs b
      WHERE b.project_id=$1 AND b.suite_key='unit' ORDER BY b.created_at`,
    [projectId],
  );
const originMain = () => git(paths.origin, 'rev-parse', 'main').trim();
/** Someone else pushes a commit to origin's main (another clone of the toy repo). */
function pushToOrigin(file: string): string {
  const other = join(HOME, '..', 'mergeq-other');
  rmSync(other, { recursive: true, force: true });
  git(join(HOME, '..'), 'clone', '--quiet', paths.origin, other);
  writeFileSync(join(other, file), 'a change on the working branch that breaks the unit suite\n');
  git(other, 'add', file);
  git(
    other,
    '-c',
    'user.name=E2E Other',
    '-c',
    'user.email=other@e2e.test',
    'commit',
    '--quiet',
    '-m',
    `Add ${file}`,
  );
  git(other, 'push', '--quiet', 'origin', 'HEAD:main');
  return git(other, 'rev-parse', 'HEAD').trim();
}
const onOrigin = (ref: string): boolean => {
  try {
    git(paths.origin, 'cat-file', '-e', `main:.guildwise-mock/${ref}.txt`);
    return true;
  } catch {
    return false;
  }
};

/** Whether commit `sha` is on origin's main (false also when origin does not have the commit at all). */
const onOriginMain = (sha: string): boolean => {
  try {
    git(paths.origin, 'merge-base', '--is-ancestor', sha, 'main');
    return true;
  } catch {
    return false;
  }
};

async function createCard(title: string) {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: {
        context: 'The toy project adds a shipping fee.',
        affectedAreas: 'index.js',
        constraints: 'Keep the fee in one place.',
        testPlan: 'Run the unit tests',
        requirements: 'Add the fee.',
        acceptanceCriteria: ['The fee is added'],
      },
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  // specified at once: nothing required is missing
  expect(body.missing ?? body.card?.missing ?? []).toEqual([]);
  return body.card as { id: string; ref: string };
}

/** Reviewed, then waiting in Finalize for the owner (no BA and no tester on this team). */
async function atFinalize(ref: string): Promise<CardRow> {
  const reviewed = await waitCard(
    ref,
    'reviewed',
    (c) => !!c && ['test', 'finalize'].includes(c.stage) && c.status !== 'running',
    180_000,
  );
  if (reviewed.stage !== 'finalize' || reviewed.status !== 'queued') {
    const move = await api.post(`/api/cards/${reviewed.id}/move`, {
      data: { toStage: 'finalize', reason: 'tested elsewhere in this spec' },
    });
    expect(move.ok(), await move.text()).toBeTruthy();
  }
  return waitCard(ref, 'queued in Finalize', (c) => c?.stage === 'finalize' && c.status === 'queued', 30_000);
}

async function pressFinalize(ref: string): Promise<void> {
  await page.goto(`/cards/${ref}`);
  const panel = page.getByTestId('finalize-panel');
  await expect(panel.getByTestId('finalize-plain-action')).toContainText('straight into main');
  await panel.getByTestId('finalize-button').click();
}

// ------------------------------------------------------------------------------------------------------------- tests

type Cards = {
  arming: string;
  waiting: string;
  red: string;
  baseOne: string;
  baseTwo: string;
  carrier: string;
  stranded: string;
};
const refs: Cards = { arming: '', waiting: '', red: '', baseOne: '', baseTwo: '', carrier: '', stranded: '' };
const ids: Cards = { arming: '', waiting: '', red: '', baseOne: '', baseTwo: '', carrier: '', stranded: '' };

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test.afterAll(async () => {
  await service.close();
});

test('setup: the merge-check service socket, a paired mock runner that announces merge-check:1, project MCQ on the toy repo', async () => {
  await service.listen();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Merge Check Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () =>
      (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        connected: boolean;
      }>,
    (w) => w[0]?.connected === true,
    30_000,
  );
  const workstationId = ws[0]?.id as string;
  // the runner offers the merge check only because the service's socket exists
  const caps = await waitFor(
    'the merge-check capabilities',
    async () =>
      (
        await q<{ capabilities: string[] }>(
          'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
          [workstationId],
        )
      )[0]?.capabilities ?? [],
    (c) => c.includes('merge-check:1') && c.includes('merge-check-land:1'),
    30_000,
  );
  expect(caps).toContain('merge-check:1');
  const proj = await api.post('/api/projects', { data: { key: 'MCQ', name: 'Merge check queue project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  for (const [name, roleKey] of [
    ['Mira', 'builder'],
    ['Quin', 'reviewer'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority: 'senior', workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
});

test('seven merge cards reach Finalize; the project gets one confirmed unit suite', async () => {
  test.setTimeout(900_000);
  const a = await createCard('Arming card');
  const b = await createCard('Waiting card');
  const c = await createCard('Red card');
  const d = await createCard('Base failure card one');
  const e = await createCard('Base failure card two');
  const f = await createCard('Card carrying a cancelled commit');
  const g = await createCard('Card whose workstation stops offering the check');
  refs.arming = a.ref;
  refs.waiting = b.ref;
  refs.red = c.ref;
  refs.baseOne = d.ref;
  refs.baseTwo = e.ref;
  refs.carrier = f.ref;
  ids.arming = a.id;
  ids.waiting = b.id;
  ids.red = c.id;
  ids.baseOne = d.id;
  ids.baseTwo = e.id;
  ids.carrier = f.id;
  refs.stranded = g.ref;
  ids.stranded = g.id;
  // all built before the suite is confirmed: a confirmed suite adds handoff checks the toy repo cannot run
  for (const ref of [a.ref, b.ref, c.ref, d.ref, e.ref, f.ref, g.ref]) await atFinalize(ref);
  // one confirmed unit suite of the toy repo: what the merge check runs (set once the cards are built)
  const url = `/api/projects/${projectId}/integration-tests`;
  const settings = (await (await api.get(url)).json()).settings as Record<string, unknown>;
  const put = await api.put(url, {
    data: {
      settings: {
        ...settings,
        suites: [
          {
            name: 'unit',
            repoId,
            cwd: '.',
            cmd: ['npm', 'test'],
            kind: 'unit',
            timeoutMin: 10,
            handoffCmd: ['npx', 'vitest', 'related', '--run', '{files}'],
            handoffTimeoutMin: 5,
            confirmed: true,
          },
        ],
      },
    },
  });
  expect(put.status(), await put.text()).toBe(200);
  // the run after the merge is the switch of another change; off here so only the merge check runs suites
  await q('UPDATE projects SET post_merge_units=false WHERE id=$1', [projectId]);
  expect(
    (
      await q<{ merge_check_enabled: boolean }>('SELECT merge_check_enabled FROM projects WHERE id=$1', [
        projectId,
      ])
    )[0]?.merge_check_enabled,
  ).toBe(true);
});

test('the first card of a lane lands as today and arms the lane with a job of the working branch alone', async () => {
  const before = originMain();
  await pressFinalize(refs.arming);
  await waitCard(refs.arming, 'done', (x) => x?.status === 'done');
  expect(onOrigin(refs.arming)).toBe(true);
  expect(originMain()).not.toBe(before);
  expect(await entries(ids.arming)).toHaveLength(0);
  const baseline = await waitJob('the baseline job', (j) => j.purpose === 'baseline');
  expect(baseline.merges).toEqual([]);
  expect(baseline.tests.map((t) => t.suite.name)).toEqual(['unit']);
  await waitFor('the lane armed', lane, (l) => l?.armed === true, 30_000);
});

test('a card of an armed lane waits in the queue (checking) and does not land; a job that ends on the limit pauses the lane with one Desk item', async () => {
  service.byRef.set(refs.waiting, 'limit');
  const before = originMain();
  await pressFinalize(refs.waiting);
  const queued = await waitCard(refs.waiting, 'checking', (x) => x?.finalize_state === 'checking', 30_000);
  expect(queued.stage).toBe('finalize');
  const job = await waitJob('the job of the waiting card', (j) =>
    j.merges.some((m) => m.ref === refs.waiting),
  );
  expect(job.purpose).toBe('merge');
  expect(job.merges.map((m) => m.ref)).toEqual([refs.waiting]);
  // the runner filled in origin's tip as the base
  expect(job.base.commit).toBe(before);
  await waitFor('the lane paused', lane, (l) => l?.paused === true, 60_000);
  const items = await pauseItems();
  expect(items).toHaveLength(1);
  expect(items[0]?.status).toBe('open');
  expect(items[0]?.title).toBe('The merge check of main is paused');
  // nothing landed untested: the card still waits, origin is unchanged
  const waiting = await card(refs.waiting);
  expect(waiting?.status).not.toBe('done');
  expect(waiting?.finalize_state).toBe('checking');
  expect((await entries(ids.waiting))[0]?.status).toBe('queued');
  expect(originMain()).toBe(before);
  expect(onOrigin(refs.waiting)).toBe(false);
  expect(jobsWith(refs.waiting)).toHaveLength(1);
  expect(await thread(ids.waiting)).toEqual(
    expect.arrayContaining([expect.stringContaining('In the merge check queue of main, place 1')]),
  );
});

test('"It is fixed: test again" on the Desk page resumes the lane: the waiting card is tested and lands with exactly the tested tree', async () => {
  service.byRef.set(refs.waiting, 'pass');
  const [item] = await pauseItems();
  await page.goto('/desk');
  await page.getByTestId('desk-list').getByRole('button', { name: item?.title, exact: true }).click();
  const article = page.getByRole('article', { name: item?.title });
  await expect(article).toBeVisible();
  await expect(article).toContainText('nothing lands untested');
  await page.screenshot({ path: shotPath('merge-check-paused-desk.png'), fullPage: true });
  const fixed = article.getByRole('radio', { name: /^It is fixed: test again/ });
  await fixed.check();
  await expect(fixed).toBeChecked();
  await article.getByRole('button', { name: 'Answer' }).click();
  await expect(article).toHaveCount(0);
  await waitFor('the item answered', pauseItems, (xs) => xs[0]?.status === 'answered', 30_000);
  await waitFor('the lane resumed', lane, (l) => l?.paused === false, 30_000);
  // a new job for the waiting card
  await waitFor(
    'a second job of the waiting card',
    async () => jobsWith(refs.waiting).length,
    (n) => n >= 2,
    60_000,
  );
  const second = jobsWith(refs.waiting)[1] as Job;
  await waitCard(refs.waiting, 'done', (x) => x?.status === 'done');
  expect(onOrigin(refs.waiting)).toBe(true);
  // exactly the tested result landed: origin's main has the tested tree on top of the tested base
  const tested = service.jobs.get(second.jobId)?.view.result as { tested: { base: string; tree: string } };
  expect(git(paths.origin, 'rev-parse', 'main^{tree}').trim()).toBe(tested.tested.tree);
  expect(git(paths.origin, 'rev-parse', 'main^1').trim()).toBe(tested.tested.base);
  // the card is done before its entry moves from landing to landed
  await waitFor(
    'the entry of the waiting card landed',
    () => entries(ids.waiting),
    (xs) => xs[0]?.status === 'landed',
    30_000,
  );
  // only one open pause item was ever made for this lane
  expect((await pauseItems()).filter((i) => i.status === 'open')).toHaveLength(0);
});

test('a red card never reaches the working branch: it goes back to Build with the failing test and the log on the card', async () => {
  service.byRef.set(refs.red, 'fail');
  const before = originMain();
  const batchesBefore = (await batches()).length;
  await pressFinalize(refs.red);
  await waitCard(
    refs.red,
    'checking',
    (x) => x?.finalize_state === 'checking' || x?.stage === 'build',
    30_000,
  );
  await waitFor(
    'the red card back in Build',
    async () =>
      (
        await q<{ to_stage: string }>(
          `SELECT t.to_stage FROM card_transitions t WHERE t.card_id=$1 AND t.from_stage='finalize' ORDER BY t.id`,
          [ids.red],
        )
      ).map((t) => t.to_stage),
    (s) => s.includes('build'),
    120_000,
  );
  expect(originMain()).toBe(before);
  expect(onOrigin(refs.red)).toBe(false);
  const failed = await waitFor(
    'the failure on the card',
    () => thread(ids.red),
    (t) => t.some((b) => b.includes(FAILING.name)) && t.some((b) => b.includes(LOG_LINE)),
    30_000,
  );
  expect(failed.join('\n')).toContain(FAILING.file);
  const e = await q<{ status: string }>('SELECT status FROM merge_check_entries WHERE card_id=$1', [ids.red]);
  expect(e.map((x) => x.status)).not.toContain('landed');
  expect(e.map((x) => x.status)).toEqual(['red']);
  expect((await card(refs.red))?.stage).toBe('build');
  // every job that merged the red card was red, and no landing of it reached origin
  expect(jobsWith(refs.red).length).toBeGreaterThanOrEqual(1);
  // judged, not tested again for good: at most one job of the working branch alone, every finished job knows its base
  // tree, and the red card was judged "base unknown" at most once
  const mine = (await batches()).slice(batchesBefore);
  expect(mine.filter((b) => b.kind === 'base').length).toBeLessThanOrEqual(1);
  expect(mine.filter((b) => b.verdict === 'unknown_base').length).toBeLessThanOrEqual(1);
  expect(mine.filter((b) => b.status === 'done' && !b.base_tree)).toEqual([]);
  expect(mine.length).toBeLessThanOrEqual(4);
  expect((await batches()).filter((b) => b.status === 'done' && !b.base_tree)).toEqual([]);
  // the lane is not held by the red card
  expect(await lane()).toMatchObject({ paused: false });
});

test('a test that also fails on the working branch without the card: the card lands, says so, exactly one fix card is opened, and the next card updates it', async () => {
  test.setTimeout(600_000);
  const d = { ref: refs.baseOne, id: ids.baseOne };
  const e = { ref: refs.baseTwo, id: ids.baseTwo };
  for (const x of [d, e]) expect((await card(x.ref))?.stage).toBe('finalize');
  // the working branch moves to a commit on which the unit suite fails, the same test the cards fail
  const moved = pushToOrigin('base-breaker.txt');
  service.byDefault = 'fail'; // jobs of the working branch alone
  service.byRef.set(d.ref, 'fail');
  service.byRef.set(e.ref, 'fail');
  expect(await fixCards()).toEqual([]);

  // first card: not held, lands with exactly the tested tree on the moved base, and the card says why
  const baseJobsBefore = service.arrived.filter((j) => j.purpose === 'baseline').length;
  await pressFinalize(d.ref);
  await waitCard(d.ref, 'done', (x) => x?.status === 'done', 180_000);
  expect(onOrigin(d.ref)).toBe(true);
  expect(git(paths.origin, 'rev-parse', 'main^1').trim()).toBe(moved);
  const dJobs = jobsWith(d.ref);
  const dLast = service.jobs.get((dJobs.at(-1) as Job).jobId)?.view.result as {
    tested: { base: string; tree: string };
  };
  expect(dLast.tested.base).toBe(moved);
  expect(git(paths.origin, 'rev-parse', 'main^{tree}').trim()).toBe(dLast.tested.tree);
  // the entry is marked landed right after the card's own finalize result is applied
  await waitFor(
    'the entry of d is landed',
    () => entries(d.id),
    (r) => r[0]?.status === 'landed',
    30_000,
  );
  const dThread = await waitFor(
    'the not-its-fault note on the first card',
    () => thread(d.id),
    (t) => t.some((b) => b.includes('fails on main without this card too, not held for it')),
    30_000,
  );
  expect(dThread.join('\n')).toContain('unit: fails on main without this card too');
  // one job of the moved working branch alone, and it failed the same test
  const baseJobs = service.arrived.filter((j) => j.purpose === 'baseline').slice(baseJobsBefore);
  expect(baseJobs).toHaveLength(1);
  expect(baseJobs[0]?.base.commit).toBe(moved);
  expect(baseJobs[0]?.merges).toEqual([]);
  const first = await waitFor('one fix card for the unit suite', fixCards, (xs) => xs.length >= 1, 30_000);
  expect(first).toHaveLength(1);
  expect(first[0]?.state).toBe('failing');
  expect(first[0]?.seen).toEqual(expect.arrayContaining([expect.objectContaining({ name: FAILING.name })]));
  const fix = (
    await q<{ ref: string; origin: string; status: string }>(
      'SELECT ref, origin, status FROM cards WHERE id=$1',
      [first[0]?.card_id],
    )
  )[0];
  expect(fix?.origin).toBe('post_merge_suite');
  expect(fix?.status).not.toBe('done');

  // second card on the next base (the first card's landing): it lands too, and the same fix card is updated
  await pressFinalize(e.ref);
  await waitCard(e.ref, 'done', (x) => x?.status === 'done', 180_000);
  expect(onOrigin(e.ref)).toBe(true);
  // the entry is marked landed right after the card's own finalize result is applied
  await waitFor(
    'the entry of e is landed',
    () => entries(e.id),
    (r) => r[0]?.status === 'landed',
    30_000,
  );
  await waitFor(
    'the not-its-fault note on the second card',
    () => thread(e.id),
    (t) => t.some((b) => b.includes('fails on main without this card too, not held for it')),
    30_000,
  );
  const second = await waitFor(
    'the same fix card updated',
    fixCards,
    (xs) => xs.length === 1 && xs[0]?.last_run_id !== first[0]?.last_run_id,
    30_000,
  );
  expect(second).toHaveLength(1);
  expect(second[0]?.card_id).toBe(first[0]?.card_id);
  expect(
    (
      await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM cards WHERE project_id=$1 AND origin='post_merge_suite'`,
        [projectId],
      )
    )[0]?.n,
  ).toBe(1);
  // every finished job knows its base tree; nothing holds the lane
  expect((await batches()).filter((b) => b.status === 'done' && !b.base_tree)).toEqual([]);
  expect(await lane()).toMatchObject({ paused: false });
  service.byDefault = 'pass';
});

test('a card whose branch carries a cancelled card commit is tested, then refused at the landing: nothing is pushed and the entry is withdrawn', async () => {
  const x = { ref: refs.carrier, id: ids.carrier };
  expect((await card(x.ref))?.stage).toBe('finalize');
  // the red card is cancelled; the carrier's branch is recorded as built on a commit of it. In this classic workflow no
  // card is built ahead on another card's branch, so the record is the exclusion-only row the cancel writes for such a
  // branch (state 'superseded': it does not hold the card, it only names the commit that may never land through it).
  const cancel = await api.post(`/api/cards/${refs.red}/cancel`, { data: { reason: 'No longer needed' } });
  expect(cancel.status(), await cancel.text()).toBe(200);
  expect((await card(refs.red))?.status).toBe('cancelled');
  const branch = (await q<{ branch_name: string }>('SELECT branch_name FROM cards WHERE id=$1', [x.id]))[0]
    ?.branch_name as string;
  expect(branch).toBeTruthy();
  const own = git(paths.toyClone, 'rev-list', '--reverse', branch, '--not', '--remotes')
    .trim()
    .split('\n')
    .filter(Boolean);
  const carried = own[0] ?? git(paths.toyClone, 'rev-parse', branch).trim();
  await q(
    `INSERT INTO dependency_decisions (id, org_id, project_id, card_id, cancelled_card_id, dep_kind, built_on_sha, state,
       opened_at, decided_at)
     SELECT gen_random_uuid(), c.org_id, c.project_id, c.id, $2, 'code', $3, 'superseded', now(), now()
       FROM cards c WHERE c.id=$1`,
    [x.id, ids.red, carried],
  );

  service.byRef.set(x.ref, 'pass');
  const before = originMain();
  const deskBefore = await q<{ id: string }>(
    `SELECT id FROM desk_items WHERE card_id=$1 AND subkind='finalize_failed'`,
    [x.id],
  );
  expect(deskBefore).toEqual([]);
  await pressFinalize(x.ref);
  // the check itself runs (green); the landing then refuses the card before anything is pushed
  await waitJob('the job of the carrier card', (j) => j.merges.some((m) => m.ref === x.ref));
  const withdrawn = await waitFor(
    'the carrier entry withdrawn',
    () => entries(x.id),
    (e) => e.some((r) => r.status === 'withdrawn'),
    120_000,
  );
  expect(withdrawn.map((r) => r.status)).not.toContain('landed');
  expect(originMain()).toBe(before);
  expect(onOrigin(x.ref)).toBe(false);
  expect(onOriginMain(`${before}^`)).toBe(true);
  expect(onOriginMain(carried)).toBe(false);
  expect((await card(x.ref))?.status).not.toBe('done');
  // the reason is on the card and on the Desk, naming the commit and the cancelled card
  const reason = `carries commit ${carried.slice(0, 12)} of cancelled ${refs.red}`;
  await waitFor(
    'the refusal on the card',
    () => thread(x.id),
    (t) => t.some((b) => b.includes(reason)),
    30_000,
  );
  const desk = await waitFor(
    'one finalize-failed Desk item',
    () =>
      q<{ title: string; body: string }>(
        `SELECT title, body FROM desk_items WHERE card_id=$1 AND subkind='finalize_failed'`,
        [x.id],
      ),
    (xs) => xs.length >= 1,
    30_000,
  );
  expect(desk).toHaveLength(1);
  expect(desk[0]?.body).toContain(reason);
  // the lane is not held by the refused card
  expect(await lane()).toMatchObject({ paused: false });
  expect(originMain()).toBe(before);
});

test('a lane whose workstation stops offering the check: the running job ends at once, the lane pauses with one Desk item naming the card and merge-check:1, nothing lands; when the workstation offers it again the lane goes on by itself', async () => {
  test.setTimeout(360_000);
  const x = { ref: refs.stranded, id: ids.stranded };
  expect((await card(x.ref))?.stage).toBe('finalize');
  expect(await lane()).toMatchObject({ paused: false });
  const workstationId = (await (await api.get('/api/workstations')).json()).workstations[0].id as string;
  const caps = async () =>
    (
      await q<{ capabilities: string[] }>(
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [workstationId],
      )
    )[0]?.capabilities ?? [];
  const landCommands = async () =>
    (
      await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1 AND type='mergecheck.land'`,
        [workstationId],
      )
    )[0]?.n ?? 0;
  const openPauseItems = async () =>
    q<{ id: string; title: string; body: string; status: string }>(
      `SELECT id, title, body, status FROM desk_items WHERE project_id=$1 AND subkind='merge_check_paused' AND status='open'`,
      [projectId],
    );
  const itemsBefore = (await pauseItems()).length;
  const landsBefore = await landCommands();
  const before = originMain();

  // the card's job is running on the workstation (the service holds it)
  service.byRef.set(x.ref, 'hold');
  await pressFinalize(x.ref);
  await waitCard(x.ref, 'checking', (c) => c?.finalize_state === 'checking', 30_000);
  const held = await waitJob('the held job of the card', (j) => j.merges.some((m) => m.ref === x.ref));
  await waitFor(
    'the entry testing',
    () => entries(x.id),
    (r) => r[0]?.status === 'testing',
    30_000,
  );

  // the workstation stops offering the merge check
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, 'merge-check:1') WHERE workstation_id=$1`,
    [workstationId],
  );
  expect(await caps()).not.toContain('merge-check:1');

  // the running job is ended now (not after its deadline), the entry is queued again, the lane is paused with one item
  await waitFor(
    'the lane paused for a workstation',
    () =>
      q<{ paused: boolean; pause_cause: string | null }>(
        'SELECT paused, pause_cause FROM merge_check_lanes WHERE project_id=$1 AND repo_id=$2',
        [projectId, repoId],
      ),
    (r) => r[0]?.paused === true && r[0]?.pause_cause === 'no_workstation',
    60_000,
  );
  const ended = await q<{ status: string; verdict: string | null; reason_kind: string | null }>(
    `SELECT status, verdict, reason_kind FROM merge_check_batches WHERE project_id=$1 AND $2 = ANY(card_ids)`,
    [projectId, x.id],
  );
  expect(ended).toEqual([{ status: 'not_run', verdict: 'not_run', reason_kind: 'unavailable' }]);
  expect((await entries(x.id))[0]?.status).toBe('queued');
  const cancels = await q<{ payload: { jobId?: string } }>(
    `SELECT payload FROM runner_commands WHERE workstation_id=$1 AND type='mergecheck.cancel'`,
    [workstationId],
  );
  expect(cancels.map((c) => c.payload.jobId)).toContain(held.jobId);
  const open = await openPauseItems();
  expect(open).toHaveLength(1);
  expect(open[0]?.title).toBe('The merge check of main waits for a computer');
  expect(open[0]?.body).toContain(x.ref);
  expect(open[0]?.body).toContain('Merge Check Box');
  expect(open[0]?.body).toContain('merge-check:1');
  expect(open[0]?.body).toContain('Nothing lands untested');

  // a late green answer of the ended job changes nothing; repeated sweeps add no item and land nothing
  service.release(held.jobId, 'pass');
  await page.waitForTimeout(15_000);
  expect(await openPauseItems()).toHaveLength(1);
  expect((await pauseItems()).length).toBe(itemsBefore + 1);
  expect(await lane()).toMatchObject({ paused: true });
  expect((await entries(x.id))[0]?.status).toBe('queued');
  expect(jobsWith(x.ref)).toHaveLength(1);
  expect(await landCommands()).toBe(landsBefore);
  expect(originMain()).toBe(before);
  expect(onOrigin(x.ref)).toBe(false);
  expect((await card(x.ref))?.finalize_state).toBe('checking');

  // the owner sees it on the Desk page
  await page.goto('/desk');
  await page.getByTestId('desk-list').getByRole('button', { name: open[0]?.title, exact: true }).click();
  const article = page.getByRole('article', { name: open[0]?.title });
  await expect(article).toBeVisible();
  await expect(article).toContainText(x.ref);
  await expect(article).toContainText('merge-check:1');
  await page.screenshot({ path: shotPath('merge-check-no-workstation-desk.png'), fullPage: true });

  // the workstation offers the merge check again: without any answer the lane goes on, the item closes, the card lands
  service.byRef.set(x.ref, 'pass');
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, 'merge-check:1') WHERE workstation_id=$1`,
    [workstationId],
  );
  await waitFor('the lane resumed by itself', lane, (l) => l?.paused === false, 60_000);
  // closed by the system, not by an answer of the owner
  const closed = await waitFor(
    'the pause item closed',
    () =>
      q<{ status: string; answer_option: string | null; answered_by: unknown }>(
        'SELECT status, answer_option, answered_by FROM desk_items WHERE id=$1',
        [open[0]?.id],
      ),
    (r) => !!r[0] && r[0].status !== 'open',
    30_000,
  );
  expect(closed[0]?.answer_option).not.toBe('fixed');
  await waitCard(x.ref, 'done', (c) => c?.status === 'done', 180_000);
  await waitFor(
    'the entry landed',
    () => entries(x.id),
    (r) => r[0]?.status === 'landed',
    30_000,
  );
  expect(onOrigin(x.ref)).toBe(true);
  // it landed with the green job's tested tree, after a second job (the first one was ended)
  const jobs = jobsWith(x.ref);
  expect(jobs).toHaveLength(2);
  const tested = service.jobs.get((jobs[1] as Job).jobId)?.view.result as { tested: { tree: string } };
  expect(git(paths.origin, 'rev-parse', 'main^{tree}').trim()).toBe(tested.tested.tree);
  expect(await openPauseItems()).toHaveLength(0);
  expect((await pauseItems()).length).toBe(itemsBefore + 1);
});
