import { type DeskItemDto, type IntegrationStatus, integrationKind } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkstationIntegrations } from '../api/queries/integrations.ts';
import { ConnectAnother } from '../components/integrations/ConnectAnother.tsx';
import { IntegrationTile } from '../components/integrations/IntegrationTile.tsx';
import { JiraStatusLine } from '../components/JiraStatusLine.tsx';
import { McpServersPanel } from '../components/McpServersPanel.tsx';
import { RepoProviderControl } from '../components/RepoProviderControl.tsx';
import { computersRedirect } from '../lib/computers.ts';
import { instancesOf, type PageCtx, parseFocus, runnerCanWeb } from '../lib/integrations.ts';
import { CHECK_ANSWER_TIMEOUT_MS } from '../lib/useAnswerWait.ts';
import { DeskItem } from '../pages/Desk.tsx';
import { Integrations, IntegrationsIndex } from '../pages/Integrations.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const NOW = '2026-10-14T10:00:00.000Z';
/** The runner command this workstation reported (an installation not updated yet: the full form). */
const FULL = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const LOCAL = {
  localPolicy: true,
  setupPending: false,
  startupRefused: null,
  held: [],
  cli: FULL,
  shortCli: null,
};
/** The workstation list knows this workstation and its runner command. */
const knownWorkstation = (over: Record<string, unknown> = {}) => ({
  id: WS,
  userId: ID(1),
  name: 'Desk',
  status: 'active',
  connected: true,
  runtimes: [],
  repos: [],
  localAuthority: LOCAL,
  ...over,
});
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

let privateKey: CryptoKey;
let publicKeyB64: string;
beforeEach(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  privateKey = pair.privateKey;
  publicKeyB64 = b64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)));
});

interface Env {
  envelope: { keyId: string; wrappedKey: string; iv: string; ct: string };
}
/** What the runner does with an envelope: unwrap, decrypt with the AAD rebuilt from the plaintext's own fields. */
async function open(env: Env['envelope'], workstationId: string) {
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, unb64(env.wrappedKey));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  // Try the AAD for each op and ref the test cares about by reading the ref back out of a first, AAD-less guess: the
  // caller passes candidates through `tryAad`.
  return { aes, iv: unb64(env.iv), ct: unb64(env.ct), workstationId };
}
async function decryptWith(
  env: Env['envelope'],
  aad: { workstationId: string; ref: string; kind: string; instance: string; op: string },
) {
  const o = await open(env, aad.workstationId);
  const text = new TextDecoder().decode(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: o.iv,
        additionalData: new TextEncoder().encode(
          `guildwise-integration-v1\n${aad.workstationId}\n${aad.ref}\n${aad.kind}\n${aad.instance}\n${aad.op}`,
        ),
      },
      o.aes,
      o.ct,
    ),
  );
  return JSON.parse(text) as { op: string; ref: string; fields: Record<string, string> };
}

const status = (over: Partial<IntegrationStatus> & Pick<IntegrationStatus, 'kind'>): IntegrationStatus => ({
  instance: '',
  state: 'connected',
  checkedAt: NOW,
  scope: 'workstation',
  ...over,
});

interface Server {
  page: Record<string, unknown>;
  requests: Map<string, Record<string, unknown>>;
  calls: Array<{ method: string; url: string; body?: unknown; raw?: string }>;
  chooser: unknown[];
  workstations: unknown[];
  pageStatus?: number;
}
let server: Server;

const makePage = (
  over: { integrations?: IntegrationStatus[]; runner?: Record<string, unknown>; legacy?: boolean } = {},
) => ({
  workstation: { id: WS, name: 'Desk' },
  key: { keyId: 'key-3f9a', publicKey: publicKeyB64 },
  serverTime: NOW,
  runner: {
    connected: true,
    version: '0.1.11',
    integrationsVersion: 1,
    policy: { allowWeb: true, primaryPairing: true, machineScopeFromWeb: 'primary' },
    ...over.runner,
  },
  integrations: over.integrations ?? [],
  activeSessions: [],
  legacy: over.legacy ?? false,
});

