import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, PORT, paths, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

// Tool manager, server and web side (trusted list, organization tool policy, Desk 'tool' items, Settings > Tools).
// A scripted computer speaks the real runner protocol over /api/runner/ws: it pairs with a code, says hello with or
// without the tool manager capability, raises `tool.request` and sends `tools.report`. The spec checks what the server
// stores and relays (policy with env.ensure, tool.install / tool.decline) and what the owner sees on the Desk and on
// Settings > Tools. The real installs on a clean machine are the runner's own and are covered by its unit tests.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'tooler@e2e.test', name: 'E2E Tooler', password: 'tooler-password-12345' };
const MEM = { email: runEmail('toolmem'), name: 'E2E ToolMember', password: 'toolmem-password-12345' };

type Frame = { type: string; id: string; [k: string]: unknown };

/** A computer that speaks the runner protocol from a script: frames in, frames out, nothing installed. */
class ScriptedComputer {
  frames: Frame[] = [];
  workstationId = '';
  private token = '';
  private ws: WebSocket | null = null;

  constructor(private readonly name: string) {}

  async pair(code: string): Promise<void> {
    const ctx = await request.newContext({ baseURL: BASE_URL });
    const res = await ctx.post('/api/runner/pair', {
      data: { code, name: this.name, platform: 'linux', hostname: 'tools-e2e', runnerVersion: '0.0.0' },
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = await res.json();
    this.workstationId = body.workstationId;
    this.token = body.runnerToken;
    await ctx.dispose();
  }

  async connect(opts: { capabilities: string[]; repos?: string[] }): Promise<Frame> {
    this.frames = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/api/runner/ws`, {
      headers: { Authorization: `Bearer ${this.token}` },
    } as unknown as string[]);
    this.ws = ws;
    ws.onmessage = (e) => {
      const f = JSON.parse(String(e.data)) as Frame;
      this.frames.push(f);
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
      hostname: 'tools-e2e',
      runtimes: [],
      repos: (opts.repos ?? []).map((remoteUrl, i) => ({
        remoteUrl,
        localPath: `/tmp/tools-e2e/repo-${i}`,
        headBranch: 'main',
      })),
      vaults: [],
      activeShifts: [],
      outboxPending: 0,
      capabilities: opts.capabilities,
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

  command(name: string, match: (p: Record<string, unknown>) => boolean = () => true): Promise<Frame> {
    return this.next(
      (f) => f.type === 'command' && f.command === name && match(f.payload as Record<string, unknown>),
    );
  }

  close(): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.onclose = () => resolve();
      ws.close();
    });
  }
}

let api: APIRequestContext;
let page: Page;
let shared: Browser;
let orgId: string;
let projectId: string;
const pc = new ScriptedComputer('Tools PC');

const deskTools = () =>
  q<{ id: string; status: string; subkind: string; title: string; data: Record<string, unknown> }>(
    `SELECT id, status, subkind, title, data FROM desk_items WHERE org_id=$1 AND kind='tool' ORDER BY created_at`,
    [orgId],
  );

const ensureIds = async (): Promise<string[]> =>
  (
    await q<{ rid: string }>(
      `SELECT payload->>'requestId' AS rid FROM runner_commands WHERE workstation_id=$1 AND type='env.ensure'`,
      [pc.workstationId],
    )
  ).map((r) => r.rid);

/**
 * The next `env.ensure` the server queues after `trigger` (a check, a Desk answer), as the computer receives it.
 * Commands the scripted computer never answered are handed out again on a reconnect: those are not it.
 */
async function nextEnsure(trigger: () => Promise<unknown>): Promise<Record<string, unknown>> {
  const before = new Set(await ensureIds());
  await trigger();
  const ids = await waitFor(
    'a new env.ensure',
    ensureIds,
    (all) => all.some((id) => !before.has(id)),
    20_000,
  );
  const fresh = ids.find((id) => !before.has(id));
  return (await pc.command('env.ensure', (p) => p.requestId === fresh)).payload as Record<string, unknown>;
}

const check = () =>
  nextEnsure(async () => {
    const r = await api.post(`/api/projects/${projectId}/environment/check`);
    expect(r.ok(), await r.text()).toBeTruthy();
  });

function toolRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: randomUUID(),
    projectId,
    orgId,
    toolId: 'node',
    label: 'Node.js 22',
    version: '22.23.5',
    sizeBytes: 31_000_000,
    onList: true,
    needsPasskey: false,
    why: 'the Next.js app can be built',
    ...over,
  };
}

async function openTools(): Promise<void> {
  await page.goto('/settings/tools');
  await expect(page.getByTestId('settings-tools')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tools', exact: true })).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  shared = browser;
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  orgId = (await (await api.get('/api/org')).json()).id;
  const proj = await api.post('/api/projects', { data: { key: 'TLS', name: 'Next shop' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
});

test.afterAll(async () => {
  await pc.close();
});

test('the tool policy defaults to the trusted list (Recommended) and Settings > Tools shows the empty state for a computer with nothing installed', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  await pc.pair(code);
  const welcome = await pc.connect({ capabilities: ['tool-manager:1'], repos: [paths.origin] });
  // a 2.0 server says it sends the policy with install requests
  expect(welcome.features as string[]).toContain('tool-policy:1');

  const overview = await (await api.get('/api/tools')).json();
  expect(overview).toMatchObject({ policy: 'trusted', canChange: true, waiting: [] });
  expect(overview.computers).toEqual([{ workstationId: pc.workstationId, name: 'Tools PC', tools: [] }]);

  // reached from Settings > More pages like the other Organization pages (owner and admin)
  await page.goto('/settings/more');
  await page.getByTestId('settings-link-tools').click();
  await expect(page).toHaveURL(/\/settings\/tools$/);
  await expect(page.getByTestId('settings-tools')).toBeVisible();
  await expect(
    page.getByText(
      'What is installed for your agents, and who may install more. You do not install anything yourself.',
    ),
  ).toBeVisible();
  const group = page.getByRole('radiogroup', { name: 'When an agent needs a tool' });
  await expect(group).toBeVisible();
  const trusted = group.getByRole('radio', {
    name: /Install from the trusted list, ask me for anything else/,
  });
  await expect(trusted).toBeChecked();
  await expect(group.getByText('Recommended')).toBeVisible();
  await expect(group.getByRole('radio', { name: /Always ask me/ })).not.toBeChecked();
  await expect(group.getByRole('radio', { name: /Never install/ })).not.toBeChecked();
  await expect(page.getByText('Installed on Tools PC')).toBeVisible();
  await expect(page.getByText('In the agents’ private space, not on your account')).toBeVisible();
  await expect(page.getByTestId('tools-empty')).toHaveText(
    'Nothing yet. Tools are installed when a project needs them, inside the agents’ private space.',
  );
});

test('env.ensure carries the organization policy to a runner with the tool manager; a changed policy travels with the next check', async () => {
  expect(await check()).toMatchObject({ projectId, toolPolicy: 'trusted', orgId });

  // the owner picks "Always ask me" (Strict-like); it is stored and shown again after a reload
  await openTools();
  // the radio follows the saved policy: it turns on once the server answered
  await page.getByRole('radio', { name: /Always ask me/ }).click();
  await expect(page.getByRole('radio', { name: /Always ask me/ })).toBeChecked();
  await expect
    .poll(
      async () =>
        (await q<{ policy: string }>('SELECT policy FROM org_tool_policy WHERE org_id=$1', [orgId]))[0]
          ?.policy,
    )
    .toBe('ask');
  await page.reload();
  await expect(page.getByRole('radio', { name: /Always ask me/ })).toBeChecked();

  expect(await check()).toMatchObject({ toolPolicy: 'ask', orgId });

  // 'never' over the API too
  const never = await api.put('/api/tools/policy', { data: { policy: 'never' } });
  expect(never.ok(), await never.text()).toBeTruthy();
  expect((await never.json()).policy).toBe('never');
  expect(await check()).toMatchObject({ toolPolicy: 'never' });

  // an unknown policy is refused and nothing changes
  const bad = await api.put('/api/tools/policy', { data: { policy: 'always' } });
  expect(bad.status()).toBe(400);
  expect((await (await api.get('/api/tools')).json()).policy).toBe('never');

  // back to the default for the rest of the spec
  const back = await api.put('/api/tools/policy', { data: { policy: 'trusted' } });
  expect(back.ok()).toBeTruthy();
});

test('a runner without the tool manager (an older runner) gets env.ensure without a policy: today’s behaviour', async () => {
  await pc.close();
  await pc.connect({ capabilities: [], repos: [paths.origin] });
  const old = await check();
  expect(old).toMatchObject({ projectId });
  expect(old).not.toHaveProperty('toolPolicy');
  expect(old).not.toHaveProperty('orgId');
  await pc.close();
  await pc.connect({ capabilities: ['tool-manager:1'], repos: [paths.origin] });
});

let nodeItem: string;
let nodeRequest: string;

test('a tool request becomes one Desk item of kind tool (a repeat adds nothing) and Settings > Tools shows it waiting', async () => {
  const req = toolRequest();
  nodeRequest = req.requestId as string;
  const msgId = pc.send('tool.request', req);
  await pc.next((f) => f.type === 'ack' && f.ackOf === msgId);
  // the runner raises it again (a retry, a second shift): still one item
  const again = pc.send('tool.request', { ...req, requestId: randomUUID() });
  await pc.next((f) => f.type === 'ack' && f.ackOf === again);
  const items = await deskTools();
  expect(items).toHaveLength(1);
  const first = items[0];
  if (!first) throw new Error('no tool item');
  nodeItem = first.id;
  expect(first).toMatchObject({
    status: 'open',
    subkind: 'on_list',
    title: 'Install Node.js 22 on Tools PC',
    data: expect.objectContaining({
      toolId: 'node',
      toolVersion: '22.23.5',
      onList: true,
      needsPasskey: false,
      workstationId: pc.workstationId,
      requestId: nodeRequest,
    }),
  });
  // the server keeps no URL, path or checksum of the tool
  expect(JSON.stringify(first.data)).not.toMatch(/https?:|sha256|\/tmp\//);

  await openTools();
  const waiting = page.getByTestId('tools-waiting');
  await expect(waiting).toBeVisible();
  await expect(waiting).toContainText('Install Node.js 22 on Tools PC');
  await expect(waiting).toContainText('Waiting for you');
  await expect(page.getByTestId('tools-empty')).toHaveCount(0);
});

test('Decide on a waiting tool opens that Desk item', async () => {
  await openTools();
  await page.getByTestId('tools-waiting').getByRole('link', { name: 'Decide' }).click();
  await expect(page).toHaveURL(/\/desk/);
  await expect(page.getByTestId(`desk-item-${nodeItem}`)).toBeVisible();
});

test('the Desk shows the tool item (on the list: recommendation, Routine) and Approve relays tool.install for that request', async () => {
  pc.frames = [];
  await page.goto(`/desk#desk-item-${nodeItem}`);
  const item = page.getByTestId(`desk-item-${nodeItem}`);
  await expect(item).toBeVisible();
  await expect(item).toContainText('Install Node.js 22 on Tools PC');
  await expect(item).toContainText('From the trusted list');
  const tool = item.getByTestId('desk-tool');
  await expect(tool).toBeVisible();
  // what the item shows comes from the Desk API's data (onList, needsPasskey)
  await expect(tool.getByTestId('desk-tool-recommendation')).toContainText('Ada recommends: approve');
  await expect(tool.getByTestId('desk-tool-level')).toContainText('Routine');
  // the project's environment is checked again so the work goes on with the tool in place
  const ensure = await nextEnsure(() => tool.getByRole('button', { name: 'Approve' }).click());
  expect(ensure).toMatchObject({ projectId, toolPolicy: 'trusted' });
  const install = await pc.command('tool.install');
  expect(install.payload).toEqual({ requestId: nodeRequest });
  await expect.poll(async () => (await deskTools()).find((i) => i.id === nodeItem)?.status).not.toBe('open');
});

test('a tool that is not on the trusted list asks, and Not now relays tool.decline (nothing is installed)', async () => {
  pc.frames = [];
  const req = toolRequest({
    toolId: 'pnpm',
    label: 'pnpm 10',
    version: '10.12.1',
    onList: false,
    sizeBytes: 9_000_000,
  });
  const msgId = pc.send('tool.request', req);
  await pc.next((f) => f.type === 'ack' && f.ackOf === msgId);
  const item = (await deskTools()).find((i) => i.data.toolId === 'pnpm');
  expect(item).toMatchObject({ status: 'open', subkind: 'off_list' });
  await page.goto(`/desk#desk-item-${item?.id}`);
  const card = page.getByTestId(`desk-item-${item?.id}`);
  await expect(card).toContainText('Not on the trusted list');
  await expect(card.getByTestId('desk-tool-recommendation')).toHaveCount(0);
  await card.getByRole('button', { name: 'Not now' }).click();
  const decline = await pc.command('tool.decline');
  expect(decline.payload).toEqual({ requestId: req.requestId });
  expect(pc.frames.some((f) => f.type === 'command' && f.command === 'tool.install')).toBe(false);
});

test('a request that needs the passkey cannot be approved from the web (button off, API 409); Not now still works', async () => {
  pc.frames = [];
  const req = toolRequest({ toolId: 'go', label: 'Go 1.25', version: '1.25.5', needsPasskey: true });
  const msgId = pc.send('tool.request', req);
  await pc.next((f) => f.type === 'ack' && f.ackOf === msgId);
  const item = (await deskTools()).find((i) => i.data.toolId === 'go');
  expect(item?.status).toBe('open');
  await page.goto(`/desk#desk-item-${item?.id}`);
  const card = page.getByTestId(`desk-item-${item?.id}`);
  await expect(card.getByTestId('desk-tool-level')).toContainText('Needs your passkey');
  await expect(card.getByRole('button', { name: 'Approve' })).toBeDisabled();
  // the Desk API carries the tool facts the item needs, never the request id or any download detail
  const list = (await (await api.get('/api/desk')).json()) as {
    items: { id: string; data?: Record<string, unknown> }[];
  };
  const dto = list.items.find((i) => i.id === item?.id);
  expect(dto?.data).toMatchObject({
    toolId: 'go',
    toolLabel: 'Go 1.25',
    toolVersion: '1.25.5',
    onList: true,
    needsPasskey: true,
  });
  for (const k of ['requestId', 'url', 'sha256', 'path']) expect(dto?.data).not.toHaveProperty(k);
  const res = await api.post(`/api/desk/${item?.id}/resolve`, { data: { resolution: 'approved' } });
  expect(res.status(), await res.text()).toBe(409);
  expect((await res.json()).code ?? (await res.text())).toMatch(/needs_passkey/);
  expect((await deskTools()).find((i) => i.id === item?.id)?.status).toBe('open');
  await page.waitForTimeout(500);
  expect(pc.frames.some((f) => f.type === 'command' && f.command === 'tool.install')).toBe(false);
  await card.getByRole('button', { name: 'Not now' }).click();
  await pc.command('tool.decline', (p) => p.requestId === req.requestId);
});

test('tools.report: Settings > Tools lists each tool with version and project, the installing state and the failed states with the spec words', async () => {
  const other = randomUUID(); // a project of another organization on a shared computer: never named
  const toolsCount = async () =>
    (
      await q<{ n: number }>('SELECT count(*)::int AS n FROM workstation_tools WHERE workstation_id=$1', [
        pc.workstationId,
      ])
    )[0]?.n ?? 0;
  // a report that carries a download URL is refused as a whole: the server never stores one
  pc.send('tools.report', {
    tools: [
      {
        toolId: 'evil',
        label: 'Evil',
        version: '1',
        source: 'trusted',
        projectIds: [],
        state: 'installed',
        url: 'https://x',
      },
    ],
  });
  // the next frame is handled after it (in order): once the request below is acked, the report was handled
  // (a request naming a project of no organization of this computer: acked, nothing raised)
  const marker = pc.send('tool.request', toolRequest({ projectId: randomUUID() }));
  await pc.next((f) => f.type === 'ack' && f.ackOf === marker);
  expect(await toolsCount()).toBe(0);

  pc.send('tools.report', {
    tools: [
      {
        toolId: 'node',
        label: 'Node.js',
        version: '22.23.5',
        source: 'trusted',
        projectIds: [projectId, other],
        state: 'installed',
      },
      {
        toolId: 'python',
        label: 'Python',
        version: '3.13.9',
        source: 'trusted',
        projectIds: [],
        state: 'installing',
      },
      {
        toolId: 'go',
        label: 'Go',
        version: '1.25.5',
        source: 'trusted',
        projectIds: [projectId],
        state: 'failed',
        failure: { code: 'checksum_failed' },
      },
      {
        toolId: 'playwright-chromium',
        label: 'Playwright Chromium',
        version: '1.65.0',
        source: 'approved',
        projectIds: [projectId],
        state: 'failed',
        failure: { code: 'download_failed', percent: 42 },
      },
      {
        toolId: 'ruby',
        label: 'Ruby',
        version: '3.4.7',
        source: 'trusted',
        projectIds: [projectId],
        state: 'failed',
        failure: { code: 'unsupported' },
      },
    ],
  });
  await waitFor('the tools report', toolsCount, (n) => n === 5, 20_000);
  const cols = await q<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name='workstation_tools'`,
  );
  expect(cols.map((c) => c.column_name)).not.toEqual(expect.arrayContaining(['path']));

  await openTools();
  const node = page.getByTestId('tool-node');
  await expect(node).toHaveAttribute('data-state', 'installed');
  await expect(node).toContainText('Node.js');
  await expect(node).toContainText('22.23.5 · Next shop');
  await expect(node).toContainText('Up to date');
  await expect(page.getByTestId('tool-python')).toHaveAttribute('data-state', 'installing');
  await expect(page.getByTestId('tool-python')).toContainText('Installing');
  const go = page.getByTestId('tool-go');
  await expect(go).toHaveAttribute('data-state', 'failed');
  await expect(go).toContainText('The Go download did not match its checksum.');
  const agents = (await (await api.get('/api/agents')).json()).agents as {
    isDevops?: boolean;
    status?: string;
    workstationId?: string;
    name?: string;
  }[];
  const devops =
    agents
      .find((a) => a.isDevops && a.status === 'active' && a.workstationId === pc.workstationId)
      ?.name?.trim() || 'the DevOps engineer';
  await expect(go).toContainText(
    `Nothing was installed. Try again; if it happens again, ask ${devops} to look.`,
  );
  const browserRow = page.getByTestId('tool-playwright-chromium');
  await expect(browserRow).toContainText('The browser for tests did not download.');
  await expect(browserRow).toContainText(
    'The connection dropped at 42%. Nothing is broken; the other tools are installed.',
  );
  await expect(page.getByTestId('tool-ruby')).toContainText('The Ruby cannot be installed on this computer.');
  await expect(page.getByTestId('tool-evil')).toHaveCount(0);
  await expect(page.getByTestId('tools-empty')).toHaveCount(0);
});

test('a Member sees Settings > Tools but cannot change the policy (radios off, API 403)', async () => {
  await deleteMailFor(MEM.email);
  const inv = await api.post('/api/org/invitations', { data: { email: MEM.email, role: 'member' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(MEM.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  expect(token).toBeTruthy();
  const member = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await member.post(`/api/invitations/${token}/accept`, {
    data: { displayName: MEM.name, password: MEM.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  const seen = await (await member.get('/api/tools')).json();
  expect(seen).toMatchObject({ policy: 'trusted', canChange: false });
  const put = await member.put('/api/tools/policy', { data: { policy: 'never' } });
  expect(put.status()).toBe(403);
  expect((await (await api.get('/api/tools')).json()).policy).toBe('trusted');
  const mpage = await (await shared.newContext({ storageState: await member.storageState() })).newPage();
  await mpage.goto('/settings/tools');
  await expect(mpage.getByTestId('settings-tools')).toBeVisible();
  for (const r of await mpage.getByRole('radio').all()) await expect(r).toBeDisabled();
  await mpage.context().close();
});

test('the server never installs anything: no tool command is queued without an answer on the Desk', async () => {
  const cmds = await q<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM runner_commands WHERE workstation_id=$1 AND type LIKE 'tool.%' ORDER BY created_at, id`,
    [pc.workstationId],
  );
  // exactly the three answers given above: one install (approved), two declines
  expect(cmds.map((c) => c.type)).toEqual(['tool.install', 'tool.decline', 'tool.decline']);
});
