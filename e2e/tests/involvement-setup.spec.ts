import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, PORT, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { seedE2eAccounts } from '../support/seed.ts';
import { freshTotp } from '../support/totp.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

/**
 * "How involved do you want to be?" asked once per new organization (GW2-07 1.1): the setup hub step and its page
 * (/start/involvement, Check-ins preselected), the answer stored with the CEO policy and shown by Settings > Ada, "Not now"
 * keeping Check-ins, a level saved in Settings > Ada closing the question, and the answer relayed by a computer (the desktop
 * app or the terminal installer) applied once. The computer is scripted: it speaks the real runner protocol over
 * /api/runner/ws (a real runner refuses to write the answer from an agent session, so its file side is left to its unit
 * tests). Own platform administrator and three new organizations started from platform invitations.
 */
test.describe.configure({ mode: 'serial' });

const SA = {
  email: 'involvesetupsa@e2e.test',
  name: 'E2E InvolveSetup Platform',
  password: 'involvesetupsa-password-12345',
};
const owner = (tag: string, org: string) => ({
  email: runEmail(tag),
  name: `E2E ${org} Owner`,
  password: `${tag}-password-12345`,
  org,
});
const WEB = owner('invsetweb', 'Involve Setup Web');
const LATER = owner('invsetlater', 'Involve Setup Later');
const PCORG = owner('invsetpc', 'Involve Setup Computer');
const hdr = { Origin: BASE_URL };

const LEVEL_LINES = {
  hands_off:
    'Ada and the team decide everything except what only you can do. You get a daily report and can undo.',
  check_ins: 'Like hands-off, but Ada asks you first about the kinds of decision you pick.',
  hands_on: 'Guildwise asks you as it does today. Ada handles only what you have already let her handle.',
};

type Frame = { type: string; id: string; [k: string]: unknown };
type Offer = { orgId: string; orgName: string; involvement?: { level: string; ask: boolean } };

/** A computer that speaks the runner protocol from a script: frames in, frames out, nothing written. */
class ScriptedComputer {
  frames: Frame[] = [];
  workstationId = '';
  private token = '';
  private ws: WebSocket | null = null;

  constructor(private readonly name: string) {}

