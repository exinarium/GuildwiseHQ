import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Locator, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, PORT } from '../support/env.ts';
import { withWaitBudget } from '../support/wait-budget.ts';

// The runner command a person is told to type is the one of that computer and that runner. Each scripted computer
// speaks the real runner protocol over /api/runner/ws and reports its command in `hello.local` the way the runner does:
// the full form (`cli`, always) and the installer's /usr/local/bin command (`shortCli`, only when it is in place). The
// pages then show the short command, else the full sudo form with that computer's runner home, else (an older runner
// that reports nothing, or only the bare program name) a placeholder with the help line and never a bare
// `guildwise-runner` that would not work. Detecting the /usr/local/bin command itself is the runner's and is covered by
// its unit tests.
test.describe.configure({ mode: 'serial' });

const OWNER = {
  email: 'runner-command@e2e.test',
  name: 'E2E RunnerCommand',
  password: 'runcmd-password-12345',
};

const PLACEHOLDER = '<runner command>';
const HELP =
  /The command is guildwise-runner \(guildwise-runner-<name> for a named install\) on a computer set up with a recent version of the Guildwise app/;

type Local = { cli?: string; shortCli?: string };
type Frame = { type: string; id: string; [k: string]: unknown };

interface Computer {
  name: string;
  platform: 'linux' | 'darwin';
  local: Local | null;
  /** The prefix the pages must show, or null for the placeholder. */
  prefix: string | null;
}

