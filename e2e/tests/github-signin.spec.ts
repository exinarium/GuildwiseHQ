import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test';
import { ghJsonFieldCheckSh } from '../../apps/runner/test/gh-json-fields.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, paths, ROOT } from '../support/env.ts';
import { pairRunner, startRunner } from '../support/runner.ts';

// Connect GitHub with no keys: the runner's own gh (here a stand-in that plays GitHub's device approval) signs in from
// the web page, the limit and default owner are set there, clone and create are checked against the limit on the
// runner before any network call, and Disconnect removes the private sign-in only. No real GitHub is reached.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: 'ghconnect@e2e.test', name: 'E2E GitHub', password: 'ghconnect-password-12345' };
const STATION = 'GitHub Box';
const HOME = paths.runnerHome('github');
const STATE = join(E2E_DIR, 'github-signin');
/** Where the stand-in keeps the repositories it "creates" on GitHub (bare repos; git reaches them through insteadOf). */
const FAKE_GITHUB = join(STATE, 'github.com');
/** A user-wide gh config that must stay byte-equal through connect and disconnect. */
const USER_CONFIG = join(STATE, 'user-config');
/** The runner's home for this spec (its generated SSH key lands in .ssh here). */
const USER_HOME = join(STATE, 'home');
/** gh's current (multi-account) layout, so the user's own gh has nothing to migrate on the old-way status checks. */
const USER_HOSTS =
  'github.com:\n    oauth_token: gho_userWideTokenMustStay000000000000\n    user: someone\n    users:\n        someone:\n            oauth_token: gho_userWideTokenMustStay000000000000\n';
const TOKEN = 'gho_e2ePrivateTokenNeverOnServer00000000';
const LOGIN = 'octo-e2e';
const NOREPLY = `4242+${LOGIN}@users.noreply.github.com`;
const REPO_ROOT = join(E2E_DIR, 'repos-github');

const ghVersion = (): string => {
  const src = readFileSync(join(ROOT, 'packages/shared/src/forge/gh-pin.ts'), 'utf8');
  const v = /version:\s*'([0-9.]+)'/.exec(src)?.[1];
  if (!v) throw new Error('gh pin version not found');
  return v;
};
const GH_BIN = () => join(HOME, 'tools', 'gh', ghVersion(), 'bin', 'gh');
const PRIVATE_CONFIG = join(HOME, 'secrets', 'gh');

/** The stand-in for GitHub's own gh: device approval driven by $STATE/mode and $STATE/approved, every call logged. */
function fakeGh(): string {
  const profile = JSON.stringify({ login: LOGIN, id: 4242, name: 'Octo E2E', email: null });
  return `#!/usr/bin/env bash
${ghJsonFieldCheckSh()}S='${STATE}'
printf '%s\\tCFG=%s\\tDBUS=%s\\n' "$*" "\${GH_CONFIG_DIR:-}" "\${DBUS_SESSION_BUS_ADDRESS:-}" >> "$S/calls.log"
cfg="\${GH_CONFIG_DIR:-$S/no-config}"
signed() { [ -f "$cfg/hosts.yml" ]; }
case "$1" in
  --version) echo "gh version ${ghVersion()} (e2e)"; exit 0;;
  auth)
    case "$2" in
      login)
        mode=$(cat "$S/mode" 2>/dev/null || echo approve)
        echo "! First copy your one-time code: E2E1-2345" >&2
        echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
        case "$mode" in
          deny) sleep 2; echo "failed to authenticate via web browser: access_denied (the user has denied the request)" >&2; exit 1;;
          expire) sleep 2; echo "failed to authenticate via web browser: expired_token (device code expired)" >&2; exit 1;;
          *)
            for i in $(seq 1 900); do [ -f "$S/approved" ] && break; sleep 0.2; done
            [ -f "$S/approved" ] || exit 1
            mkdir -p "$cfg"
            printf 'github.com:\\n    oauth_token: ${TOKEN}\\n    user: ${LOGIN}\\n    git_protocol: https\\n' > "$cfg/hosts.yml"
            echo "✓ Authentication complete." >&2
            echo "✓ Logged in as ${LOGIN}" >&2
            exit 0;;
        esac;;
      status)
        if signed; then echo "github.com: Logged in to github.com account ${LOGIN}" >&2; exit 0; fi
        echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1;;
      logout) echo "logout must not run" >&2; exit 0;;
      git-credential)
        signed || exit 1
        printf 'protocol=https\\nhost=github.com\\nusername=${LOGIN}\\npassword=${TOKEN}\\n'; exit 0;;
    esac;;
  api)
    signed || { echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4; }
    case " $* " in
      *user/orgs*) echo "e2e-org"; exit 0;;
      *" -i "*) printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: repo, workflow\\r\\n\\r\\n'; echo '${profile}'; exit 0;;
      *" repos/"*--jq*.id*) printf '%s' "$2" | cksum | cut -d' ' -f1; exit 0;;
      *--jq*) echo "${LOGIN}"; exit 0;;
      *) echo '${profile}'; exit 0;;
    esac;;
  repo)
    signed || exit 4
    case "$2" in
      create)
        mkdir -p "$S/github.com/\${3%%/*}"
        git init -q --bare -b main "$S/github.com/$3.git"; exit 0;;
      view)
        name="$3"
        bare="$S/github.com/$name.git"
        # only what the stand-in created exists on "GitHub"; anything else is GitHub's not-found answer
        if [ ! -d "$bare" ]; then
          echo "GraphQL: Could not resolve to a Repository with the name '$name'. (repository)" >&2; exit 1
        fi
        empty=true
        git --git-dir "$bare" rev-parse -q --verify HEAD >/dev/null 2>&1 && empty=false
        echo "{\\"nameWithOwner\\":\\"$name\\",\\"url\\":\\"https://github.com/$name\\",\\"sshUrl\\":\\"git@github.com:$name.git\\",\\"isPrivate\\":true,\\"isEmpty\\":$empty,\\"owner\\":{\\"login\\":\\"\${name%%/*}\\"},\\"id\\":\\"R_77\\",\\"defaultBranchRef\\":null}"; exit 0;;
      list)
        echo '[{"nameWithOwner":"${LOGIN}/notes","url":"https://github.com/${LOGIN}/notes","sshUrl":"git@github.com:${LOGIN}/notes.git","isPrivate":true,"defaultBranchRef":{"name":"main"}},{"nameWithOwner":"e2e-org/tools","url":"https://github.com/e2e-org/tools","sshUrl":"git@github.com:e2e-org/tools.git","isPrivate":true,"defaultBranchRef":{"name":"main"}}]'
        exit 0;;
    esac;;
esac
echo "unknown command: $*" >&2
exit 1
`;
}