const req = (id: string, over: Record<string, unknown>) => ({
  id,
  op: 'connect',
  kind: 'jira',
  instance: '',
  method: 'token',
  state: 'pending',
  prompt: null,
  status: null,
  error: null,
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  server = { page: makePage(), requests: new Map(), calls: [], chooser: [], workstations: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const raw = init.body ? String(init.body) : undefined;
      server.calls.push({ method, url, ...(raw ? { body: JSON.parse(raw), raw } : {}) });
      if (url === '/api/auth/me')
        return json({
          user: {
            id: ID(1),
            email: 'me@example.test',
            displayName: 'Me',
            role: 'admin',
            status: 'active',
            createdAt: NOW,
            lastLoginAt: null,
          },
          isAdmin: true,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (url === '/api/integrations/workstations') return json({ workstations: server.chooser });
      if (url === '/api/workstations') return json({ workstations: server.workstations });
      if (url === `/api/workstations/${WS}/integrations`)
        return server.pageStatus
          ? json({ error: { code: 'not_found', message: 'Not found' } }, server.pageStatus)
          : json(server.page);
      if (url === `/api/workstations/${WS}/ai-runtimes`)
        return json({
          workstationId: WS,
          online: true,
          runnerVersion: '0.1.58',
          tiles: [],
          lastPromote: null,
        });
      const m = /\/integrations\/requests\/([^/]+)$/.exec(url);
      if (m) return json(server.requests.get(m[1] as string) ?? req(m[1] as string, {}));
      if (method === 'POST' && url.endsWith('/integrations/connect')) {
        const id = (JSON.parse(raw ?? '{}') as { requestId: string }).requestId;
        server.requests.set(id, req(id, { state: 'pending' }));
        return json({ id, state: 'pending' }, 202);
      }
      if (method === 'POST' && url.endsWith('/integrations/sessions')) {
        server.requests.set(
          ID(900),
          req(ID(900), {
            op: 'session',
            kind: 'mcp',
            instance: 'plugin_atlassian_atlassian',
            method: 'oauth_paste',
            state: 'starting',
          }),
        );
        return json({ id: ID(900), state: 'starting' }, 202);
      }
      if (method === 'POST') return json({ id: ID(901), state: 'pending' }, 202);
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (el: React.ReactElement, path = '/') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>{el}</MemoryRouter>
    </QueryClientProvider>,
  );

/**
 * The Claude and code-host tiles of one computer, as Settings > AI accounts and Code hosting render them in their rows
 * (the same IntegrationTile and Connect dialog); `tileFocus` opens one as their deep links do.
 */
function SettingsTiles({ tileFocus }: { tileFocus?: string }) {
  const q = useWorkstationIntegrations(WS);
  if (!q.data) return null;
  const ctx: PageCtx = {
    workstationId: WS,
    workstationName: q.data.workstation.name,
    page: q.data,
    runner: null,
  };
  const f = parseFocus(tileFocus ?? null);
  return (
    <div>
      {(['claude-code', 'github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'] as const).map((kid) => {
        const kind = integrationKind(kid);
        if (!kind) return null;
        return (
          <div key={kid}>
            {instancesOf(kind, q.data.integrations).map((r) => {
              const hit = f?.kind === kid && (f.instance === r.instance || !f.instance);
              return (
                <IntegrationTile
                  key={r.instance}
                  ctx={ctx}
                  kind={kind}
                  instance={r.instance}
                  status={'kind' in r ? r : undefined}
                  highlight={hit}
                  openConnect={hit}
                />
              );
            })}
            {typeof kind.instances === 'object' && kid !== 'ssh' && runnerCanWeb(q.data, kind) && (
              <ConnectAnother ctx={ctx} kind={kind} />
            )}
          </div>
        );
      })}
    </div>
  );
}

const page = (search = '', tileFocus?: string) =>
  wrap(
    <Routes>
      <Route
        path="/settings/computers/:id/integrations"
        element={
          <>
            <Integrations />
            <SettingsTiles {...(tileFocus ? { tileFocus } : {})} />
          </>
        }
      />
    </Routes>,
    `/settings/computers/${WS}/integrations${search}`,
  );

describe('Integrations page: tiles', () => {
  it('shows a badge per state, with facts, missing scopes in amber and expiry in red under 14 days', async () => {
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString();
    server.page = makePage({
      integrations: [
        status({ kind: 'claude-code', account: 'me@x.io', method: 'oauth_token', expiresAt: soon }),
        status({
          kind: 'github',
          instance: 'github.com',
          scope: 'machine',
          state: 'refused',
          detail: 'Bad credentials',
        }),
        status({ kind: 'gitlab', instance: 'gitlab.com', state: 'expired' }),
        status({
          kind: 'bitbucket-cloud',
          account: 'bb',
          scopes: ['read:user:bitbucket'],
          missingScopes: ['write:pullrequest:bitbucket'],
        }),
        status({ kind: 'jira', state: 'unreachable' }),
        status({
          kind: 'ssh',
          instance: 'github@github.com',
          scope: 'machine',
          state: 'unavailable',
          publicKey: 'ssh-ed25519 AAAA',
        }),
        status({
          kind: 'mcp',
          instance: 'plugin_atlassian_atlassian',
          scope: 'machine',
          state: 'needs_sign_in',
        }),
        status({ kind: 'mcp', instance: 'plugin_x_stdio', scope: 'machine', state: 'not_needed' }),
      ],
    });
    page();
    const claude = await screen.findByTestId('tile-claude-code');
    expect(within(claude).getByTestId('tile-badge')).toHaveTextContent('Connected');
    expect(within(claude).getByTestId('tile-expiry')).toHaveTextContent('in 5 days');
    expect(within(claude).getByTestId('tile-expiry').className).toContain('text-danger');
    expect(claude).toHaveTextContent('me@x.io');
    expect(within(screen.getByTestId('tile-github:github.com')).getByTestId('tile-badge')).toHaveTextContent(
      'Refused',
    );
    expect(screen.getByTestId('tile-github:github.com')).toHaveTextContent(
      'Shared by every pairing on this machine',
    );
    expect(within(screen.getByTestId('tile-gitlab:gitlab.com')).getByTestId('tile-badge')).toHaveTextContent(
      'Expired',
    );
    const bb = screen.getByTestId('tile-bitbucket-cloud');
    expect(bb.querySelector('[data-missing="true"]')).toHaveTextContent('write:pullrequest:bitbucket');
    expect(within(screen.getByTestId('tile-jira')).getByTestId('tile-badge')).toHaveTextContent(
      'Unreachable',
    );
    expect(
      within(screen.getByTestId('tile-ssh:github@github.com')).getByTestId('tile-badge'),
    ).toHaveTextContent('Tool missing');
    expect(screen.getByTestId('tile-ssh:github@github.com')).toHaveTextContent('ssh-ed25519 AAAA');
    // SSH keys are managed on Settings > Code hosting, not on the Computers page
    expect(
      within(screen.getByTestId('tile-ssh:github@github.com')).getByTestId('ssh-manage').getAttribute('href'),
    ).toBe(`/settings/code?computer=${WS}&service=ssh`);
    expect(
      within(screen.getByTestId('tile-mcp:plugin_atlassian_atlassian')).getByTestId('tile-badge'),
    ).toHaveTextContent('Needs sign-in');
    expect(within(screen.getByTestId('tile-mcp:plugin_x_stdio')).getByTestId('tile-badge')).toHaveTextContent(
      'Not needed',
    );
    // A kind with no record yet is Not connected.
    expect(within(screen.getByTestId('tile-azure-devops')).getByTestId('tile-badge')).toHaveTextContent(
      'Not connected',
    );
    expect(screen.getByTestId('key-line')).toHaveTextContent('key-3f9a');
  });

  it('keeps the group order and shows the terminal command under "From a terminal"', async () => {
    server.workstations = [knownWorkstation()];
    page();
    await screen.findByTestId('group-tracker');
    const ids = [...document.querySelectorAll('section[data-testid^="group-"]')].map((e) =>
      e.getAttribute('data-testid'),
    );
    expect(ids).toEqual(['group-tracker', 'group-mcp', 'group-delivery']);
    await waitFor(() =>
      expect(within(screen.getByTestId('tile-jira')).getByTestId('tile-terminal')).toHaveTextContent(
        `${FULL} jira-connect`,
      ),
    );
    expect(within(screen.getByTestId('tile-jira')).queryByTestId('tile-terminal-help')).toBeNull();
  });

  it('a workstation whose command is not known never shows the placeholder: a sentence, the help and no Copy button', async () => {
    page();
    const terminal = within(await screen.findByTestId('tile-jira')).getByTestId('tile-terminal');
    expect(within(terminal).getByTestId('tile-terminal-unknown')).toHaveTextContent(
      /The command shows here as soon as .+ has connected\./,
    );
    expect(within(terminal).getByTestId('tile-terminal-help')).toHaveTextContent('Settings › Computers');
    expect(within(terminal).queryByRole('button', { name: 'Copy' })).toBeNull();
    expect(terminal).not.toHaveTextContent(/(^|[^-])guildwise-runner jira-connect/);
    expect(document.body.textContent).not.toContain('<runner command>');
  });

  it('shows the real short command of that computer', async () => {
    server.workstations = [
      knownWorkstation({
        connected: false,
        localAuthority: { ...LOCAL, cli: null, shortCli: 'guildwise-runner-uat' },
      }),
    ];
    page();
    await waitFor(() =>
      expect(within(screen.getByTestId('tile-jira')).getByTestId('tile-terminal')).toHaveTextContent(
        'guildwise-runner-uat jira-connect',
      ),
    );
    expect(document.body.textContent).not.toContain('<runner command>');
  });
});

describe('Integrations page: only services with no other home', () => {
  it('shows trackers, MCP servers and delivery, and no code-host or AI setup', async () => {
    wrap(
      <Routes>
        <Route path="/settings/computers/:id/integrations" element={<Integrations />} />
      </Routes>,
      `/settings/computers/${WS}/integrations`,
    );
    await screen.findByTestId('group-tracker');
    expect(screen.getByTestId('group-mcp')).toBeInTheDocument();
    const delivery = screen.getByTestId('group-delivery');
    expect(within(delivery).getByTestId('tile-whatsapp')).toBeInTheDocument();
    expect(within(delivery).getByTestId('tile-google-sheets')).toBeInTheDocument();
    for (const gone of ['group-ai', 'group-git', 'ai-section']) expect(screen.queryByTestId(gone)).toBeNull();
    for (const kind of ['claude-code', 'github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'codex'])
      expect(document.querySelector(`[data-testid^="tile-${kind}"]`)).toBeNull();
  });

  it('shows the code-host and AI status with a link to the Settings page', async () => {
    server.page = makePage({
      integrations: [
        status({ kind: 'github', instance: 'github.com', account: 'sam' }),
        status({ kind: 'gitlab', instance: 'gitlab.com', state: 'refused' }),
      ],
    });
    wrap(
      <Routes>
        <Route path="/settings/computers/:id/integrations" element={<Integrations />} />
      </Routes>,
      `/settings/computers/${WS}/integrations`,
    );
    const code = await screen.findByTestId('setup-lives-in-code');
    expect(code).toHaveAttribute('data-state', 'attention');
    expect(within(code).getByTestId('setup-lives-in-code-line')).toHaveTextContent(
      'Needs attention: GitLab.',
    );
    expect(within(code).getByTestId('setup-lives-in-code-link')).toHaveAttribute(
      'href',
      `/settings/code?computer=${WS}`,
    );
    const ai = screen.getByTestId('setup-lives-in-ai');
    expect(within(ai).getByTestId('setup-lives-in-ai-link')).toHaveAttribute(
      'href',
      `/settings/ai?computer=${WS}`,
    );
    // the back link names the merged page
    expect(screen.getByRole('link', { name: 'Computers' })).toHaveAttribute('href', '/settings/computers');
  });

  it('?focus=whatsapp&connect=1 opens the WhatsApp Connect dialog', async () => {
    page('?focus=whatsapp&connect=1');
    expect(await screen.findByTestId('connect-dialog-whatsapp')).toBeInTheDocument();
  });
});

describe('Old Integrations addresses for code hosts and AI accounts', () => {
  const Where = () => {
    const l = useLocation();
    return <p data-testid="where">{`${l.pathname}${l.search}`}</p>;
  };
  /** The router's `/workstations/*` element. */
  const ToComputers = () => {
    const { pathname, search, hash } = useLocation();
    return <Navigate to={computersRedirect(pathname, search, hash)} replace />;
  };
  const go = (path: string) =>
    wrap(
      <Routes>
        <Route path="/workstations/*" element={<ToComputers />} />
        <Route path="/settings/computers/:id/integrations" element={<Integrations />} />
        <Route path="/integrations" element={<IntegrationsIndex />} />
        <Route path="/settings/code" element={<Where />} />
        <Route path="/settings/ai" element={<Where />} />
      </Routes>,
      path,
    );

  it.each([
    [
      `/settings/computers/${WS}/integrations?focus=github&connect=1`,
      `/settings/code?computer=${WS}&service=github&connect=1`,
    ],
    [
      `/workstations/${WS}/integrations?focus=github&connect=1`,
      `/settings/code?computer=${WS}&service=github&connect=1`,
    ],
    [
      `/settings/computers/${WS}/integrations?focus=gitlab%3Agit.example.com`,
      `/settings/code?computer=${WS}&service=gitlab%3Agit.example.com`,
    ],
    [
      `/settings/computers/${WS}/integrations?focus=codex%3Awork&connect=1`,
      `/settings/ai?computer=${WS}&service=codex%3Awork&connect=1`,
    ],
    ['/integrations?focus=claude-code', '/settings/ai?service=claude-code'],
    [`/settings/computers/${WS}/integrations#group-git`, `/settings/code?computer=${WS}`],
    [`/settings/computers/${WS}/integrations#group-ai`, `/settings/ai?computer=${WS}`],
  ])('%s goes to %s, with no request for the old page first', async (from, to) => {
    go(from);
    expect(await screen.findByTestId('where')).toHaveTextContent(to);
    expect(server.calls.some((c) => c.url.endsWith(`/workstations/${WS}/integrations`))).toBe(false);
    expect(server.calls.some((c) => c.url.endsWith('/ai-runtimes'))).toBe(false);
  });

  it.each(['?focus=jira', '?focus=mcp%3Ax', '?focus=whatsapp', ''])(
    'Integrations%s stays on Integrations',
    async (search) => {
      go(`/settings/computers/${WS}/integrations${search}`);
      expect(await screen.findByTestId('group-tracker')).toBeInTheDocument();
      expect(screen.queryByTestId('where')).toBeNull();
    },
  );

  it("another member's computer shows the server's answer, as before (no redirect leaks a page)", async () => {
    server.pageStatus = 404;
    go(`/settings/computers/${WS}/integrations`);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('group-tracker')).toBeNull();
  });
});

describe('Integrations page: several Claude accounts', () => {
  beforeEach(() => {
    server.page = makePage({
      integrations: [
        status({ kind: 'claude-code', account: 'me@x.io', method: 'oauth_token' }),
        status({
          kind: 'claude-code',
          instance: 'work',
          account: 'a@x.io',
          method: 'claude_login',
          scope: 'machine',
        }),
      ],
    });
  });

  it('shows one tile per account: the main account and one per key', async () => {
    page();
    const main = await screen.findByTestId('tile-claude-code');
    expect(main).toHaveTextContent('Main account');
    const work = screen.getByTestId('tile-claude-code:work');
    expect(work).toHaveTextContent('Claude Code (work)');
    expect(work).toHaveTextContent('Sign in with your Claude subscription');
    expect(screen.getByTestId('connect-another-claude-code')).toHaveTextContent('Connect another account');
  });

  it('"Sign in with your Claude subscription" is offered first for a key and never for the main account', async () => {
    const user = userEvent.setup();
    page();
    const main = await screen.findByTestId('tile-claude-code');
    expect(main).not.toHaveTextContent('own Claude folder');
    await user.click(within(main).getByRole('button', { name: 'Replace' }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).queryByText(/own Claude folder/)).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Close dialog' }));

    const work = screen.getByTestId('tile-claude-code:work');
    await user.click(within(work).getByRole('button', { name: 'Replace' }));
    const dlg2 = await screen.findByRole('dialog');
    const radios = within(dlg2).getAllByRole('radio');
    expect(radios[0]).toHaveAccessibleName(/^Sign in with your Claude subscription\(recommended\)/);
    expect(radios[0]).toBeChecked();
  });

  it('an account key needs the newer runner: the reason names 0.1.33, the main account keeps 0.1.11', async () => {
    server.page = makePage({
      runner: { integrationsVersion: null },
      legacy: true,
      integrations: [
        status({ kind: 'claude-code', account: 'me@x.io', method: 'oauth_token' }),
        status({ kind: 'claude-code', instance: 'work', method: 'claude_login', scope: 'machine' }),
      ],
    });
    page();
    const work = await screen.findByTestId('tile-claude-code:work');
    expect(work.querySelector('button[disabled]')?.getAttribute('title')).toContain('0.1.33');
    const main = screen.getByTestId('tile-claude-code');
    expect(main.querySelector('button[disabled]')?.getAttribute('title')).toContain('0.1.11');
  });
});

describe('Integrations page: disabled reasons', () => {
  it('an old runner shows a banner and a read-only reason with the CLI line', async () => {
    server.page = makePage({
      runner: { integrationsVersion: null, policy: null },
      legacy: true,
      integrations: [status({ kind: 'jira' })],
    });
    server.workstations = [knownWorkstation()];
    page();
    expect(await screen.findByTestId('old-runner-banner')).toHaveTextContent(
      'Update the Guildwise app to 0.1.11 or newer',
    );
    const tile = screen.getByTestId('tile-jira');
    expect(within(tile).getByRole('button', { name: 'Replace' })).toBeDisabled();
    await waitFor(() =>
      expect(within(tile).getByTestId('tile-blocked')).toHaveTextContent(
        `until then run ${FULL} jira-connect`,
      ),
    );
  });

  it('web connect turned off and a machine-scope login from a non-primary pairing say why', async () => {
    server.page = makePage({
      runner: { policy: { allowWeb: false, primaryPairing: true, machineScopeFromWeb: 'primary' } },
    });
    server.workstations = [knownWorkstation()];
    const first = page();
    await waitFor(() =>
      expect(screen.getByTestId('web-off-banner')).toHaveTextContent(
        `Turned off on this computer (${FULL} integrations allow-web on)`,
      ),
    );
    expect(within(screen.getByTestId('tile-jira')).getByRole('button', { name: 'Connect' })).toBeDisabled();
    first.unmount();

    server.page = makePage({
      runner: { policy: { allowWeb: true, primaryPairing: false, machineScopeFromWeb: 'primary' } },
    });
    page();
    const gh = await screen.findByTestId('tile-github:github.com');
    expect(within(gh).getByRole('button', { name: 'Connect' })).toBeDisabled();
    expect(within(gh).getByTestId('tile-blocked')).toHaveTextContent('shared by every pairing');
    // A workstation-scope tile stays usable.
    expect(within(screen.getByTestId('tile-jira')).getByRole('button', { name: 'Connect' })).toBeEnabled();
  });

  it('the Sign out confirmation of a machine-wide sign-in says "shared by every pairing" once', async () => {
    server.page = makePage({
      integrations: [
        status({ kind: 'mcp', instance: 'plugin_atlassian_atlassian', scope: 'machine', state: 'connected' }),
      ],
    });
    page();
    const tile = await screen.findByTestId('tile-mcp:plugin_atlassian_atlassian');
    await userEvent.click(within(tile).getByRole('button', { name: 'Sign out' }));
    const dialog = await screen.findByRole('dialog', { name: /Sign out of/ });
    expect(dialog.textContent?.match(/shared by every pairing/g)).toHaveLength(1);
  });
});

describe('Connect dialog', () => {
  it('sends only the sealed envelope: no typed value appears in the request body', async () => {
    const user = userEvent.setup();
    page();
    const tile = await screen.findByTestId('tile-jira');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByTestId('connect-dialog-jira');
    const token = within(dialog).getByLabelText('API token');
    expect(token).toHaveAttribute('type', 'password');
    expect(token).toHaveAttribute('autocomplete', 'off');
    expect(token).toHaveAttribute('spellcheck', 'false');
    await user.type(within(dialog).getByLabelText('Jira base URL'), 'https://acme.atlassian.net');
    await user.type(within(dialog).getByLabelText(/Atlassian e-mail address/), 'me@acme.com');
    await user.type(token, 'SECRET-TOKEN-123');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(server.calls.some((c) => c.url.endsWith('/integrations/connect'))).toBe(true));
    const call = server.calls.find((c) => c.url.endsWith('/integrations/connect')) as {
      body: Record<string, unknown>;
      raw: string;
    };
    expect(Object.keys(call.body).sort()).toEqual(['envelope', 'instance', 'kind', 'method', 'requestId']);
    for (const v of ['SECRET-TOKEN-123', 'https://acme.atlassian.net', 'me@acme.com'])
      expect(call.raw).not.toContain(v);
    const env = call.body.envelope as Env['envelope'];
    expect(env.keyId).toBe('key-3f9a');
    const opened = await decryptWith(env, {
      workstationId: WS,
      ref: call.body.requestId as string,
      kind: 'jira',
      instance: '',
      op: 'connect',
    });
    expect(opened.fields).toEqual({
      baseUrl: 'https://acme.atlassian.net',
      email: 'me@acme.com',
      token: 'SECRET-TOKEN-123',
    });
    // The typed values left the form; the provider's answer arrives by polling.
    expect(within(dialog).queryByDisplayValue('SECRET-TOKEN-123')).toBeNull();
    server.requests.set(
      call.body.requestId as string,
      req(call.body.requestId as string, { state: 'done', status: status({ kind: 'jira', account: 'Me' }) }),
    );
    expect(await screen.findByTestId('connect-result', {}, { timeout: 4000 })).toHaveTextContent(
      'Connected as Me',
    );
  });

  it('shows the provider reason when it refuses', async () => {
    const user = userEvent.setup();
    page();
    const tile = await screen.findByTestId('tile-bitbucket-cloud');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByTestId('connect-dialog-bitbucket-cloud');
    await user.type(within(dialog).getByLabelText(/Atlassian e-mail/), 'a@b.co');
    await user.type(within(dialog).getByLabelText('API token'), 'tok');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(server.calls.some((c) => c.url.endsWith('/integrations/connect'))).toBe(true));
    const id = (
      server.calls.find((c) => c.url.endsWith('/integrations/connect')) as { body: { requestId: string } }
    ).body.requestId;
    server.requests.set(
      id,
      req(id, {
        kind: 'bitbucket-cloud',
        state: 'failed',
        error: 'Bitbucket refused the token: missing scope write:pullrequest:bitbucket',
      }),
    );
    expect(await screen.findByTestId('connect-result', {}, { timeout: 4000 })).toHaveTextContent(
      'missing scope write:pullrequest:bitbucket',
    );
  });
});

describe('Sign-in session', () => {
  it('walks the stepper: link, paste (sealed with op input and a per-attempt ref), finishing, connected', async () => {
    const user = userEvent.setup();
    server.page = makePage({
      integrations: [
        status({
          kind: 'mcp',
          instance: 'plugin_atlassian_atlassian',
          scope: 'machine',
          state: 'needs_sign_in',
        }),
      ],
    });
    page();
    const tile = await screen.findByTestId('tile-mcp:plugin_atlassian_atlassian');
    await user.click(within(tile).getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Start sign-in' }));
    const sess = await screen.findByTestId('sign-in-session');
    const sent = server.calls.find((c) => c.url.endsWith('/integrations/sessions'));
    expect(sent?.body).toEqual({
      kind: 'mcp',
      instance: 'plugin_atlassian_atlassian',
      method: 'oauth_paste',
    });

    server.requests.set(
      ID(900),
      req(ID(900), {
        op: 'session',
        kind: 'mcp',
        instance: 'plugin_atlassian_atlassian',
        method: 'oauth_paste',
        state: 'awaiting_user',
        prompt: {
          url: 'https://auth.atlassian.com/authorize?x=1',
          urlHost: 'auth.atlassian.com',
          inputKind: 'redirect_url',
          inputLabel: 'Address',
        },
      }),
    );
    const host = await within(sess).findByTestId('session-host', {}, { timeout: 4000 });
    expect(host).toHaveTextContent('auth.atlassian.com');
    expect(within(sess).getByTestId('session-link')).toHaveAttribute('target', '_blank');
    expect(within(sess).getByTestId('session-countdown')).toHaveTextContent(/^\d+:\d\d left$/);
    expect(within(sess).getByTestId('mcp-hint')).toHaveTextContent(/expected/);

    server.requests.set(
      ID(900),
      req(ID(900), {
        op: 'session',
        kind: 'mcp',
        instance: 'plugin_atlassian_atlassian',
        method: 'oauth_paste',
        state: 'awaiting_code',
        prompt: {
          url: 'https://auth.atlassian.com/authorize?x=1',
          urlHost: 'auth.atlassian.com',
          inputKind: 'redirect_url',
          inputLabel: 'Address',
        },
      }),
    );
    const input = await within(sess).findByLabelText('Address', {}, { timeout: 4000 });
    expect(input).toHaveAttribute('type', 'password');
    await user.type(input, 'http://localhost:1234/callback?code=SECRETCODE&state=s');
    await user.click(within(sess).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.endsWith(`/sessions/${ID(900)}/input`))).toBe(true),
    );
    const inp = server.calls.find((c) => c.url.endsWith(`/sessions/${ID(900)}/input`)) as {
      body: Record<string, unknown>;
      raw: string;
    };
    expect(Object.keys(inp.body)).toEqual(['envelope']);
    expect(inp.raw).not.toContain('SECRETCODE');
    const opened = await decryptWith(inp.body.envelope as Env['envelope'], {
      workstationId: WS,
      ref: `${ID(900)}:1`,
      kind: 'mcp',
      instance: 'plugin_atlassian_atlassian',
      op: 'input',
    });
    expect(opened.op).toBe('input');
    expect(opened.fields).toEqual({ value: 'http://localhost:1234/callback?code=SECRETCODE&state=s' });

    server.requests.set(
      ID(900),
      req(ID(900), {
        op: 'session',
        kind: 'mcp',
        instance: 'plugin_atlassian_atlassian',
        state: 'connected',
        updatedAt: '2026-10-14T10:05:00.000Z',
        status: status({ kind: 'mcp', instance: 'plugin_atlassian_atlassian', account: 'me@x' }),
      }),
    );
    expect(await within(sess).findByTestId('session-result', {}, { timeout: 4000 })).toHaveTextContent(
      'Connected as me@x',
    );
  });

  it('shows a device code with Copy and cancels on request', async () => {
    const user = userEvent.setup();
    page();
    const tile = await screen.findByTestId('tile-github:github.com');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByTestId('connect-dialog-github');
    await user.click(within(dialog).getByRole('button', { name: 'Start sign-in' }));
    server.requests.set(
      ID(900),
      req(ID(900), {
        op: 'session',
        kind: 'github',
        instance: 'github.com',
        method: 'device',
        state: 'awaiting_user',
        prompt: {
          url: 'https://github.com/login/device',
          urlHost: 'github.com',
          userCode: 'ABCD-1234',
          inputKind: 'none',
        },
      }),
    );
    expect(await screen.findByTestId('session-code', {}, { timeout: 4000 })).toHaveTextContent('ABCD-1234');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel sign-in' }));
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.endsWith(`/sessions/${ID(900)}/cancel`))).toBe(true),
    );
  });
});

