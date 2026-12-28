import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { type APIRequestContext, type Browser, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, PORT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

// One safety choice, web and server side: Settings > Computers shows the preset and the twelve settings each computer
// reports, and a change asked there is only relayed. A scripted computer speaks the real runner protocol over
// /api/runner/ws: it reports `safety.state`, receives `safety.request` and answers it the way the runner does after its
// approval passkey was touched (applied) or the item was denied on the computer (refused). The passkey gate itself, the
// policy files and the seal are the runner's and are covered by its unit tests and the combined approvals specs.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'safety@e2e.test', name: 'E2E Safety', password: 'safety-password-12345' };
const OTHER = {
  email: runEmail('safetyadmin'),
  name: 'E2E SafetyAdmin',
  password: 'safetyadm-password-12345',
};
const PC = 'Safety PC';
/** The end of the help line shown wherever a computer's runner command is not known. */
const UNKNOWN_COMMAND_HELP = 'Settings › Computers shows the exact command of each computer.';

type Frame = { type: string; id: string; [k: string]: unknown };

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
      data: { code, name: this.name, platform: 'linux', hostname: 'safety-e2e', runnerVersion: '0.0.0' },
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = await res.json();
    this.workstationId = body.workstationId;
    this.token = body.runnerToken;
    await ctx.dispose();
  }

  async connect(): Promise<Frame> {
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
      hostname: 'safety-e2e',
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

  /** The next `safety.request` command not seen before. */
  async safetyRequest(seen: Set<string>): Promise<{ commandId: string; payload: Record<string, unknown> }> {
    const f = await this.next(
      (x) => x.type === 'command' && x.command === 'safety.request' && !seen.has(x.commandId as string),
    );
    seen.add(f.commandId as string);
    return { commandId: f.commandId as string, payload: f.payload as Record<string, unknown> };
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

/** The twelve rows as the runner words them (setup/safety-rows.ts), for Balanced (today's Standard) or Strict. */
function state(preset: 'balanced' | 'strict', canChange: 'passkey' | 'terminal' = 'passkey') {
  const balanced = preset === 'balanced';
  const yn = (v: boolean) => (v ? 'Yes' : 'No');
  return {
    preset,
    choiceOpen: false,
    canChange,
    settings: [
      { id: 'profile', value: balanced ? 'Balanced' : 'Strict' },
      { id: 'helpers', value: 'No helper yet' },
      { id: 'devopsRequests', value: 'Ask me first' },
      { id: 'docker', value: 'Not set up' },
      { id: 'deploy', value: 'Ask me first' },
      { id: 'installScripts', value: 'No project yet' },
      { id: 'ytdlp', value: 'Set in the terminal' },
      { id: 'devopsInstall', value: yn(balanced) },
      { id: 'toolInstall', value: yn(balanced) },
      { id: 'hygiene', value: yn(balanced) },
      { id: 'ceiling', value: `Docker ${yn(false)}, internet ${yn(false)}` },
      { id: 'e2eBrowser', value: 'Set in the terminal' },
    ],
    switches: {
      devopsRequests: 'ask',
      deploy: 'ask',
      devopsInstall: balanced,
      toolInstall: balanced,
      hygiene: balanced ? 'run' : 'ask',
      ceilingDocker: false,
      containerEgress: false,
    },
  };
}

const TWELVE = [
  'How much DevOps may do without asking',
  'DevOps helpers that may work outside the safety box',
  'When the website asks a DevOps helper for something',
  'Docker, for apps your agents build and test',
  'Publishing your apps',
  'Install scripts that come with your code projects',
  'Video transcripts (yt-dlp)',
  'DevOps helpers may install the tools projects need',
  'DevOps may download the tools projects need (checksum-checked)',
  'Tidy the code folders every day',
  'The most DevOps may get from a click (Docker, internet for test containers)',
  'Browser for end-to-end tests',
];

let api: APIRequestContext;
let shared: Browser;
let page: Page;
const pc = new ScriptedComputer(PC);
const seen = new Set<string>();

const requests = () =>
  q<{ status: string; reason: string | null; change: Record<string, unknown> }>(
    `SELECT status, reason, change FROM workstation_safety_requests WHERE workstation_id=$1 ORDER BY created_at`,
    [pc.workstationId],
  );
const safetyCommands = async () =>
  (
    await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1 AND type='safety.request'`,
      [pc.workstationId],
    )
  )[0]?.n ?? 0;

// the owner's own computer is the workstation card (the same card as before the pages were merged); another member's
// computer keeps `computer-<id>` (see `ocard`)
const card = () => page.getByTestId(`workstation-${PC}`);
const presetRow = () => page.getByTestId(`safety-preset-${pc.workstationId}`);

async function openComputers(): Promise<void> {
  await page.goto('/settings/computers');
  await expect(card()).toBeVisible();
}

async function openSheet() {
  await card().getByRole('button', { name: 'Safety settings' }).click();
  const d = page.getByRole('dialog');
  await expect(d).toBeVisible();
  return d;
}

/** Sends the state and waits until the server stored it (a report is not acked). */
async function report(s: ReturnType<typeof state>): Promise<void> {
  pc.send('safety.state', s);
  await waitFor(
    'the server stored the safety state',
    async () =>
      (
        await q<{ p: string | null; c: string | null }>(
          `SELECT safety_state->>'preset' AS p, safety_state->>'canChange' AS c FROM workstations WHERE id=$1`,
          [pc.workstationId],
        )
      )[0],
    (r) => r?.p === s.preset && r?.c === s.canChange,
    20_000,
  );
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  shared = browser;
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test.afterAll(async () => {
  await pc.close();
});

test('before the computer reports, Settings > Computers shows "Careful by default" with the empty words and the sheet cannot open', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  await pc.pair(code);
  const welcome = await pc.connect();
  // a server that stores the safety settings says so; a runner sends them only then
  expect(welcome.features as string[]).toContain('safety-state:1');
  const empty = await (await api.get(`/api/workstations/${pc.workstationId}/safety`)).json();
  expect(empty).toMatchObject({ state: null, request: null });

  await openComputers();
  await expect(presetRow()).toContainText('Careful by default');
  await expect(presetRow()).toContainText(`No safety settings from ${PC} yet.`);
  await expect(card().getByRole('button', { name: 'Safety settings' })).toBeDisabled();
});

test('with the reported state: the preset row reads "Balanced · 12 settings"; the sheet shows the 12 settings, neither preset pressed, and closing it changes nothing', async () => {
  await report(state('balanced'));
  await openComputers();
  await expect(presetRow()).toContainText('Balanced · 12 settings');
  const d = await openSheet();
  const rows = d.getByTestId('safety-settings-table').getByRole('rowheader');
  await expect(rows).toHaveCount(12);
  await expect(rows).toHaveText(TWELVE);
  // no default by any path: both presets unpressed, the current one only labelled "Now", nothing to send yet
  const balanced = d.getByRole('button', { name: /^Balanced/ });
  const strict = d.getByRole('button', { name: /^Strict/ });
  await expect(balanced).toHaveAttribute('aria-pressed', 'false');
  await expect(strict).toHaveAttribute('aria-pressed', 'false');
  await expect(balanced).toContainText('Now');
  await expect(balanced).toContainText('Most people choose this');
  const ask = d.getByRole('button', { name: `Ask for the passkey on ${PC}` });
  await expect(ask).toBeDisabled();
  // Docker, yt-dlp and the test browser are set in the terminal only. This computer reported no runner command (its
  // hello has no `local`), so the rows show the placeholder and one help line says how to find it, never a bare
  // `guildwise-runner setup` that would not work on a dedicated runner user
  await expect(d.getByText('Change it in the terminal: <runner command> setup', { exact: true })).toHaveCount(
    3,
  );
  await expect(d.getByText('guildwise-runner setup')).toHaveCount(0);
  await expect(d.getByTestId('safety-readonly-help')).toContainText(UNKNOWN_COMMAND_HELP);
  // the keyboard does not pick one either: no preset has the focus when the sheet opens, so Enter cannot press one
  const focusedPreset = await page.evaluate(
    () => document.activeElement?.getAttribute('aria-pressed') ?? null,
  );
  expect(focusedPreset, 'a preset button has the focus when the sheet opens').toBeNull();
  await d.getByRole('button', { name: 'Close' }).first().click();
  await expect(d).toBeHidden();
  // a reload starts from what the computer reports, nothing remembered
  await page.reload();
  await expect(presetRow()).toContainText('Balanced · 12 settings');
  const again = await openSheet();
  await expect(again.getByRole('button', { name: /^Balanced/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(again.getByRole('button', { name: /^Strict/ })).toHaveAttribute('aria-pressed', 'false');
  await again.getByRole('button', { name: 'Close' }).first().click();
  expect(await requests()).toEqual([]);
  expect(await safetyCommands()).toBe(0);
});

test('asking for Strict is only relayed: the computer gets safety.request, the sheet waits for the passkey; denied on the computer shows "Nothing changed." and the preset stays Balanced', async () => {
  await openComputers();
  const d = await openSheet();
  await d.getByRole('button', { name: /^Strict/ }).click();
  await expect(d.getByRole('button', { name: /^Strict/ })).toHaveAttribute('aria-pressed', 'true');
  await d.getByRole('button', { name: `Ask for the passkey on ${PC}` }).click();
  await expect(d.getByTestId('safety-waiting')).toHaveText(`Waiting for your approval passkey on ${PC}.`);
  const cmd = await pc.safetyRequest(seen);
  // the server only proposes: the change and who asked, never a base (the runner stamps that itself)
  expect(cmd.payload.change).toEqual({ kind: 'preset', preset: 'strict' });
  expect(cmd.payload).not.toHaveProperty('base');
  // a second ask while one waits is refused
  const twice = await api.post(`/api/workstations/${pc.workstationId}/safety-requests`, {
    data: { kind: 'preset', preset: 'strict' },
  });
  expect(twice.status()).toBe(409);
  expect(await twice.text()).toContain(`${PC} is already waiting for its approval passkey.`);
  // the person said no on the computer (or the passkey was refused there): the runner refuses the held item
  pc.send('command.result', { commandId: cmd.commandId, ok: false, error: 'denied on the workstation' });
  await expect(d.getByTestId('safety-failed')).toContainText('Nothing changed.', { timeout: 15_000 });
  await expect(d.getByTestId('safety-waiting')).toHaveCount(0);
  expect((await requests()).map((r) => r.status)).toEqual(['refused']);
  await d.getByRole('button', { name: 'Close' }).first().click();
  await expect(presetRow()).toContainText('Balanced · 12 settings');
});

test('approved with the passkey on the computer: "Changed on Safety PC." and the row follows the new report (Strict · 12 settings)', async () => {
  await openComputers();
  const d = await openSheet();
  await d.getByRole('button', { name: /^Strict/ }).click();
  await d.getByRole('button', { name: `Ask for the passkey on ${PC}` }).click();
  await expect(d.getByTestId('safety-waiting')).toBeVisible();
  const cmd = await pc.safetyRequest(seen);
  expect(cmd.payload.change).toEqual({ kind: 'preset', preset: 'strict' });
  // the runner applied and sealed it, answers, and reports what it has now
  pc.send('command.result', { commandId: cmd.commandId, ok: true, result: { ok: true, state: 'applied' } });
  pc.send('safety.state', state('strict'));
  await expect(d.getByText(`Changed on ${PC}.`)).toBeVisible({ timeout: 15_000 });
  await d.getByRole('button', { name: 'Close' }).first().click();
  await page.reload();
  await expect(presetRow()).toContainText('Strict · 12 settings');
  expect((await requests()).map((r) => r.status)).toEqual(['refused', 'applied']);
});

test('one setting asked from the sheet is relayed as that setting only; a stale answer shows its reason and nothing changes', async () => {
  await openComputers();
  const d = await openSheet();
  await d.getByLabel('Publishing your apps').selectOption('off');
  await d.getByRole('button', { name: `Ask for the passkey on ${PC}` }).click();
  const cmd = await pc.safetyRequest(seen);
  expect(cmd.payload.change).toEqual({ kind: 'settings', set: { deploy: 'off' } });
  pc.send('command.result', {
    commandId: cmd.commandId,
    ok: true,
    result: {
      ok: false,
      state: 'stale',
      reason: 'The settings changed after this was asked. Nothing changed.',
    },
  });
  await expect(d.getByTestId('safety-failed')).toContainText(
    'The settings changed after this was asked. Nothing changed.',
    { timeout: 15_000 },
  );
  await d.getByRole('button', { name: 'Close' }).first().click();
  const all = await requests();
  expect(all.at(-1)).toMatchObject({ status: 'stale' });
});

test('a computer set up in the terminal without an approval passkey: the sheet says where to change it and offers no ask', async () => {
  await report(state('strict', 'terminal'));
  await openComputers();
  const d = await openSheet();
  // the computer reported no runner command: the placeholder and the help line, no bare `guildwise-runner setup`
  await expect(d.getByTestId('safety-terminal-only')).toHaveText(
    `Change it in the terminal on ${PC}: <runner command> setup`,
  );
  await expect(d.getByTestId('safety-terminal-help')).toContainText(UNKNOWN_COMMAND_HELP);
  await expect(d.getByRole('button', { name: `Ask for the passkey on ${PC}` })).toHaveCount(0);
  await expect(d.getByRole('button', { name: /^Balanced/ })).toBeDisabled();
  await d.getByRole('button', { name: 'Close' }).first().click();
  await report(state('strict'));
});

test('offline: a change cannot be asked (409, nothing queued)', async () => {
  await pc.close();
  await waitFor(
    'the computer is offline',
    async () =>
      (
        await q<{ connected: boolean }>(`SELECT connected FROM workstations WHERE id=$1`, [pc.workstationId])
      )[0]?.connected,
    (c) => c === false,
    20_000,
  );
  const before = await safetyCommands();
  const r = await api.post(`/api/workstations/${pc.workstationId}/safety-requests`, {
    data: { kind: 'preset', preset: 'balanced' },
  });
  expect(r.status()).toBe(409);
  expect(await r.text()).toContain(`${PC} is offline. Nothing changed.`);
  expect(await safetyCommands()).toBe(before);
  await pc.connect();
});

test('another person of the organization (an admin) can neither read nor ask for the safety settings of this computer', async () => {
  await deleteMailFor(OTHER.email);
  const inv = await api.post('/api/org/invitations', { data: { email: OTHER.email, role: 'admin' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(OTHER.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  expect(token).toBeTruthy();
  const other = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await other.post(`/api/invitations/${token}/accept`, {
    data: { displayName: OTHER.name, password: OTHER.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  expect((await other.get(`/api/workstations/${pc.workstationId}/safety`)).status()).toBe(404);
  const before = await safetyCommands();
  const ask = await other.post(`/api/workstations/${pc.workstationId}/safety-requests`, {
    data: { kind: 'preset', preset: 'balanced' },
  });
  expect(ask.status()).toBe(404);
  expect(await safetyCommands()).toBe(before);
  // on Settings > Computers the admin gets the computer's approvals page link, not the sheet
  const opage = await (await shared.newContext({ storageState: await other.storageState() })).newPage();
  await opage.goto('/settings/computers');
  const ocard = opage.getByTestId(`computer-${pc.workstationId}`);
  await expect(ocard).toBeVisible();
  await expect(ocard.getByRole('link', { name: 'Safety settings' })).toHaveAttribute(
    'href',
    `/settings/computers/${pc.workstationId}/approvals`,
  );
  await expect(opage.getByTestId(`safety-preset-${pc.workstationId}`)).toHaveCount(0);
  await opage.context().close();
  await other.dispose();
});