function installFakeGh(): void {
  mkdirSync(join(HOME, 'tools', 'gh', ghVersion(), 'bin'), { recursive: true });
  writeFileSync(GH_BIN(), fakeGh());
  chmodSync(GH_BIN(), 0o755);
}

const setMode = (m: 'approve' | 'deny' | 'expire') => {
  rmSync(join(STATE, 'approved'), { force: true });
  writeFileSync(join(STATE, 'mode'), m);
};
const calls = (): string =>
  existsSync(join(STATE, 'calls.log')) ? readFileSync(join(STATE, 'calls.log'), 'utf8') : '';

let api: APIRequestContext;
let page: Page;
let workstationId: string;
let projectId: string;

type HostRecord = {
  connected: boolean;
  account?: { login: string };
  limit: { mode: string; repos: Array<{ fullName: string }> };
  created: Array<{ fullName: string }>;
  owners?: string[];
  defaultOwner?: string;
  confirmed?: boolean;
  commitAs?: { name: string; email: string; source: string };
};
/** The runner's own record of the GitHub sign-in (`<dataDir>/github-access.json`). */
function record(): HostRecord | undefined {
  const f = join(HOME, 'github-access.json');
  if (!existsSync(f)) return undefined;
  return JSON.parse(readFileSync(f, 'utf8')).hosts?.['github.com'];
}

/**
 * The GitHub row as the runner's git report would give it. A mock runner sends no git report (runner.ts reportGit), so
 * the Workstations list is completed here from the runner's real record; every change still goes through the server
 * to the runner and lands in that record.
 */
function githubConnection(): Record<string, unknown> {
  const h = record();
  // the SSH facts as the runner reports them (forge/ssh.ts sshInfo): the key it made in its home, once it made one
  const keyPath = join(USER_HOME, '.ssh', 'aom_github');
  const ssh = existsSync(`${keyPath}.pub`)
    ? {
        ssh: {
          defaultMethod: 'https',
          key: 'generated',
          keyPath,
          publicKey: readFileSync(`${keyPath}.pub`, 'utf8').trim(),
        },
      }
    : {};
  const base = { provider: 'github', host: 'github.com', checkedAt: new Date().toISOString(), ...ssh };
  if (!h?.connected) return { ...base, state: 'not_connected' };
  return {
    ...base,
    state: 'connected',
    method: 'cli',
    ...(h.account ? { account: h.account.login } : {}),
    access: {
      limit: { mode: h.limit.mode, repos: h.limit.repos.map((r) => r.fullName) },
      createdCount: h.created.length,
      ...(h.defaultOwner ? { defaultOwner: h.defaultOwner } : {}),
      owners: h.owners ?? [],
      ...(h.commitAs ? { commitAs: h.commitAs } : {}),
      ...(h.confirmed ? { confirmed: true } : {}),
      connectedVia: 'private',
    },
  };
}

