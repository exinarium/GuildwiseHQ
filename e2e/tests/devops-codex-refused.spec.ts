import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, paths, runEmail } from '../support/env.ts';
import { killRunner, pairRunner, startRunner } from '../support/runner.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

// DevOps on Codex stays refused until the runner can read and check every command Codex sends through its JavaScript `exec`
// tool on a real Codex (the real-program proof on a devbox). The server refuses to move the DevOps engineer onto Codex with
// the reason that names the exec tool form and the three guarantees. An engineer already on Codex is refused by the runner
// process itself before anything runs or is held: the request ends failed with the same reason, and no other DevOps request
// is affected (back on Claude Code it is dispatched again). Its own owner and a paired mock workstation with a runner process.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: runEmail('devopscodex'),
  name: 'E2E DevopsCodex',
  password: 'devopscodex-password-12345',
};
const HOME = paths.runnerHome('devops-codex');
const WS = 'Codex Box';
const PROVEN = 'Codex 0.163.0 and 0.180.0';
const GUARANTEES = /approval ceiling.*worktree protection.*grant folders/s;

let api: APIRequestContext;
let page: Page;
let workstationId: string;
let devopsId: string;
/** The runtime and model the DevOps engineer was hired on at pairing. */
let hired: { runtime: string; model: string };

interface RequestRow {
  id: string;
  status: string;
  shift_id: string | null;
  thread_id: string;
}
const requestById = async (id: string) =>
  (
    await q<RequestRow>('SELECT id, status, shift_id, thread_id FROM devops_requests WHERE id=$1', [id])
  )[0] as RequestRow;
const threadBodies = async (threadId: string) =>
  (
    await q<{ body: string }>(
      `SELECT payload->>'body' AS body FROM events
        WHERE type='ThreadMessagePosted' AND payload->>'threadId'=$1 ORDER BY seq`,
      [threadId],
    )
  ).map((m) => m.body);
const dispatchedShifts = async (id: string) =>
  q<{ shift_id: string }>(
    `SELECT payload->>'shiftId' AS shift_id FROM events
      WHERE type='DevOpsShiftDispatched' AND payload->>'requestId'=$1 ORDER BY seq`,
    [id],
  );
const shiftEvents = async (shiftId: string) =>
  q<{ type: string; outcome: string | null }>(
    `SELECT type, payload->>'outcome' AS outcome FROM events WHERE payload->>'shiftId'=$1 ORDER BY seq`,
    [shiftId],
  );

/**
 * The workstation reports Codex as available (the mock runner has no Codex program): added to what the runner reported, so
 * the server hands the DevOps shift to the runner and the runner's own rule decides.
 */
async function codexAvailable(version = '0.163.0'): Promise<void> {
  await q(
    `UPDATE workstations
        SET runtimes = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(COALESCE(runtimes, '[]'::jsonb)) e
                         WHERE e->>'id' <> 'codex')
                    || $2::jsonb
      WHERE id=$1`,
    [
      workstationId,
      JSON.stringify([
        {
          id: 'codex',
          version,
          available: true,
          capabilities: ['shell', 'edit', 'web'],
          sandbox: 'enforced',
        },
      ]),
    ],
  );
}