describe('Chooser and deep links', () => {
  const ws = (n: number, name: string, connected: boolean, needsAttention: number) => ({
    id: ID(n),
    name,
    connected,
    lastSeenAt: NOW,
    needsAttention,
    total: 6,
  });

  it('shows a chooser with several workstations and remembers the choice', async () => {
    const user = userEvent.setup();
    server.chooser = [ws(10, 'Desk', true, 2), ws(11, 'Laptop', false, 0)];
    wrap(
      <Routes>
        <Route path="/integrations" element={<IntegrationsIndex />} />
        <Route path="/settings/computers/:id/integrations" element={<p>page</p>} />
      </Routes>,
      '/integrations',
    );
    const list = await screen.findByTestId('workstation-chooser');
    expect(within(list).getByTestId(`choose-${ID(10)}`)).toHaveTextContent('2 need attention');
    expect(within(list).getByTestId(`choose-${ID(11)}`)).toHaveTextContent('Offline');
    await user.click(within(list).getByTestId(`choose-${ID(11)}`));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(localStorage.getItem(`guildwise-integrations-last-${ID(1)}`)).toBe(ID(11));
  });

  it('goes straight to the only workstation, and a deep link goes to the last one used', async () => {
    server.chooser = [ws(10, 'Desk', true, 0)];
    const first = wrap(
      <Routes>
        <Route path="/integrations" element={<IntegrationsIndex />} />
        <Route path="/settings/computers/:id/integrations" element={<p>page</p>} />
      </Routes>,
      '/integrations',
    );
    expect(await screen.findByText('page')).toBeInTheDocument();
    first.unmount();
    server.chooser = [ws(10, 'Desk', true, 0), ws(11, 'Laptop', true, 0)];
    localStorage.setItem(`guildwise-integrations-last-${ID(1)}`, ID(11));
    wrap(
      <Routes>
        <Route path="/integrations" element={<IntegrationsIndex />} />
        <Route path="/settings/computers/:id/integrations" element={<p>page</p>} />
      </Routes>,
      '/integrations?focus=jira',
    );
    expect(await screen.findByText('page')).toBeInTheDocument();
  });

  it('?focus highlights the tile and connect=1 opens the dialog', async () => {
    page('?focus=jira&connect=1');
    const tile = await screen.findByTestId('tile-jira');
    expect(tile).toHaveAttribute('data-highlight', 'true');
    expect(await screen.findByTestId('connect-dialog-jira')).toBeInTheDocument();
  });

  const deskBase = {
    id: ID(500),
    kind: 'alert',
    subkind: 'claude_auth_expired',
    status: 'open',
    routedTo: 'manager',
    title: 'Claude login expired',
    body: 'x',
    doing: '',
    options: [],
    recommendation: null,
    blocking: false,
    pinned: false,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'system', agentId: null, agentName: null, role: null },
    card: null,
    projectId: null,
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: null,
    canAnswer: true,
    createdAt: NOW,
  } as unknown as DeskItemDto;

  it('Desk notices get "Sign in from the web": Claude on Settings > AI accounts, MCP on Integrations', () => {
    const a = wrap(<DeskItem item={{ ...deskBase, data: { workstationId: WS } } as never} />);
    expect(screen.getByTestId('desk-sign-in-web')).toHaveAttribute(
      'href',
      `/settings/ai?computer=${WS}&service=claude-code&connect=1`,
    );
    a.unmount();
    wrap(
      <DeskItem
        item={
          {
            ...deskBase,
            subkind: 'mcp_needs_sign_in',
            data: { workstationId: WS, key: `mcp_signin:${WS}:plugin_atlassian_atlassian` },
          } as never
        }
      />,
    );
    expect(screen.getByTestId('desk-sign-in-web').getAttribute('href')).toBe(
      `/settings/computers/${WS}/integrations?focus=mcp%3Aplugin_atlassian_atlassian&connect=1`,
    );
  });

  it('the notice for a project account points at that account on Settings > AI accounts', () => {
    wrap(
      <DeskItem
        item={
          {
            ...deskBase,
            subkind: 'claude_account_login',
            data: { workstationId: WS, key: `claude_account:${WS}:work` },
          } as never
        }
      />,
    );
    expect(screen.getByTestId('desk-sign-in-web').getAttribute('href')).toBe(
      `/settings/ai?computer=${WS}&service=claude-code%3Awork&connect=1`,
    );
  });

  it('McpServersPanel links a needs-sign-in server to its tile', async () => {
    server.workstations = [
      { id: WS, userId: ID(1), name: 'Desk', status: 'active', connected: true, runtimes: [], repos: [] },
    ];
    wrap(
      <McpServersPanel
        projectId={ID(2)}
        granted={['plugin_atlassian_atlassian']}
        canGrant={false}
        candidates={[
          {
            name: 'plugin_atlassian_atlassian',
            plugin: 'atlassian',
            server: 'atlassian',
            transport: 'http',
            host: null,
            tools: null,
            workstations: ['Desk'],
            needsSignIn: ['Desk'],
          },
        ]}
      />,
    );
    const link = await screen.findByTestId('mcp-sign-in-link-plugin_atlassian_atlassian');
    expect(link.getAttribute('href')).toBe(
      `/settings/computers/${WS}/integrations?focus=mcp%3Aplugin_atlassian_atlassian`,
    );
  });

  it('RepoProviderControl links the Connect to Settings > Code hosting and keeps the CLI line under "From a terminal"', async () => {
    const user = userEvent.setup();
    server.workstations = [
      {
        id: WS,
        userId: ID(1),
        name: 'Desk',
        status: 'active',
        connected: true,
        runtimes: [],
        repos: [],
        git: { connections: [], checkedAt: NOW },
        localAuthority: LOCAL,
      },
    ];
    wrap(
      <RepoProviderControl
        projectId={ID(2)}
        isOwner
        repo={
          {
            id: ID(50),
            projectId: ID(2),
            name: 'shop',
            remoteUrl: 'https://github.com/a/b',
            remoteUrlNormalized: 'github.com/a/b',
            workingBranch: 'main',
            removedAt: null,
            forge: 'github',
            forgeOverride: null,
          } as never
        }
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Connect' }));
    const link = await screen.findByTestId('connect-on-integrations-github');
    expect(link.getAttribute('href')).toBe(`/settings/code?computer=${WS}&service=github&connect=1`);
    expect(link).toHaveTextContent('Connect in Settings, Code hosting');
    await waitFor(() =>
      expect(screen.getByTestId('from-terminal-github')).toHaveTextContent(`${FULL} git-connect github`),
    );
    expect(
      within(screen.getByTestId('from-terminal-github')).getByRole('button', { name: 'Copy' }),
    ).toBeTruthy();
  });

  it('JiraStatusLine links to the Jira tile', () => {
    wrap(<JiraStatusLine w={{ id: WS, connected: true, jira: null } as never} />);
    expect(screen.getByTestId('jira-open-integrations').getAttribute('href')).toBe(
      `/settings/computers/${WS}/integrations?focus=jira&connect=1`,
    );
  });
});