async function githubCard(): Promise<Locator> {
  await page.goto('/settings/code');
  return page.getByTestId(`code-${workstationId}-github`);
}

/** Opens the GitHub row's Connect / Manage panel. */
async function openConnect(card: Locator): Promise<void> {
  // a connected GitHub row opens by itself and its button then says Hide: leave it open
  const toggle = card.getByTestId(`code-${workstationId}-github-toggle`);
  await expect(toggle).toHaveText(/^(Connect|Manage|Hide)$/);
  if ((await toggle.textContent()) !== 'Hide') await toggle.click();
}

function doctor(): string {
  const r = spawnSync('node', [paths.runnerBin, 'doctor', '--data-dir', HOME], {
    encoding: 'utf8',
    env: { ...process.env, AOM_RUNNER_HOME: HOME, AOM_RUNNER_MOCK: '1' },
    timeout: 120_000,
  });
  return `${r.stdout}${r.stderr}`;
}

/**
 * git's credential request for a GitHub repository, answered by the helper the runner sets in its clones
 * (`guildwise-runner git-credential`, with useHttpPath): what a push or fetch over https asks first.
 */
function credential(fullName: string): { code: number | null; out: string; err: string } {
  const r = spawnSync('node', [paths.runnerBin, 'git-credential', 'get', '--data-dir', HOME], {
    input: `protocol=https\nhost=github.com\npath=${fullName}.git\n\n`,
    encoding: 'utf8',
    env: { ...process.env, AOM_RUNNER_HOME: HOME, AOM_RUNNER_MOCK: '1' },
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/**
 * The agent shell guard (the PreToolUse hook every agent's Bash command passes) with the limit section the runner
 * writes at session start; returns the deny reason, or '' when the command is allowed.
 */
function guard(command: string): string {
  const cfg = join(STATE, 'guard.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      githubLimit: { file: join(HOME, 'github-access.json'), snapshot: null, computer: STATION },
    }),
  );
  const r = spawnSync('node', [join(ROOT, 'apps/runner/dist/aom.mjs'), 'devops-guard'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: REPO_ROOT }),
    encoding: 'utf8',
    env: { ...process.env, AOM_DEVOPS_GUARD: cfg },
    timeout: 60_000,
  });
  expect(r.status, r.stderr).toBe(0);
  if (!r.stdout.trim()) return '';
  const out = JSON.parse(r.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  return out.hookSpecificOutput.permissionDecisionReason;
}

/** Picks a limit on the screen (and the repositories for "Repositories I choose") and waits for the computer to keep it. */
async function setLimit(mode: 'created' | 'chosen' | 'all', pick: string[] = []): Promise<void> {
  const card = await githubCard();
  await openConnect(card);
  const access = card.getByTestId('github-access');
  await access.getByTestId(`github-limit-${mode}`).check();
  if (mode === 'chosen') {
    const picker = access.getByTestId('github-limit-picker');
    for (const name of pick) {
      const box = picker.getByRole('checkbox', { name });
      await expect(box).toBeVisible({ timeout: 60_000 });
      await box.check();
    }
  }
  await access.getByTestId('github-access-save').click();
  await waitFor(
    `the limit is ${mode}`,
    async () => record(),
    (h) =>
      h?.limit.mode === mode &&
      JSON.stringify(h.limit.repos.map((r) => r.fullName).sort()) === JSON.stringify([...pick].sort()),
    30_000,
  );
}

async function cloneOutcome(repoId: string): Promise<string> {
  const rows = await q<{ payload: unknown }>(
    `SELECT payload FROM events WHERE type='RepoCloneReported' AND payload->>'repoId'=$1 ORDER BY seq DESC LIMIT 1`,
    [repoId],
  );
  return rows[0] ? JSON.stringify(rows[0].payload) : '';
}

async function addRepo(data: Record<string, unknown>): Promise<string> {
  const res = await api.post(`/api/projects/${projectId}/repos`, { data });
  expect(res.status(), await res.text()).toBe(201);
  const repos = (await res.json()).repos as Array<{ id: string; name: string }>;
  return (repos.find((r) => r.name === data.name) as { id: string }).id;
}