async function askDevops(summary: string): Promise<string> {
  const res = await api.post('/api/devops/requests', { data: { workstationId, summary } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).request.id as string;
}

/** Waits until the request has left the queue; keeps Codex reported as available while it waits (the runner reports too). */
async function leftQueue(id: string, timeoutMs = 120_000): Promise<RequestRow> {
  return withWaitBudget(timeoutMs, async () => {
    const deadline = Date.now() + timeoutMs;
    let last = await requestById(id);
    while (Date.now() < deadline) {
      last = await requestById(id);
      if (last.status !== 'queued') return last;
      await codexAvailable();
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return last;
  });
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (
    await browser.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, WS, HOME);
  startRunner({}, HOME);
  const ws = await waitFor(
    'workstation paired and connected',
    async () =>
      (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        connected?: boolean;
      }>,
    (w) => w.length === 1 && w[0]!.connected === true,
    60_000,
  );
  workstationId = ws[0]!.id;
  // the runner's own runtimes report first, so the Codex entry added below is not replaced by it
  await waitFor(
    'the runner reported its runtimes',
    async () =>
      (
        await q<{ n: number }>(
          `SELECT jsonb_array_length(COALESCE(runtimes, '[]'::jsonb)) AS n FROM workstations WHERE id=$1`,
          [workstationId],
        )
      )[0]!.n,
    (n) => n > 0,
    60_000,
  );
  const devops = await waitFor(
    'the DevOps engineer hired at pairing',
    async () =>
      (
        (await (await api.get('/api/agents')).json()).agents as Array<{ id: string; isDevops: boolean }>
      ).filter((a) => a.isDevops),
    (list) => list.length === 1,
    30_000,
  );
  devopsId = devops[0]!.id;
  hired = (
    await q<{ runtime: string; model: string }>('SELECT runtime, model FROM agents WHERE id=$1', [devopsId])
  )[0]!;
});

test.afterAll(() => {
  killRunner('SIGTERM', HOME);
});

test('moving the DevOps engineer onto Codex succeeds on a proven version and is refused on any other', async () => {
  await codexAvailable('0.163.0');
  const ok = await api.patch(`/api/agents/${devopsId}`, { data: { runtime: 'codex', model: 'gpt-6-sol' } });
  expect(ok.status(), await ok.text()).toBeLessThan(300);
  await q('UPDATE agents SET runtime=$2, model=$3 WHERE id=$1', [devopsId, hired.runtime, hired.model]);

  for (const [reported, shown] of [
    ['0.170.0', 'Codex 0.170.0 is installed here'],
    ['unknown', 'the Codex version here is unknown'],
  ] as const) {
    await codexAvailable(reported);
    const moved = await api.patch(`/api/agents/${devopsId}`, {
      data: { runtime: 'codex', model: 'gpt-6-sol' },
    });
    const body = await moved.text();
    expect(moved.status(), body).toBe(400);
    const err = JSON.parse(body).error as { code: string; message: string };
    expect(err.code).toBe('runtime_not_for_role');
    expect(err.message).toContain(shown);
    expect(err.message).toContain(PROVEN);
    expect(err.message).toMatch(GUARANTEES);
    expect(err.message).not.toContain('use Claude Code, opencode or the Gemini CLI');
  }
  expect((await q('SELECT runtime, model FROM agents WHERE id=$1', [devopsId]))[0]).toEqual(hired);
});

test('a DevOps engineer already on Codex: its request is refused by the runner with the unknown-version reason; nothing runs', async () => {
  // an engineer put on Codex before the rule (the server no longer lets it move there): the runner's own rule refuses
  await codexAvailable();
  await q(`UPDATE agents SET runtime='codex', model='gpt-6-sol' WHERE id=$1`, [devopsId]);

  const id = await askDevops('Show the free disk space of this computer');
  const r = await leftQueue(id);
  // refused for the runtime: closed as failed, never re-queued, never asked for a yes
  expect(r.status, `request ${id.slice(0, 8)} after the runner answered`).toBe('failed');

  // exactly one shift was offered, and the runner rejected it before it started
  const shifts = await dispatchedShifts(id);
  expect(shifts).toHaveLength(1);
  const events = await shiftEvents(shifts[0]!.shift_id);
  expect(events.map((e) => e.type)).not.toContain('ShiftStarted');
  expect(events.find((e) => e.type === 'ShiftEnded')?.outcome).toBe('rejected');

  // the mock runner has no Codex program: the runner reads no version and says so, naming the proven ones
  const bodies = await threadBodies(r.thread_id);
  const refusal = bodies.find((b) => b.includes('Codex version here is unknown') && b.includes(PROVEN));
  expect(refusal, `thread of the request: ${JSON.stringify(bodies)}`).toBeTruthy();
  expect(refusal).toMatch(GUARANTEES);

  // nothing was held on the workstation for it (no local yes is asked for work the runtime refuses)
  expect(
    await q(`SELECT 1 FROM desk_items WHERE status='open' AND data->>'devopsRequestId'=$1`, [id]),
  ).toHaveLength(0);

  // the owner sees the reason on the request, on the Workstations page
  await page.goto(`/workstations?devopsRequest=${id}`);
  const row = page.locator(`#devops-request-${id}`);
  await expect(row).toBeVisible({ timeout: 15_000 });
  const thread = row.getByTestId('devops-thread');
  await expect(thread).toBeVisible();
  await expect(thread).toContainText('Codex version here is unknown');
  await page.screenshot({ path: test.info().outputPath('devops-codex-refused.png'), fullPage: true });
});

test('back on the runtime it was hired on, the same workstation dispatches DevOps again (the refusal is about Codex only)', async () => {
  // the mock workstation's own runtime (the one the engineer was hired on at pairing)
  await q('UPDATE agents SET runtime=$2, model=$3 WHERE id=$1', [devopsId, hired.runtime, hired.model]);
  const id = await askDevops('Show the uptime of this computer');
  const shifts = await waitFor(
    'the request dispatched',
    () => dispatchedShifts(id),
    (s) => s.length >= 1,
    120_000,
  );
  // the runner answers the shift: this spec never gives the local DevOps grant, so it waits for it (parked, back in the
  // queue), but it is not refused for its runtime
  await waitFor(
    'the runner answered the shift',
    () => shiftEvents(shifts[0]!.shift_id),
    (e) => e.some((x) => x.type === 'ShiftEnded' || x.type === 'ShiftStarted'),
    60_000,
  );
  const r = await requestById(id);
  expect(r.status, `request ${id.slice(0, 8)} on Claude Code`).not.toBe('failed');
  const bodies = await threadBodies(r.thread_id);
  expect(
    bodies.some((b) => b.includes(PROVEN)),
    JSON.stringify(bodies),
  ).toBe(false);
});
