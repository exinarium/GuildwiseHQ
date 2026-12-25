import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { q, waitFor } from '../../support/db.ts';
import { E2E_DIR, paths, ROOT } from '../../support/env.ts';
import { makeRemote, type Remote } from '../fixtures/remotes.ts';
import { ApprovalsPage } from '../support/approvals-page.ts';
import {
  addRepo,
  createProject,
  deskItems,
  devopsAgentOf,
  devopsRequest,
  newOwner,
  person,
  progressOfRequest,
  sendDevopsRequest,
  waitRequest,
} from '../support/flow.ts';
import { type Host, setBoxState, startHost } from '../support/host.ts';

// Group D, the 1.10.1 patch (p3): CEO notices (card 3), the remembered yes across CEO rewording (card 4), DevOps writes
// outside the box (card 8) and Dismiss on a step waiting on this computer (card 11), on the combined build. The CEO's own
// turns are real Claude turns: what the CEO files or raises is written by `p3-patch-helper.ts` through the server's own
// functions, and what the CEO would see is read the same way.
test.describe.configure({ mode: 'serial' });

const OWNER = person('p3owner');
let api: APIRequestContext;
let host: Host;
let remote: Remote;
let page: ApprovalsPage;
let orgId: string;
const TERMINAL = (s?: string) => s === 'done' || s === 'failed' || s === 'cancelled';
const writeRoot = join(E2E_DIR, 'combined', 'p3-write-root');

test.afterAll(async () => {
  await host?.stop();
});

const waiting = async () => (await page.state()).waiting;
const hostLog = () =>
  readFileSync(host.logFile, 'utf8') + readFileSync(join(host.home, 'logs', 'runner.log'), 'utf8');

/** The running server's environment (its database, keys and settings), read back as server-control.ts does. */
function serverEnv(): NodeJS.ProcessEnv {
  const pid = (JSON.parse(readFileSync(paths.pids, 'utf8')) as { server: number }).server;
  const env: NodeJS.ProcessEnv = {};
  for (const kv of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
    const i = kv.indexOf('=');
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return { ...env, PATH: process.env.PATH, pnpm_config_verify_deps_before_run: 'false' };
}

const tsx = (file: string, args: string[]): string =>
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', file, ...args], {
    cwd: ROOT,
    env: serverEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });

/** One call of the helper: its JSON answer. */
function helper<T = Record<string, unknown>>(...args: string[]): T {
  const out = tsx(join(ROOT, 'e2e', 'combined', 'support', 'p3-patch-helper.ts'), args);
  const line = out.split('\n').find((l) => l.startsWith('P3HELPER '));
  if (!line) throw new Error(`the helper printed no answer: ${out.slice(-2000)}`);
  return JSON.parse(line.slice('P3HELPER '.length)) as T;
}

test('[D9] [D10] [D11] [D12] setup: an owner with a CEO, a runner whose box can start, "Ask me first", a write limit with one folder', async () => {
  mkdirSync(writeRoot, { recursive: true });
  api = await newOwner(OWNER);
  remote = makeRemote('p3-patch', { 'README.md': '# toy\n' });
  host = await startHost(api, {
    password: OWNER.password,
    name: 'p3-box',
    repoRoot: remote.repoRoot,
    policy: {
      devopsRequests: 'ask',
      extra: { ceiling: { docker: false, mountRoots: [writeRoot], containerEgress: false } },
    },
  });
  page = new ApprovalsPage(host.approvalsPort, host.policyDir);
  const projectId = await createProject(api, 'PPA', 'Patch approvals project');
  await addRepo(api, projectId, remote.origin, 'p3-patch');
  orgId = (await devopsAgentOf(host.workstationId)).orgId;
  // the built-in CEO of this organization (the run's server registered the role catalogue after the data migration)
  tsx(join(ROOT, 'e2e', 'support', 'provision-ceo.ts'), []);
  const ceo = await q(`SELECT id FROM agents WHERE org_id=$1 AND role_key='ceo' AND status <> 'retired'`, [
    orgId,
  ]);
  expect(ceo.length, 'the organization has its CEO').toBe(1);
  expect((await page.state()).allows.ceiling.mountRoots).toEqual([writeRoot]);
});