test.beforeAll(async ({ browser }) => {
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(join(USER_CONFIG, 'gh'), { recursive: true });
  mkdirSync(FAKE_GITHUB, { recursive: true });
  writeFileSync(join(USER_CONFIG, 'gh', 'hosts.yml'), USER_HOSTS);
  writeFileSync(join(USER_CONFIG, 'gh', 'config.yml'), 'version: "1"\n');
  rmSync(REPO_ROOT, { recursive: true, force: true });
  mkdirSync(REPO_ROOT, { recursive: true });
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  api = await apiAs(OWNER.email, OWNER.password);
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, STATION, HOME);
  execFileSync('node', [paths.runnerBin, 'repos', 'add', REPO_ROOT, '--data-dir', HOME], {
    env: { ...process.env, AOM_RUNNER_HOME: HOME, AOM_RUNNER_MOCK: '1' },
  });
  mkdirSync(USER_HOME, { recursive: true });
  startRunner(
    {
      // the SSH key the runner makes goes to this home's .ssh, never the real one
      HOME: USER_HOME,
      // a user-wide gh config the runner must never read or change
      XDG_CONFIG_HOME: USER_CONFIG,
      GH_CONFIG_DIR: join(USER_CONFIG, 'gh'),
      // git reaches the stand-in's repositories for https://github.com/... (the limit check sees the github URL first)
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${FAKE_GITHUB}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/',
    },
    HOME,
  );
  const ws = await waitFor(
    'runner connected with its git report',
    async () => (await (await api.get('/api/workstations')).json()).workstations as any[],
    (w) => w[0]?.connected === true && !!w[0]?.git,
    60_000,
  );
  workstationId = ws[0].id;
  const proj = await api.post('/api/projects', { data: { key: 'GHC', name: 'GitHub connect' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
  // GitHub's pages are never opened for real
  await page
    .context()
    .route('https://github.com/**', (r) => r.fulfill({ status: 200, body: 'github stand-in' }));
  await page.route(
    (u) => u.pathname === '/api/workstations',
    async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (const w of body.workstations ?? [])
        if (w.id === workstationId)
          w.git = { connections: [githubConnection()], checkedAt: new Date().toISOString() };
      await route.fulfill({ response: res, json: body });
    },
  );
});

test('not connected, and gh missing: the drawn failed state with its words and a retry', async () => {
  const card = await githubCard();
  await openConnect(card);
  await expect(card.getByTestId('github-empty')).toContainText(
    'Approve in your browser. Takes about 20 seconds.',
  );
  // no gh in the runner's own folder and no way to download it here
  await card.getByTestId('github-connect').click();
  const failed = card.getByTestId('github-failed');
  await expect(failed).toBeVisible({ timeout: 90_000 });
  await expect(failed).toHaveAttribute('data-reason', 'gh_missing');
  await expect(failed).toContainText("GitHub's sign-in tool is not on");
  await expect(failed).toContainText(
    'Guildwise installs it for you. If this keeps failing, the download was blocked.',
  );
  await expect(card.getByTestId('github-retry')).toHaveText('Install it and try again');
});

test('expired and denied codes: each shows its drawn state and a retry', async () => {
  installFakeGh();
  setMode('expire');
  const card = await githubCard();
  await openConnect(card);
  await card.getByTestId('github-connect').click();
  let failed = card.getByTestId('github-failed');
  await expect(failed).toHaveAttribute('data-reason', 'expired', { timeout: 60_000 });
  await expect(failed).toContainText('The code ran out before it was approved.');
  await expect(failed).toContainText('Codes last a few minutes. Get a new one and approve it on GitHub.');
  await expect(card.getByTestId('github-retry')).toHaveText('Get a new code');

  setMode('deny');
  await card.getByTestId('github-retry').click();
  failed = card.getByTestId('github-failed');
  await expect(failed).toHaveAttribute('data-reason', 'denied', { timeout: 60_000 });
  await expect(failed).toContainText('GitHub was not authorized.');
  await expect(failed).toContainText(
    'Nothing was connected. If that was a mistake, try again and choose Authorize.',
  );
  await expect(card.getByTestId('github-retry')).toHaveText('Try again');
  // the private gh ran with its own config and off the shared keyring, every time
  const logins = calls()
    .split('\n')
    .filter((l) => l.startsWith('auth login'));
  expect(logins.length).toBe(2);
  for (const l of logins) {
    expect(l).toContain('--insecure-storage');
    expect(l).toContain(`CFG=${PRIVATE_CONFIG}`);
    expect(l).toContain('DBUS=unix:path=/dev/null');
  }
});

test('waiting: the code, Copy and Open GitHub; Cancel shows the cancelled state', async () => {
  setMode('approve');
  const card = await githubCard();
  await openConnect(card);
  await card.getByTestId('github-connect').click();
  const waiting = card.getByTestId('github-waiting');
  await expect(waiting.getByTestId('github-code')).toHaveText('E2E1-2345', { timeout: 60_000 });
  await expect(waiting).toContainText('Approve on GitHub');
  await expect(waiting).toContainText('Waiting for GitHub…');
  await expect(waiting.getByRole('button', { name: 'Copy' })).toBeVisible();
  const popup = page.waitForEvent('popup');
  await waiting.getByTestId('github-open').click();
  expect((await popup).url()).toBe('https://github.com/login/device?user_code=E2E1-2345');
  await waiting.getByTestId('github-cancel').click();
  const failed = card.getByTestId('github-failed');
  await expect(failed).toHaveAttribute('data-reason', 'cancelled', { timeout: 30_000 });
  await expect(failed).toContainText('Connecting GitHub was cancelled.');
  await expect(card.getByTestId('github-retry')).toHaveText('Connect GitHub');
});

test('approve on GitHub: the screen turns connected without a reload; limit, default owner and Commit as are shown', async () => {
  setMode('approve');
  const card = await githubCard();
  await openConnect(card);
  await card.getByTestId('github-connect').click();
  await expect(card.getByTestId('github-code')).toHaveText('E2E1-2345', { timeout: 60_000 });
  writeFileSync(join(STATE, 'approved'), '');
  const connected = card.getByTestId('github-connected');
  await expect(connected).toContainText('GitHub is connected', { timeout: 60_000 });
  await expect(connected.getByTestId('github-account')).toHaveText(`GitHub · ${LOGIN}`);
  // the access facts arrive with the workstation's next refresh (still no reload)
  const access = connected.getByTestId('github-access');
  await expect(access).toBeVisible({ timeout: 30_000 });
  await expect(access.getByTestId('github-limit-created')).toBeChecked();
  await expect(access).toContainText('Only repositories Guildwise creates');
  await expect(access.getByTestId('github-default-owner')).toHaveValue(LOGIN);
  await expect(access.getByTestId('github-default-owner').locator('option')).toHaveText([
    `${LOGIN} (personal)`,
    'e2e-org (organization)',
  ]);
  // the profile's email is private: the noreply address
  await expect(access.getByTestId('github-commit-as')).toContainText(`Octo E2E <${NOREPLY}>`);

  // the sign-in is in the private config only; the user-wide config is untouched
  expect(readFileSync(join(PRIVATE_CONFIG, 'hosts.yml'), 'utf8')).toContain(TOKEN);
  expect(readFileSync(join(USER_CONFIG, 'gh', 'hosts.yml'), 'utf8')).toBe(USER_HOSTS);
  const h = record();
  expect(h?.connected).toBe(true);
  expect(h?.limit.mode).toBe('created');
  expect(h?.commitAs).toEqual({ name: 'Octo E2E', email: NOREPLY, source: 'profile' });
  expect(JSON.stringify(h)).not.toContain(TOKEN);
});

test('after the sign-in the connection is unconfirmed: the line shows on the row, in Manage and in Settings; Skip sends nothing', async () => {
  expect(record()?.confirmed).not.toBe(true);
  const card = await githubCard();
  // the line is there without opening anything (an open row shows it a second time inside)
  const line = card.getByTestId('github-confirm-line').first();
  await expect(line).toHaveText('Choose where the team may work', { timeout: 30_000 });
  // Settings > Code hosting shows it too, with the safe default
  await page.goto('/settings/code');
  await expect(page.getByTestId('github-confirm-line').first()).toHaveText('Choose where the team may work');
  const row = page.getByTestId(`code-${workstationId}-github`);
  await expect(row).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
  await expect(row.getByTestId('github-access').getByTestId('github-limit-created')).toBeChecked({
    timeout: 30_000,
  });
  // nothing was written by looking at it
  expect(record()?.confirmed).not.toBe(true);
  expect(record()?.limit.mode).toBe('created');
});

test('confirm from Settings: both answers are kept, the record is confirmed and the line is gone after a reload', async () => {
  await page.goto(`/settings/code?github=${workstationId}`);
  const access = page.getByTestId('github-access');
  await expect(access).toBeVisible({ timeout: 30_000 });
  await expect(access.getByTestId('github-limit-created')).toBeChecked();
  await access.getByTestId('github-default-owner').selectOption('e2e-org');
  await access.getByTestId('github-access-save').click();
  await waitFor(
    'the record is confirmed with both answers',
    async () => record(),
    (h) => h?.confirmed === true && h.defaultOwner === 'e2e-org' && h.limit.mode === 'created',
    30_000,
  );
  await expect(page.getByTestId('github-confirm-line')).toHaveCount(0);
  await page.reload();
  await expect(
    page
      .getByTestId(`code-${workstationId}-github`)
      .getByTestId('github-access')
      .getByTestId('github-default-owner'),
  ).toHaveValue('e2e-org', { timeout: 30_000 });
  await expect(page.getByTestId('github-confirm-line')).toHaveCount(0);
  const card = await githubCard();
  await expect(card.getByTestId('github-confirm-line')).toHaveCount(0);
});

test('the doctor GitHub check is green after sign-in', async () => {
  const out = doctor();
  expect(out).toContain(`GitHub connected as ${LOGIN}`);
});

test('pick the default owner and save: the computer keeps it', async () => {
  const card = await githubCard();
  await openConnect(card);
  const access = card.getByTestId('github-access');
  await access.getByTestId('github-default-owner').selectOption('e2e-org');
  await access.getByTestId('github-access-save').click();
  await waitFor(
    'the default owner is e2e-org',
    async () => record(),
    (h) => h?.defaultOwner === 'e2e-org',
    30_000,
  );
  // back to the personal account for the rest of the run
  await access.getByTestId('github-default-owner').selectOption(LOGIN);
  await access.getByTestId('github-access-save').click();
  await waitFor(
    'the default owner is back',
    async () => record(),
    (h) => h?.defaultOwner === LOGIN,
    30_000,
  );
});

test('only repositories Guildwise creates: a clone of another repository is refused before any network call, naming it and the limit', async () => {
  const before = calls();
  const repoId = await addRepo({ name: 'outside', remoteUrl: 'https://github.com/someone-else/outside.git' });
  const outcome = await waitFor(
    'the clone is answered',
    () => cloneOutcome(repoId),
    (o) => o !== '',
    60_000,
  );
  expect(outcome).toContain(
    'someone-else/outside is outside where the team may work on GitHub: Only repositories Guildwise creates. Change it in Settings > Code hosting > Guildwise keeps to.',
  );
  // nothing asked for a credential or reached the stand-in for it
  expect(calls().slice(before.length)).not.toContain('git-credential');
  expect(existsSync(join(REPO_ROOT, 'outside'))).toBe(false);
});

test('create under an owner outside the limit is refused; create under the default owner, clone and push succeed', async () => {
  const outsideId = await addRepo({
    name: 'made-outside',
    remoteUrl: 'https://github.com/someone-else/made-outside.git',
    create: { name: 'someone-else/made-outside', visibility: 'private' },
  });
  const refused = await waitFor(
    'the create is answered',
    () => cloneOutcome(outsideId),
    (o) => o !== '',
    60_000,
  );
  expect(refused).toContain('"state":"failed"');
  expect(refused).toMatch(
    /someone-else\/made-outside (cannot be created: someone-else )?is outside where the team may work on GitHub: Only repositories Guildwise creates/,
  );
  expect(calls()).not.toContain('repo create someone-else');
  expect(existsSync(join(FAKE_GITHUB, 'someone-else', 'made-outside.git'))).toBe(false);

  const madeId = await addRepo({
    name: 'made-here',
    remoteUrl: `https://github.com/${LOGIN}/made-here.git`,
    create: { name: `${LOGIN}/made-here`, visibility: 'private' },
  });
  const made = await waitFor(
    'the repository is created and cloned',
    () => cloneOutcome(madeId),
    (o) => o !== '',
    90_000,
  );
  expect(made, made).toContain('"state":"created"');
  expect(existsSync(join(FAKE_GITHUB, LOGIN, 'made-here.git'))).toBe(true);
  // limit "created" now recognises it
  expect(record()?.created.map((r) => r.fullName)).toContain(`${LOGIN}/made-here`);

  // a commit pushed from the runner's clone reaches the "GitHub" repository
  const clone = join(REPO_ROOT, 'made-here');
  expect(existsSync(join(clone, '.git'))).toBe(true);
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${FAKE_GITHUB}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  };
  const git = (...a: string[]) => execFileSync('git', ['-C', clone, ...a], { encoding: 'utf8', env });
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@e2e.test', 'commit', '--allow-empty', '-q', '-m', 'first');
  git('push', '-q', 'origin', 'HEAD:main');
  const head = execFileSync(
    'git',
    ['--git-dir', join(FAKE_GITHUB, LOGIN, 'made-here.git'), 'log', '--format=%s', '-1', 'main'],
    {
      encoding: 'utf8',
    },
  );
  expect(head.trim()).toBe('first');
});