/** Default runner, updated by the installer: the short command. */
const LINUX: Computer = {
  name: 'Cmd Linux',
  platform: 'linux',
  local: {
    cli: 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner',
    shortCli: 'guildwise-runner',
  },
  prefix: 'guildwise-runner',
};
/** A named runner (`uat`) on a computer the installer updated: its own short command. */
const UAT: Computer = {
  name: 'Cmd Linux UAT',
  platform: 'linux',
  local: {
    cli: 'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner',
    shortCli: 'guildwise-runner-uat',
  },
  prefix: 'guildwise-runner-uat',
};
/** A Mac the installer has not updated yet: the full form with the runner home under /var. */
const MAC: Computer = {
  name: 'Cmd Mac',
  platform: 'darwin',
  local: { cli: 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner' },
  prefix: 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner',
};
/** An older runner that reports no command. */
const OLD: Computer = { name: 'Cmd Old', platform: 'linux', local: null, prefix: null };
/** An older runner that reported the bare program name as its fallback: unknown, never shown. */
const BARE: Computer = {
  name: 'Cmd Bare',
  platform: 'linux',
  local: { cli: 'guildwise-runner' },
  prefix: null,
};

const ALL = [LINUX, UAT, MAC, OLD, BARE];

/** A computer that speaks the runner protocol from a script: frames in, frames out, nothing written. */
class ScriptedComputer {
  frames: Frame[] = [];
  workstationId = '';
  private token = '';
  private ws: WebSocket | null = null;

  constructor(readonly c: Computer) {}

  async pair(code: string): Promise<void> {
    const ctx = await request.newContext({ baseURL: BASE_URL });
    const res = await ctx.post('/api/runner/pair', {
      data: {
        code,
        name: this.c.name,
        platform: this.c.platform,
        hostname: 'runner-command-e2e',
        runnerVersion: '0.0.0',
      },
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
      platform: this.c.platform,
      hostname: 'runner-command-e2e',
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
      ...(this.c.local ? { local: this.c.local } : {}),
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
const pcs = ALL.map((c) => new ScriptedComputer(c));
const pcOf = (c: Computer): ScriptedComputer => pcs.find((p) => p.c === c) as ScriptedComputer;

/** What the command of `c` must read for `sub`. */
const expected = (c: Computer, sub: string): string => `${c.prefix ?? PLACEHOLDER} ${sub}`;

/** Every prefix of another computer, so a page never shows one of them. */
const othersOf = (c: Computer): string[] =>
  ALL.filter((o) => o !== c && o.prefix && o.prefix !== c.prefix).map((o) => o.prefix as string);

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The text shows `prefix <subcommand>` as a command: a short prefix counts only on its own (not as the end of a path,
 * `/.local/bin/guildwise-runner`, nor as the user name after `sudo -u`).
 */
function showsCommand(text: string, prefix: string): boolean {
  const re = prefix.includes(' ')
    ? new RegExp(`${reEscape(prefix)} [a-z]`)
    : new RegExp(`(?<![\\w/.-])(?<!-u )${reEscape(prefix)} [a-z]`);
  return re.test(text);
}

async function expectCommand(cmd: Locator, c: Computer, sub: string): Promise<void> {
  await expect(cmd).toHaveText(expected(c, sub));
  await expect(cmd).toHaveAttribute('data-known', c.prefix ? 'true' : 'false');
  // never the broken form: sudo with a bare program name
  await expect(cmd).not.toHaveText(/sudo\s+(-u\s+\S+\s+)?(-H\s+)?guildwise-runner(\s|$)/);
}

/** The card of `c` on Settings > Computers, its details open. */
async function openCard(c: Computer): Promise<Locator> {
  await page.goto('/settings/computers');
  const card = page.getByTestId(`workstation-${c.name}`);
  await expect(card).toBeVisible();
  const toggle = card.getByTestId('workstation-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  return card;
}

/** Sends a safety state that can only be changed in the terminal and waits until the server stored it. */
async function reportTerminalOnly(pc: ScriptedComputer): Promise<void> {
  const yn = (v: boolean) => (v ? 'Yes' : 'No');
  pc.send('safety.state', {
    preset: 'strict',
    choiceOpen: false,
    canChange: 'terminal',
    settings: [
      { id: 'profile', value: 'Strict' },
      { id: 'helpers', value: 'No helper yet' },
      { id: 'devopsRequests', value: 'Ask me first' },
      { id: 'docker', value: 'Not set up' },
      { id: 'deploy', value: 'Ask me first' },
      { id: 'installScripts', value: 'No project yet' },
      { id: 'ytdlp', value: 'Set in the terminal' },
      { id: 'devopsInstall', value: yn(false) },
      { id: 'toolInstall', value: yn(false) },
      { id: 'hygiene', value: yn(false) },
      { id: 'ceiling', value: `Docker ${yn(false)}, internet ${yn(false)}` },
      { id: 'e2eBrowser', value: 'Set in the terminal' },
    ],
    switches: {
      devopsRequests: 'ask',
      deploy: 'ask',
      devopsInstall: false,
      toolInstall: false,
      hygiene: 'ask',
      ceilingDocker: false,
      containerEgress: false,
    },
  });
  await waitFor(
    'the server stored the safety state',
    async () =>
      (
        await q<{ c: string | null }>(
          `SELECT safety_state->>'canChange' AS c FROM workstations WHERE id=$1`,
          [pc.workstationId],
        )
      )[0],
    (r) => r?.c === 'terminal',
    20_000,
  );
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test.afterAll(async () => {
  await Promise.all(pcs.map((p) => p.close()));
});

test('setup: five computers report their runner command in the hello (short, named short, Mac full form, none, bare name)', async () => {
  for (const pc of pcs) {
    const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
      .code as string;
    await pc.pair(code);
    const welcome = await pc.connect();
    // the server tells the runner it accepts the short command in held items and steps
    expect(welcome.features as string[]).toContain('short-cli:1');
  }
});

test('AC4: the workstation list carries each computer its own reported command; an older runner gets none and the bare name is kept only as reported', async () => {
  const list = (await (await api.get('/api/workstations')).json()).workstations as Array<{
    id: string;
    localAuthority?: { cli: string | null; shortCli: string | null } | null;
  }>;
  const byId = (c: Computer) => list.find((w) => w.id === pcOf(c).workstationId);
  expect(byId(LINUX)?.localAuthority).toMatchObject({
    cli: LINUX.local?.cli,
    shortCli: 'guildwise-runner',
  });
  expect(byId(UAT)?.localAuthority).toMatchObject({ cli: UAT.local?.cli, shortCli: 'guildwise-runner-uat' });
  expect(byId(MAC)?.localAuthority).toMatchObject({ cli: MAC.local?.cli, shortCli: null });
  expect(byId(OLD)?.localAuthority).toMatchObject({ cli: null, shortCli: null });
  expect(byId(BARE)?.localAuthority).toMatchObject({ cli: 'guildwise-runner', shortCli: null });
});

for (const c of ALL) {
  test(`AC1/AC2/AC3: Workstation approvals of "${c.name}" shows its own command (${c.prefix ?? 'placeholder + help'})`, async () => {
    await page.goto(`/settings/computers/${pcOf(c).workstationId}/approvals`);
    const trust = page.getByTestId('runner-command').first();
    await expectCommand(trust, c, 'passkey trust');
    await expectCommand(page.getByTestId('runner-command-approve'), c, 'approve');
    const help = page.getByTestId('runner-command-help');
    if (c.prefix) await expect(help).toHaveCount(0);
    else {
      await expect(help.first()).toContainText(HELP);
      // the help names the full fallback form for an installation not yet updated
      await expect(help.first()).toContainText(
        'sudo -u <its user> -H <its home>/.local/bin/guildwise-runner',
      );
    }
    // a page for one computer never shows the command of another
    const body = await page.locator('main').innerText();
    for (const other of othersOf(c)) expect(showsCommand(body, other), `shows ${other}`).toBe(false);
  });
}

for (const c of ALL) {
  test(`AC1/AC2/AC3: Settings > Code hosting shows the git-connect command of "${c.name}" (its own); Settings > Computers shows none`, async () => {
    // since code hosting is set up in one place, the Computers card has no git-connect command
    const card = await openCard(c);
    await expect(card.getByTestId('git-connections')).toHaveCount(0);
    expect(await card.innerText()).not.toContain('git-connect');

    // the SSH setup of this computer, on Settings > Code hosting
    const id = pcOf(c).workstationId;
    await page.goto(`/settings/code?computer=${id}`);
    const section = page.getByTestId(`code-computer-${id}`);
    await expect(section).toBeVisible();
    await section.getByTestId(`code-${id}-ssh-toggle`).click();
    const panel = section.getByTestId('ssh-github');
    await expect(panel).toBeVisible();
    const cmd = panel.locator('code', { hasText: 'git-connect github --ssh' });
    await expect(cmd).toHaveText(expected(c, 'git-connect github --ssh'));
    // never the broken form: sudo with a bare program name
    await expect(cmd).not.toHaveText(/sudo\s+(-u\s+\S+\s+)?(-H\s+)?guildwise-runner(\s|$)/);
    // a computer that did not report its command shows the placeholder and the help line
    if (c.prefix) await expect(panel).not.toContainText(HELP);
    else await expect(panel).toContainText(HELP);
    const text = await section.innerText();
    for (const other of othersOf(c)) expect(showsCommand(text, other), `shows ${other}`).toBe(false);
  });
}

// Settings > Computers, the safety sheet: what can be changed only in the terminal names the command of that computer
// (`guildwise-runner setup` would set up the default runner, or nothing on a computer the installer has not updated)
test('AC1/AC2/AC3: the safety sheet of a named runner and of a computer not updated yet names that computer its own setup command', async () => {
  for (const c of [LINUX, UAT, MAC]) {
    await reportTerminalOnly(pcOf(c));
    const card = await openCard(c);
    await card.getByRole('button', { name: 'Safety settings' }).click();
    const d = page.getByRole('dialog');
    await expect(d).toBeVisible();
    const line = d.getByText(new RegExp(`^Change it in the terminal on ${c.name}:`));
    await expect(line).toBeVisible();
    await expect
      .soft(line, `terminal-only line of ${c.name}`)
      .toHaveText(`Change it in the terminal on ${c.name}: ${c.prefix} setup`);
    // the rows set in the terminal only (Docker, yt-dlp, the test browser)
    const rows = d.getByText(/^Change it in the terminal: /);
    for (const t of await rows.allInnerTexts())
      expect.soft(t, `terminal-only row of ${c.name}`).toBe(`Change it in the terminal: ${c.prefix} setup`);
    await expect(d.getByTestId('safety-terminal-help')).toHaveCount(0);
    await expect(d.getByTestId('safety-readonly-help')).toHaveCount(0);
    await d.getByRole('button', { name: 'Close' }).first().click();
  }
});

// The run panel's Docker line shows only when the run needs Docker, names the part, never shows a command and links
// to the computer page. The test copy is stored the way the server leaves it; nothing is started.
test('AC1/AC2/AC4: the Docker line of a test copy names the part and links to the computer, never a command', async () => {
  const proj = await api.post('/api/projects', { data: { key: 'RCMD', name: 'Runner command' } });
  expect(proj.status(), await proj.text()).toBe(201);
  const projectId = (await proj.json()).project.id as string;
  const orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!
    .org_id;
  const envs: string[] = [];
  const insert = async (c: (typeof ALL)[number], dockerUse: string | null) => {
    const id = randomUUID();
    envs.push(id);
    await q(
      `INSERT INTO run_environments (id, org_id, project_id, workstation_id, purpose, state, branch_key, created_at,
         updated_at, healthy_at, docker, docker_use)
       VALUES ($1, $2, $3, $4, 'test', 'healthy', $5, now(), now(), now(), $6::jsonb, $7::jsonb)`,
      [
        id,
        orgId,
        projectId,
        pcOf(c).workstationId,
        `rcmd-${id}`,
        JSON.stringify({ allowed: false, off: ['ceiling', 'setup'] }),
        dockerUse,
      ],
    );
    return id;
  };
  try {
    for (const c of ALL) {
      await insert(c, JSON.stringify([{ kind: 'service', name: 'db' }]));
      const card = await openCard(c);
      const line = card.getByTestId('run-docker');
      await expect(line).toHaveCount(1);
      await expect(line).toContainText('The service "db" needs Docker');
      const text = await line.innerText();
      expect(text).not.toContain('`');
      expect(text).not.toContain('setup --');
      expect(text).not.toContain('<');
      const id = pcOf(c).workstationId;
      await expect(card.getByTestId('run-docker-action')).toHaveAttribute(
        'href',
        new RegExp(`/settings/computers\\?open=${id}#computer-${id}$`),
      );
      await q('DELETE FROM run_environments WHERE id = ANY($1::uuid[])', [envs.splice(0)]);
    }
    // a plan that uses no Docker: no Docker line at all
    for (const c of ALL) {
      await insert(c, null);
      const card = await openCard(c);
      await expect(card.getByTestId('run-docker')).toHaveCount(0);
      await q('DELETE FROM run_environments WHERE id = ANY($1::uuid[])', [envs.splice(0)]);
    }
  } finally {
    await q('DELETE FROM run_environments WHERE id = ANY($1::uuid[])', [envs]);
  }
});

// AC4: an older runner that reported no command, or only the bare program name, never gets a bare
// `guildwise-runner setup` on the safety sheet: the placeholder and the help line that says how to find the command
test('AC4: the safety sheet of an older runner shows the placeholder and the help line, never the bare setup command', async () => {
  for (const c of [OLD, BARE]) {
    await reportTerminalOnly(pcOf(c));
    const card = await openCard(c);
    await card.getByRole('button', { name: 'Safety settings' }).click();
    const d = page.getByRole('dialog');
    await expect(d).toBeVisible();
    await expect(d.getByTestId('safety-terminal-only')).toHaveText(
      `Change it in the terminal on ${c.name}: <runner command> setup`,
    );
    await expect(d.getByTestId('safety-terminal-help')).toContainText(HELP);
    await expect(
      d.getByText('Change it in the terminal: <runner command> setup', { exact: true }),
    ).toHaveCount(3);
    await expect(d.getByTestId('safety-readonly-help')).toContainText(HELP);
    await expect(d.getByText('guildwise-runner setup')).toHaveCount(0);
    await d.getByRole('button', { name: 'Close' }).first().click();
  }
});