describe('Waiting for the workstation: indicator, answer and time-out', () => {
  const posts = (end: string) => server.calls.filter((c) => c.method === 'POST' && c.url.endsWith(end));
  const passTimeOut = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS);
    });
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it('Test shows the indicator from the click, the result only once the request ended, Try again after the time-out', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    server.page = makePage({ integrations: [status({ kind: 'jira', account: 'Me' })] });
    page();
    const tile = await screen.findByTestId('tile-jira');
    await user.click(within(tile).getByRole('button', { name: 'Test' }));
    const wait = within(tile).getByTestId('tile-action-status');
    expect(wait).toHaveAttribute('role', 'status');
    expect(wait).toHaveTextContent(/Testing with/);
    expect(within(wait).getByTestId('checking-indicator')).toBeInTheDocument();
    await waitFor(() => expect(posts('/integrations/test')).toHaveLength(1));
    expect(within(tile).getByRole('button', { name: 'Test' })).toBeDisabled();
    expect(within(tile).queryByTestId('tile-action-result')).toBeNull();

    await passTimeOut();
    expect(wait).toHaveTextContent('Desk has not answered yet.');
    expect(within(tile).queryByTestId('tile-action-result')).toBeNull();
    await user.click(within(wait).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/integrations/test')).toHaveLength(2));
    expect(wait).toHaveTextContent(/Testing with/);

    server.requests.set(
      ID(901),
      req(ID(901), { op: 'test', state: 'done', status: status({ kind: 'jira' }) }),
    );
    expect(await within(tile).findByTestId('tile-action-result', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(wait).toHaveAttribute('data-phase', 'idle');
  });

  it('a token connect the workstation does not answer says so; Try again brings back the empty form', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    page();
    const tile = await screen.findByTestId('tile-jira');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByTestId('connect-dialog-jira');
    await user.type(within(dialog).getByLabelText('Jira base URL'), 'https://acme.atlassian.net');
    await user.type(within(dialog).getByLabelText(/Atlassian e-mail address/), 'me@acme.com');
    await user.type(within(dialog).getByLabelText('API token'), 'tok');
    await user.click(within(dialog).getByRole('button', { name: 'Connect' }));
    const wait = within(dialog).getByTestId('connect-wait-status');
    await waitFor(() => expect(wait).toHaveTextContent(/Checking with Jira/));
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeDisabled();
    expect(within(dialog).queryByTestId('connect-result')).toBeNull();

    await passTimeOut();
    expect(wait).toHaveTextContent('Desk has not answered yet.');
    await user.click(within(wait).getByRole('button', { name: 'Try again' }));
    expect(within(dialog).getByLabelText('API token')).toHaveValue('');
    expect(within(dialog).getByLabelText('API token')).toBeEnabled();
    expect(wait).toHaveAttribute('data-phase', 'idle');
  });

  it('a sign-in stuck while the workstation prepares it times out; Try again cancels it, then begins a new one', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    page();
    const tile = await screen.findByTestId('tile-github:github.com');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    const dialog = await screen.findByTestId('connect-dialog-github');
    await user.click(within(dialog).getByRole('button', { name: 'Start sign-in' }));
    const wait = await screen.findByTestId('sign-in-wait-status');
    expect(wait).toHaveTextContent('Preparing the sign-in on Desk…');
    expect(within(wait).getByTestId('checking-indicator')).toBeInTheDocument();

    await passTimeOut();
    expect(wait).toHaveTextContent('Desk has not answered yet.');
    await user.click(within(wait).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/integrations/sessions')).toHaveLength(2));
    const cancelAt = server.calls.findIndex((c) => c.url.endsWith(`/sessions/${ID(900)}/cancel`));
    const secondAt = server.calls.findLastIndex((c) => c.url.endsWith('/integrations/sessions'));
    expect(cancelAt).toBeGreaterThan(-1);
    expect(cancelAt).toBeLessThan(secondAt);
  });

  it('while the person signs in on the provider page there is no time-out', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    page();
    const tile = await screen.findByTestId('tile-github:github.com');
    await user.click(within(tile).getByRole('button', { name: 'Connect' }));
    await user.click(
      within(await screen.findByTestId('connect-dialog-github')).getByRole('button', {
        name: 'Start sign-in',
      }),
    );
    server.requests.set(
      ID(900),
      req(ID(900), {
        op: 'session',
        kind: 'github',
        state: 'awaiting_user',
        prompt: {
          url: 'https://github.com/login/device',
          urlHost: 'github.com',
          userCode: 'ABCD-1234',
          inputKind: 'none',
        },
      }),
    );
    await screen.findByTestId('session-code', {}, { timeout: 4000 });
    await passTimeOut();
    const wait = screen.getByTestId('sign-in-wait-status');
    expect(wait).toHaveAttribute('data-phase', 'idle');
    expect(wait).not.toHaveTextContent('has not answered');
  });
});