  async pair(code: string): Promise<void> {
    const ctx = await request.newContext({ baseURL: BASE_URL });
    const res = await ctx.post('/api/runner/pair', {
      data: { code, name: this.name, platform: 'linux', hostname: 'involve-e2e', runnerVersion: '0.0.0' },
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = await res.json();
    this.workstationId = body.workstationId;
    this.token = body.runnerToken;
    await ctx.dispose();
  }

  async connect(): Promise<Frame> {
    await this.close();
    this.frames = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/api/runner/ws`, {
      headers: { Authorization: `Bearer ${this.token}` },
    } as unknown as string[]);
    this.ws = ws;
    ws.onmessage = (e) => {
      this.frames.push(JSON.parse(String(e.data)) as Frame);
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('runner socket did not open'));
    });
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const der = publicKey.export({ type: 'spki', format: 'der' });
    this.send('hello', {
      runnerVersion: '0.0.0',
      protocol: 1,
      platform: 'linux',
      hostname: 'involve-e2e',
      runtimes: [],
      repos: [],
      vaults: [],
      activeShifts: [],
      outboxPending: 0,
      capabilities: [],
      sudoKey: {
        keyId: createHash('sha256').update(der).digest('hex').slice(0, 16),
        publicKey: der.toString('base64'),
      },
    });
    return this.next((f) => f.type === 'welcome');
  }

  send(type: string, body: Record<string, unknown>): string {
    const id = randomUUID();
    this.ws?.send(JSON.stringify({ v: 1, id, type, ts: new Date().toISOString(), ...body }));
    return id;
  }

  async next(match: (f: Frame) => boolean, timeoutMs = 20_000): Promise<Frame> {
    return withWaitBudget(timeoutMs, async () => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const f = this.frames.find(match);
        if (f) return f;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`no matching frame; got ${this.frames.map((f) => f.type).join(', ')}`);
    });
  }

  /** Sends the first answer as the runner relays it and returns the server's result. */
  async choose(orgId: string, level: string): Promise<{ applied: boolean; level: string }> {
    const choiceId = randomUUID();
    this.send('involvement.choice', { choiceId, orgId, level });
    const r = await this.next((f) => f.type === 'involvement.choice.result' && f.choiceId === choiceId);
    return { applied: r.applied as boolean, level: r.level as string };
  }

  close(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.onclose = () => resolve();
      ws.close();
    });
  }
}

const offerOf = (welcome: Frame, orgId: string): Offer | undefined =>
  ((welcome.setupOffers as { orgs?: Offer[] } | undefined)?.orgs ?? []).find((o) => o.orgId === orgId);

let browserRef: Browser;
let saPage: Page;
const opened: { api: APIRequestContext; page: Page }[] = [];
const computers: ScriptedComputer[] = [];

/** A new organization started from a platform invitation (the path that asks the question), signed in. */
async function newOrganization(
  o: typeof WEB,
): Promise<{ api: APIRequestContext; page: Page; orgId: string }> {
  await deleteMailFor(o.email);
  const inv = await saPage.request.post('/api/platform/invitations', {
    data: { email: o.email, proposedOrgName: o.org },
    headers: hdr,
  });
  expect(inv.status(), await inv.text()).toBe(201);
  const mail = await waitForMail(o.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
  expect(token, mail.text).toBeTruthy();
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: hdr });
  const acc = await anon.post(`/api/invitations/${token}/accept`, {
    data: { displayName: o.name, password: o.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  await anon.dispose();
  const api = await apiAs(o.email, o.password);
  const orgId = (await (await api.get('/api/org')).json()).id as string;
  const page = await (
    await browserRef.newContext({
      storageState: await api.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
  opened.push({ api, page });
  return { api, page, orgId };
}

const policyOf = async (api: APIRequestContext) => {
  const res = await api.get('/api/ceo/policy');
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as {
    policy: { involvement?: { level: string; chosen?: boolean } };
    involvement: { level: string; kinds: Record<string, string> };
  };
};
const hubOf = async (api: APIRequestContext) => {
  const res = await api.get('/api/setup-checklist');
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).hub as {
    steps: { id: string; state: string; values: { involvementLevel?: string } }[];
  } | null;
};
const hubStep = async (api: APIRequestContext) =>
  (await hubOf(api))?.steps.find((s) => s.id === 'involvement');
const firstAnswer = (api: APIRequestContext, data: Record<string, unknown>) =>
  api.post('/api/ceo/involvement/first', { data, headers: hdr });
const policyEvents = (orgId: string) =>
  q<{ payload: { note?: string; policy: { involvement?: { level: string; chosen?: boolean } } } }>(
    `SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1 ORDER BY seq`,
    [orgId],
  );
const hubRow = (page: Page) => page.getByTestId('hub-step-involvement');

async function pairComputer(api: APIRequestContext, name: string): Promise<ScriptedComputer> {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  const pc = new ScriptedComputer(name);
  computers.push(pc);
  await pc.pair(code);
  return pc;
}

test.beforeAll(async ({ browser }) => {
  browserRef = browser;
  // a platform administrator of this spec (two-factor set up here), so the spec depends on no other spec's state
  await seedE2eAccounts([{ ...SA, role: 'platform' }], { appDir: join(ROOT, 'apps') });
  saPage = await (await browser.newContext()).newPage();
  await saPage.goto('/login');
  await saPage.getByLabel('Email').fill(SA.email);
  await saPage.getByLabel('Password').fill(SA.password);
  await saPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  await saPage.getByLabel('Your password').fill(SA.password);
  await saPage.getByRole('button', { name: 'Continue' }).click();
  const secret = (await saPage.locator('code').first().innerText()).trim();
  await saPage.getByTestId('totp-code').fill(await freshTotp(secret));
  await saPage.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await saPage.getByLabel('I saved my recovery codes somewhere safe').check();
  await saPage.getByRole('button', { name: 'Done' }).click();
  await expect(saPage).toHaveURL(/\/platform/);
});

test.afterAll(async () => {
  for (const pc of computers) await pc.close();
  for (const o of opened) await o.api.dispose();
  await pool.end();
});

test('a fresh organization is asked in setup, Check-ins preselected; it picks Hands-off and Settings > Ada shows Hands-off', async () => {
  const { api, page, orgId } = await newOrganization(WEB);
  // stored at Check-ins, not yet chosen
  const before = await policyOf(api);
  expect(before.involvement.level).toBe('check_ins');
  expect(before.policy.involvement?.chosen).toBe(false);

  // the hub: an unnumbered step after the four, open
  await page.goto('/start');
  await expect(hubRow(page)).toBeVisible();
  await expect(hubRow(page)).toHaveAttribute('data-state', 'todo');
  await expect(hubRow(page)).toContainText('How involved do you want to be?');
  await expect(hubRow(page)).toHaveAttribute('href', '/start/involvement');
  const ids = await page
    .locator('[data-testid^="hub-step-"]')
    .evaluateAll((els) => els.map((e) => (e.getAttribute('data-testid') ?? '').replace('hub-step-', '')));
  expect(ids.indexOf('involvement')).toBeGreaterThan(ids.indexOf('project'));
  await hubRow(page).click();
  await expect(page).toHaveURL(/\/start\/involvement$/);

  // the question in the GW2-07 words, the three levels, Check-ins preselected
  const q1 = page.getByTestId('setup-involvement');
  await expect(q1.getByRole('heading', { level: 1, name: 'How involved do you want to be?' })).toBeVisible();
  await expect(q1).toContainText('You can change this at any time in Settings > Ada.');
  const radios = q1.getByRole('radio');
  await expect(radios).toHaveCount(3);
  await expect(q1.getByRole('radio', { name: /Hands-off/ })).not.toBeChecked();
  await expect(q1.getByRole('radio', { name: /Check-ins/ })).toBeChecked();
  await expect(q1.getByRole('radio', { name: /Hands-on/ })).not.toBeChecked();
  for (const line of Object.values(LEVEL_LINES)) await expect(q1).toContainText(line);
  await expect(q1).toContainText('Most people start here');
  await expect(q1).toContainText('Always yours');
  await expect(q1).toContainText('Releases to your live site, unless you hand them to Ada');

  // the kinds sheet lists the eleven kinds; release to production cannot be handed to Ada here
  await q1.getByRole('button', { name: 'Change what comes to you' }).click();
  const sheet = page.getByRole('dialog', { name: 'Change what comes to you' });
  await expect(sheet.getByRole('listitem')).toHaveCount(11);
  await expect(sheet.getByRole('button', { name: /^Release to production:/ })).toBeDisabled();
  await sheet.getByRole('button', { name: 'Done' }).click();

  // pick Hands-off and continue: back to the hub, the step done with Hands-off
  await q1.getByRole('radio', { name: /Hands-off/ }).check();
  await expect(q1.getByTestId('involvement-asked')).toHaveCount(0);
  await q1.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/start$/);
  await expect(hubRow(page)).toHaveAttribute('data-state', 'done');
  await expect(hubRow(page)).toContainText('Hands-off');

  // stored for the organization, once, by the setup answer
  const after = await policyOf(api);
  expect(after.involvement.level).toBe('hands_off');
  expect(after.policy.involvement?.chosen).toBe(true);
  const evs = await policyEvents(orgId);
  expect(evs.at(-1)?.payload.note).toBe('chosen during setup');
  expect(evs.at(-1)?.payload.policy.involvement?.level).toBe('hands_off');

  // Settings > Ada shows Hands-off
  await page.goto('/settings/ada');
  await expect(page.getByRole('radio', { name: /Hands-off/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /Check-ins/ })).not.toBeChecked();
});

test('an organization that has chosen is not asked again: the page shows the level, a second answer changes nothing', async () => {
  const o = opened[0];
  if (!o) throw new Error('the first test made no organization');
  const { api, page } = o;
  const orgId = (await (await api.get('/api/org')).json()).id as string;
  const events0 = (await policyEvents(orgId)).length;

  await page.goto('/start/involvement');
  await expect(page.getByTestId('involvement-set')).toContainText('Involvement: Hands-off');
  await expect(page.getByTestId('involvement-set')).toContainText('Change in Settings > Ada.');
  await expect(page.getByRole('radio')).toHaveCount(0);

  const again = await firstAnswer(api, { level: 'check_ins' });
  expect(again.status(), await again.text()).toBe(200);
  expect(await again.json()).toEqual({ applied: false, level: 'hands_off' });
  expect((await policyOf(api)).involvement.level).toBe('hands_off');
  expect(await policyEvents(orgId)).toHaveLength(events0);

  // a client that sends the block back marked unanswered cannot reopen the question
  const cur = await policyOf(api);
  const put = await api.put('/api/ceo/policy', {
    data: { policy: { ...cur.policy, involvement: { ...cur.policy.involvement, chosen: false } } },
    headers: hdr,
  });
  expect(put.status(), await put.text()).toBe(200);
  expect((await policyOf(api)).policy.involvement?.chosen).toBe(true);
  expect((await hubStep(api))?.state).toBe('done');
  expect(await (await firstAnswer(api, { level: 'hands_on' })).json()).toEqual({
    applied: false,
    level: 'hands_off',
  });
});

test('Not now saves nothing and keeps Check-ins; a level picked in Settings > Ada then closes the question for the web and for a computer', async () => {
  const { api, page, orgId } = await newOrganization(LATER);
  const events0 = (await policyEvents(orgId)).length;

  await page.goto('/start/involvement');
  await expect(page.getByRole('radio', { name: /Check-ins/ })).toBeChecked();
  // a click on another level that is not confirmed is not an answer
  await page.getByRole('radio', { name: /Hands-on/ }).check();
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(page).toHaveURL(/\/start$/);
  await expect(hubRow(page)).toHaveAttribute('data-state', 'todo');
  const p1 = await policyOf(api);
  expect(p1.involvement.level).toBe('check_ins');
  expect(p1.policy.involvement?.chosen).toBe(false);
  expect(await policyEvents(orgId)).toHaveLength(events0);

  // a computer of this Owner is still asked (Check-ins offered)
  const pc = await pairComputer(api, 'Later PC');
  const w1 = await pc.connect();
  expect(w1.features as string[]).toContain('involvement-choice:1');
  expect(offerOf(w1, orgId)?.involvement).toEqual({ level: 'check_ins', ask: true, devopsOutside: 'ada' });

  // the owner picks Hands-on in Settings > Ada instead
  await page.goto('/settings/ada');
  await expect(page.getByRole('radio', { name: /Check-ins/ })).toBeChecked();
  await page.getByRole('radio', { name: /Hands-on/ }).click();
  const confirm = page.getByRole('button', { name: 'Change to Hands-on' });
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  await expect.poll(async () => (await policyOf(api)).involvement.level).toBe('hands_on');
  expect((await policyOf(api)).policy.involvement?.chosen).toBe(true);

  // the hub shows the step done with Hands-on; the page shows the level, not the question
  await page.goto('/start');
  await expect(hubRow(page)).toHaveAttribute('data-state', 'done');
  await expect(hubRow(page)).toContainText('Hands-on');
  expect((await hubStep(api))?.values.involvementLevel).toBe('hands_on');
  await page.goto('/start/involvement');
  await expect(page.getByTestId('involvement-set')).toContainText('Involvement: Hands-on');

  // a later setup answer, from the web or relayed by a computer (desktop app, Enter in the terminal), changes nothing
  const events1 = (await policyEvents(orgId)).length;
  const web = await firstAnswer(api, { level: 'check_ins' });
  expect(await web.json()).toEqual({ applied: false, level: 'hands_on' });
  const w2 = await pc.connect();
  expect(offerOf(w2, orgId)?.involvement).toEqual({ level: 'hands_on', ask: false, devopsOutside: 'owner' });
  expect(await pc.choose(orgId, 'check_ins')).toEqual({ applied: false, level: 'hands_on' });
  expect((await policyOf(api)).involvement.level).toBe('hands_on');
  expect(await policyEvents(orgId)).toHaveLength(events1);
});

test("the answer given at the Owner's computer is applied once: stored, the hub and Settings > Ada follow, a second answer changes nothing", async () => {
  const { api, page, orgId } = await newOrganization(PCORG);
  const pc = await pairComputer(api, 'Owner PC');
  const w1 = await pc.connect();
  expect(offerOf(w1, orgId)).toMatchObject({
    orgName: PCORG.org,
    involvement: { level: 'check_ins', ask: true },
  });

  // the installer's question answered with Hands-on and relayed by the runner
  expect(await pc.choose(orgId, 'hands_on')).toEqual({ applied: true, level: 'hands_on' });
  const p = await policyOf(api);
  expect(p.involvement.level).toBe('hands_on');
  expect(p.policy.involvement?.chosen).toBe(true);
  const evs = await policyEvents(orgId);
  expect(evs.at(-1)?.payload.note).toBe('chosen during setup on Owner PC');

  await page.goto('/start');
  await expect(hubRow(page)).toHaveAttribute('data-state', 'done');
  await expect(hubRow(page)).toContainText('Hands-on');
  await page.goto('/settings/ada');
  await expect(page.getByRole('radio', { name: /Hands-on/ })).toBeChecked();

  // asked once: the next connect offers no question, a second answer (another computer, the web) is not applied
  const w2 = await pc.connect();
  expect(offerOf(w2, orgId)?.involvement).toEqual({ level: 'hands_on', ask: false, devopsOutside: 'owner' });
  expect(await pc.choose(orgId, 'hands_off')).toEqual({ applied: false, level: 'hands_on' });
  expect(await (await firstAnswer(api, { level: 'hands_off' })).json()).toEqual({
    applied: false,
    level: 'hands_on',
  });
  expect(await policyEvents(orgId)).toHaveLength(evs.length);
  expect((await policyOf(api)).involvement.level).toBe('hands_on');
});

test('an organization that existed before involvement levels is never asked: its step reads done at Hands-on, an answer changes nothing', async () => {
  // the shared seeded owner's organization, given its built-in CEO the way existing organizations got it (no involvement block)
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  try {
    const orgId = (await (await admin.get('/api/org')).json()).id as string;
    const p = await policyOf(admin);
    expect(p.policy.involvement).toBeUndefined();
    expect(p.involvement.level).toBe('hands_on');
    // the design shows the row already done for these owners (never a question)
    const step = await hubStep(admin);
    expect(step?.state).toBe('done');
    expect(step?.values.involvementLevel).toBe('hands_on');
    const events0 = (await policyEvents(orgId)).length;
    const res = await firstAnswer(admin, { level: 'hands_off' });
    expect(res.status(), await res.text()).toBe(200);
    expect(await res.json()).toEqual({ applied: false, level: 'hands_on' });
    expect((await policyOf(admin)).policy.involvement).toBeUndefined();
    expect(await policyEvents(orgId)).toHaveLength(events0);
  } finally {
    await admin.dispose();
  }
});