test('[D9] a write outside the box is ONE local question with the folder first; a never-grantable folder asks nobody; one above the limit raises the Desk step', async () => {
  setBoxState(host, 'ok');
  const folder = join(writeRoot, 'reports');
  // 1. one question: the local yes on the hold, nothing on the Desk
  const req = await sendDevopsRequest(
    api,
    host.workstationId,
    `write the report outside [scn:outwrite=${folder}]`,
  );
  const held = await waitFor('one hold', waiting, (w) => w.length === 1, 120_000);
  expect(held[0]?.summary).toMatch(/\+ writes 1 folder$/);
  expect(
    held[0]?.detail.startsWith(`Approving also opens for writing, for this request only:\n  ${folder}\n`),
  ).toBe(true);
  expect((await page.approve(held[0]?.id as string)).status).toBe(200);
  expect((await waitRequest(req, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  expect(await progressOfRequest(req)).toContain('scn: running outside the box');
  const deskForReq = (
    await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM desk_items WHERE kind='approval' AND (data->>'devopsRequestId'=$1::text OR
         id::text = (SELECT approval->>'deskItemId' FROM devops_requests WHERE id::text=$1::text))`,
      [req],
    )
  )[0]?.n;
  expect(deskForReq, 'no second question on the Desk').toBe(0);

  // 2. a folder no yes can open (.ssh of the runner's home): no hold, the session goes on and reports
  const ssh = join(E2E_DIR, 'home-p3-box', '.ssh');
  const never = await sendDevopsRequest(api, host.workstationId, `write my key [scn:outwrite=${ssh}]`);
  const r2 = await waitRequest(never, 'done', (r) => TERMINAL(r?.status), 120_000);
  expect(r2?.status).toBe('done');
  const said = await progressOfRequest(never);
  expect(said).toMatch(/scn: outside write ask -> 1 .*never opened for writing/);
  // the hint: what to do instead
  expect(said).toContain('ask again without `--write`');
  expect((await waiting()).length, 'nothing waits on this computer').toBe(0);

  // 3. a folder above the limit: refused at the ask, and the "needs a change on your computer" step is on the Desk
  const beyond = join(E2E_DIR, 'combined', 'p3-beyond-limit');
  mkdirSync(beyond, { recursive: true });
  const above = await sendDevopsRequest(api, host.workstationId, `write above [scn:outwrite=${beyond}]`);
  expect((await waitRequest(above, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  expect(await progressOfRequest(above)).toMatch(/above the limit set on this computer/);
  const step = await waitFor(
    'the ceiling step',
    () =>
      deskItems().then((d) =>
        d.filter(
          (x) =>
            x.status === 'open' &&
            /above the limit set on this computer/.test(`${x.title} ${x.body}`) &&
            `${x.title} ${x.body}`.includes(beyond),
        ),
      ),
    (r) => r.length >= 1,
    60_000,
  );
  expect(step.length).toBeGreaterThanOrEqual(1);
  expect((await waiting()).length).toBe(0);
});

test('[D10] deploy 6: an Urgent CEO notice about a Desk item closes once the owner resolved it; the CEO then sees no stale notice, and what closed', async () => {
  setBoxState(host, 'ok');
  const esc = helper<{ id: string }>('approval', orgId, 'D10 Bun install needs a decision').id;
  const n = helper<{ deskItemId?: string }>(
    'notice',
    orgId,
    'urgent',
    esc,
    'Urgent: pending on your Desk, the Bun install',
  );
  const notice = n.deskItemId as string;
  expect(
    (await q<{ status: string }>(`SELECT status FROM desk_items WHERE id=$1`, [notice]))[0]?.status,
  ).toBe('open');
  // the CEO's last turn saw everything up to here
  const since = (await q<{ t: Date }>(`SELECT max(created_at) AS t FROM events`))[0]?.t as Date;
  // the owner decides the item on the Desk
  const dis = await api.post(`/api/desk/${esc}/dismiss`, { data: {} });
  expect(dis.status(), await dis.text()).toBeLessThan(300);
  // the CEO files new work (the request it refused on deploy 6 until the stale notice was acknowledged)
  const fresh = helper<{ requestId: string }>(
    'ceo-devops',
    orgId,
    host.workstationId,
    'D10 set up the Bun toolchain for the project',
  ).requestId;
  expect((await waitRequest(fresh, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  // what the CEO sees now: no stale notice, the notices apart, the whole list, and what closed
  const view = helper<{ snapshot: string; owner: string }>('view', orgId, new Date(since).toISOString());
  expect(view.snapshot).not.toContain('Urgent: pending on your Desk, the Bun install');
  expect(view.snapshot).toContain('## Your open notices (information, never a blocker');
  expect(view.owner).not.toContain('Urgent: pending on your Desk, the Bun install');
  expect(view.owner).toContain('Closed since your last turn');
  expect(view.owner).toContain('D10 Bun install needs a decision - dismissed');
  // on the Desk the notice is closed, by itself, with the reason
  const row = (
    await q<{ status: string; answer: string | null }>(`SELECT status, answer FROM desk_items WHERE id=$1`, [
      notice,
    ])
  )[0];
  expect(row?.status).not.toBe('open');
  const desk = await (await api.get('/api/desk')).json();
  const open = ((desk.items ?? desk) as Array<{ id: string; status: string }>).filter((i) => i.id === notice);
  expect(open.every((i) => i.status !== 'open')).toBe(true);
});

test('[D11] the Desk item of a held request cannot be dismissed: the local hold keeps its state and version, and a local yes runs it', async () => {
  setBoxState(host, 'none');
  const req = await sendDevopsRequest(api, host.workstationId, 'inspect the patch folders and report');
  const held = await waitFor('one hold', waiting, (w) => w.length === 1, 120_000);
  const id = held[0]?.id as string;
  const version = held[0]?.version as string;
  // a held item is one workstation_hold Desk item for the owner (622c0ef4e), not a workstation_local_step notice
  const holdItems = () =>
    deskItems('workstation_hold').then((d) => d.filter((x) => x.status === 'open' && x.data.holdId === id));
  const notice = await waitFor('the Desk item of the held request', holdItems, (r) => r.length === 1, 90_000);
  expect(
    (await deskItems('workstation_local_step')).filter((x) =>
      String(x.data.key ?? '').endsWith(`held:${id}`),
    ),
    'no second Desk item of the old kind',
  ).toHaveLength(0);
  const dis = await api.post(`/api/desk/${notice[0]?.id}/dismiss`, { data: {} });
  expect(dis.status(), await dis.text()).toBe(409);
  expect(await dis.text()).toContain('decided_on_workstation');
  // the runner reports its held items again (every few seconds): the hold is exactly as it was, the item stays one and open
  await new Promise((r) => setTimeout(r, 10_000));
  const still = await waiting();
  expect(still.map((w) => [w.id, w.version])).toEqual([[id, version]]);
  const raw = JSON.parse(readFileSync(join(host.policyDir, 'held', `${id}.json`), 'utf8')) as Record<
    string,
    any
  >;
  expect((raw.record ?? raw.body ?? raw).state ?? 'held').toBe('held');
  expect((await devopsRequest(req))?.status).not.toBe('failed');
  expect((await holdItems()).length, 'the item stays one and open').toBe(1);
  expect((await page.approve(id)).status).toBe(200);
  expect((await waitRequest(req, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  await waitFor('the item closes by itself', holdItems, (r) => r.length === 0, 60_000);
});

const exactJob = () =>
  (hostLog().match(/runs outside the box: the exact job approved on this computer/g) ?? []).length;

test('[D12] a CEO repeat declared with --again runs the approved job with no new yes, however reworded; reworded without it is asked', async () => {
  setBoxState(host, 'none');
  // A: the CEO's request, held once, approved, done
  const a = helper<{ requestId: string }>(
    'ceo-devops',
    orgId,
    host.workstationId,
    'Inspect the toy tools on this computer and report',
  ).requestId;
  const held = await waitFor('A is held', waiting, (w) => w.length === 1, 120_000);
  expect((await page.approve(held[0]?.id as string)).status).toBe(200);
  expect((await waitRequest(a, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  const before = exactJob();
  // B: the same job reworded, declared a repeat of A: no hold, it runs as the approved job
  const b = helper<{ requestId: string }>(
    'ceo-devops',
    orgId,
    host.workstationId,
    'Please look over those toy tools again for the team',
    a,
  ).requestId;
  const seen = await waitFor(
    'B ran or was held',
    async () => ({ w: await waiting(), req: await devopsRequest(b) }),
    (r) => r.w.length > 0 || TERMINAL(r.req?.status),
    120_000,
  );
  if (seen.w.length > 0) await page.deny(seen.w[0]?.id as string);
  expect(seen.w.length, 'holds for the declared repeat').toBe(0);
  expect((await waitRequest(b, 'done', (r) => TERMINAL(r?.status), 120_000))?.status).toBe('done');
  expect(exactJob()).toBeGreaterThan(before);
  // the owner sees it on B's thread
  const sys = await q<{ body: string }>(
    `SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`,
    [b],
  );
  expect(sys.map((s) => s.body).join('\n')).toContain(`Declared a repeat of request ${a.slice(0, 8)}`);
  // C: the same reworded text WITHOUT --again is a new job: asked
  const c = helper<{ requestId: string }>(
    'ceo-devops',
    orgId,
    host.workstationId,
    'Please look over those toy tools again for the team',
  ).requestId;
  const asked = await waitFor('C is held', waiting, (w) => w.length === 1, 120_000);
  expect(asked.length).toBe(1);
  await page.deny(asked[0]?.id as string);
  await waitRequest(c, 'refused', (r) => TERMINAL(r?.status), 60_000);
});