test('create under the limit asks gh for no unknown JSON field and reads the numeric id through gh api', async () => {
  const log = calls();
  expect(log).not.toContain('databaseId');
  expect(log).toMatch(/api repos\/[^\t]*made-here[^\t]*--jq \.id/);
});

test('Try again on an empty repository left on GitHub and not on the created list: it is recorded as created, cloned and pushed to', async () => {
  const name = `${LOGIN}/left-over`;
  mkdirSync(join(FAKE_GITHUB, LOGIN), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(FAKE_GITHUB, LOGIN, 'left-over.git')]);
  expect(record()?.created.map((r) => r.fullName)).not.toContain(name);
  const id = await addRepo({
    name: 'left-over',
    remoteUrl: `https://github.com/${name}.git`,
    create: { name, visibility: 'private' },
  });
  const out = await waitFor(
    'the retry is answered',
    () => cloneOutcome(id),
    (o) => o !== '',
    90_000,
  );
  expect(out, out).toContain('"state":"created"');
  expect(record()?.created.map((r) => r.fullName)).toContain(name);
  expect(existsSync(join(REPO_ROOT, 'left-over', '.git'))).toBe(true);
});

test('a repository with content left on GitHub is still refused on create, and is not put on the created list', async () => {
  const name = `${LOGIN}/has-content`;
  const bare = join(FAKE_GITHUB, LOGIN, 'has-content.git');
  mkdirSync(join(FAKE_GITHUB, LOGIN), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const work = join(E2E_DIR, 'github-signin', 'has-content-work');
  rmSync(work, { recursive: true, force: true });
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  execFileSync('git', [
    '-C',
    work,
    '-c',
    'user.name=E2E',
    '-c',
    'user.email=e2e@e2e.test',
    'commit',
    '--allow-empty',
    '-q',
    '-m',
    'x',
  ]);
  execFileSync('git', ['-C', work, 'push', '-q', bare, 'HEAD:main']);
  const id = await addRepo({
    name: 'has-content',
    remoteUrl: `https://github.com/${name}.git`,
    create: { name, visibility: 'private' },
  });
  const out = await waitFor(
    'the create is answered',
    () => cloneOutcome(id),
    (o) => o !== '',
    90_000,
  );
  expect(out).not.toContain('"state":"created"');
  expect(record()?.created.map((r) => r.fullName)).not.toContain(name);
  expect(existsSync(join(REPO_ROOT, 'has-content', '.git'))).toBe(false);
});

const OUTSIDE_CREATED =
  'is outside where the team may work on GitHub: Only repositories Guildwise creates. Change it in Settings > Code hosting > Guildwise keeps to.';

test('only repositories Guildwise creates: a push or fetch outside the limit gets no sign-in from git, before gh is asked; the created repository gets it', async () => {
  const before = calls();
  const out = credential('someone-else/outside');
  expect(out.code).toBe(1);
  expect(out.out).toBe('');
  expect(out.err).toContain(`someone-else/outside ${OUTSIDE_CREATED}`);
  expect(calls().slice(before.length)).not.toContain('git-credential');

  const mine = credential(`${LOGIN}/made-here`);
  expect(mine.code, mine.err).toBe(0);
  expect(mine.out).toContain(`username=${LOGIN}`);
  expect(calls().slice(before.length)).toContain(`auth git-credential get\tCFG=${PRIVATE_CONFIG}`);
});

test('only repositories Guildwise creates: an agent shell git push or gh repo clone outside the limit is refused, naming the repository and the limit', async () => {
  expect(guard('git push https://github.com/someone-else/outside.git HEAD:main')).toContain(
    `someone-else/outside ${OUTSIDE_CREATED}`,
  );
  expect(guard('gh repo clone someone-else/outside')).toContain(`someone-else/outside ${OUTSIDE_CREATED}`);
  expect(guard(`git clone https://github.com/someone-else/outside.git`)).toContain('repo_limit');
  // the repository Guildwise created is inside the limit
  expect(guard(`git -C ${join(REPO_ROOT, 'made-here')} push origin HEAD:main`)).toBe('');
  expect(guard(`gh repo clone ${LOGIN}/made-here`)).toBe('');
});

test('repositories I choose: the picker lists the repositories through gh; only the chosen and created ones are allowed for clone, push and create', async () => {
  await setLimit('chosen', ['e2e-org/tools']);
  const msg = (name: string) =>
    `${name} is outside where the team may work on GitHub: Repositories I choose. Change it in Settings > Code hosting > Guildwise keeps to.`;
  // push / fetch
  expect(credential('e2e-org/tools').code).toBe(0);
  expect(credential(`${LOGIN}/made-here`).code).toBe(0);
  const notes = credential(`${LOGIN}/notes`);
  expect(notes.code).toBe(1);
  expect(notes.err).toContain(msg(`${LOGIN}/notes`));
  // agent shell
  expect(guard(`git push https://github.com/${LOGIN}/notes.git HEAD:main`)).toContain(msg(`${LOGIN}/notes`));
  expect(guard('gh repo clone e2e-org/tools')).toBe('');
  // clone through Guildwise
  const before = calls();
  const repoId = await addRepo({ name: 'notes', remoteUrl: `https://github.com/${LOGIN}/notes.git` });
  const outcome = await waitFor(
    'the clone is answered',
    () => cloneOutcome(repoId),
    (o) => o !== '',
    60_000,
  );
  expect(outcome).toContain(msg(`${LOGIN}/notes`));
  expect(calls().slice(before.length)).not.toContain('git-credential');
  expect(existsSync(join(REPO_ROOT, 'notes'))).toBe(false);
  // create under an owner other than the default one
  const madeId = await addRepo({
    name: 'chosen-made',
    remoteUrl: 'https://github.com/someone-else/chosen-made.git',
    create: { name: 'someone-else/chosen-made', visibility: 'private' },
  });
  const made = await waitFor(
    'the create is answered',
    () => cloneOutcome(madeId),
    (o) => o !== '',
    60_000,
  );
  expect(made).toContain(
    'someone-else/chosen-made cannot be created: someone-else is outside where the team may work on GitHub: Repositories I choose',
  );
  expect(calls()).not.toContain('repo create someone-else');
});

test('all my repositories: clone and push of any repository are allowed; create under an owner gh cannot see is refused', async () => {
  await setLimit('all');
  expect(credential('someone-else/outside').code).toBe(0);
  expect(credential(`${LOGIN}/notes`).code).toBe(0);
  expect(guard('git push https://github.com/someone-else/outside.git HEAD:main')).toBe('');
  expect(guard('gh repo clone someone-else/outside')).toBe('');
  const madeId = await addRepo({
    name: 'all-made',
    remoteUrl: 'https://github.com/someone-else/all-made.git',
    create: { name: 'someone-else/all-made', visibility: 'private' },
  });
  const made = await waitFor(
    'the create is answered',
    () => cloneOutcome(madeId),
    (o) => o !== '',
    60_000,
  );
  expect(made).toContain(
    'someone-else/all-made cannot be created: someone-else is outside where the team may work on GitHub: All my repositories',
  );
  expect(calls()).not.toContain('repo create someone-else');
  // back to the default for the rest of the run
  await setLimit('created');
});

test('the server holds no GitHub token: database and server log', async () => {
  const tables = await q<{ t: string }>(
    `SELECT quote_ident(table_schema)||'.'||quote_ident(table_name) AS t FROM information_schema.tables
     WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'`,
  );
  const hits: string[] = [];
  for (const { t } of tables) {
    const r = await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} x WHERE x::text LIKE $1`, [
      `%${TOKEN}%`,
    ]);
    if ((r[0]?.n ?? 0) > 0) hits.push(t);
  }
  expect(hits).toEqual([]);
  expect(readFileSync(paths.serverLog, 'utf8')).not.toContain(TOKEN);
});

test('Disconnect: the private sign-in is removed (no gh logout), the screen shows not connected, the doctor is red, and a clone fails with the not-connected message', async () => {
  const card = await githubCard();
  await openConnect(card);
  const before = calls();
  await card.getByTestId('github-disconnect').click();
  await expect(card.getByTestId('github-empty')).toBeVisible({ timeout: 60_000 });
  expect(existsSync(join(PRIVATE_CONFIG, 'hosts.yml'))).toBe(false);
  expect(calls().slice(before.length)).not.toContain('auth logout');
  // the private gh reports not logged in; the user-wide config is as it was
  const status = spawnSync(GH_BIN(), ['auth', 'status', '--hostname', 'github.com'], {
    encoding: 'utf8',
    env: { ...process.env, GH_CONFIG_DIR: PRIVATE_CONFIG },
  });
  expect(status.status).not.toBe(0);
  expect(readFileSync(join(USER_CONFIG, 'gh', 'hosts.yml'), 'utf8')).toBe(USER_HOSTS);

  expect(doctor()).toContain('GitHub: not signed in');

  // a clone through Guildwise (a repository added to the project once more) is refused
  const repoId = await addRepo({
    name: 'after-disconnect',
    remoteUrl: `https://github.com/${LOGIN}/after-disconnect.git`,
  });
  const outcome = await waitFor(
    'the clone is answered',
    () => cloneOutcome(repoId),
    (o) => o !== '',
    60_000,
  );
  expect(outcome).toContain('GitHub is not connected on');
  expect(existsSync(join(REPO_ROOT, 'after-disconnect'))).toBe(false);
  // a push from the clone that already exists gets no sign-in either; the clone itself is left alone
  const push = credential(`${LOGIN}/made-here`);
  expect(push.code).toBe(1);
  expect(push.err).toContain('GitHub is not connected on');
  expect(existsSync(join(REPO_ROOT, 'made-here', '.git'))).toBe(true);
  // the agent shell is refused the same way
  expect(guard(`git -C ${join(REPO_ROOT, 'made-here')} push origin HEAD:main`)).toContain(
    'GitHub is not connected on',
  );
});

test("SSH stays as advanced: the add-key button opens GitHub's new SSH key page and copies the public key", async () => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE_URL });
  // SSH has its own row on Settings > Code hosting; its provider list starts on GitHub
  await page.goto('/settings/code');
  const card = page.getByTestId(`code-${workstationId}-ssh`);
  await card.getByTestId(`code-${workstationId}-ssh-toggle`).click();
  const add = card.getByTestId('ssh-add-key-github');
  if (!(await add.isVisible())) {
    // no key yet: make one the usual way first
    await card.getByRole('button', { name: 'Save and create key' }).click();
  }
  await expect(add).toBeVisible({ timeout: 60_000 });
  const popup = page.waitForEvent('popup');
  await add.click();
  expect((await popup).url()).toBe('https://github.com/settings/ssh/new');
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toMatch(/^ssh-(ed25519|rsa) /);
  // the key on the page is the one the runner made
  expect(readFileSync(join(USER_HOME, '.ssh', 'aom_github.pub'), 'utf8').trim()).toBe(clip.trim());
});
