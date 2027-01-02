import { BUILTIN_ROLES } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HireDialog } from '../components/agents/HireDialog.tsx';
import { HirePackDialog } from '../components/capabilities/HirePackDialog.tsx';
import { CrewHireDialog } from '../components/crew/CrewHireDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { fakeAiCapacity } from './ai-capacity-fake.ts';

/**
 * The hire dialogs on every code runtime: the architect and the writer (path-limited edit) can be placed on each of them, and
 * the sandbox warning a dialog shows follows the runtime the agent will run on.
 */

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = ID(1);
const WS = ID(10);
const PROJ = ID(70);
const PACK = ID(80);
const RUNTIMES = ['claude-code', 'codex', 'gemini', 'opencode'] as const;
type Runtime = (typeof RUNTIMES)[number];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const runtimeInfo = (id: Runtime, unsandboxed: boolean) => ({
  id,
  version: '1',
  available: true,
  capabilities: ['shell', 'edit'],
  sandbox: unsandboxed ? 'unsandboxed' : 'enforced',
  ...(unsandboxed ? { sandboxReason: `${id} has no private space here` } : {}),
  // opencode lists no built-in models: the workstation reports them
  ...(id === 'opencode' ? { models: [{ id: 'acme/coder', label: 'Acme Coder' }] } : {}),
  ...(id === 'claude-code'
    ? {
        accounts: [
          {
            key: 'main',
            main: true,
            source: 'default',
            email: 'a@x.test',
            plan: 'claude_max',
            login: 'ok',
            usage: 'ok',
          },
        ],
      }
    : {}),
});

/** One workstation with all four runtimes; `unsandboxed` lists the ones without an OS sandbox. */
const station = (unsandboxed: Runtime[]) => ({
  id: WS,
  userId: USER,
  name: 'Desk',
  platform: 'linux',
  hostname: 'h',
  runnerVersion: '1',
  status: 'active',
  connected: true,
  mode: 'full',
  officeReason: null,
  lastSeenAt: null,
  runtimes: RUNTIMES.map((r) => runtimeInfo(r, unsandboxed.includes(r))),
  repos: [],
  pairedAt: new Date(0).toISOString(),
  shifts: { running: 0, limit: null },
});

const roles = ['architect', 'writer'].map((k) => BUILTIN_ROLES.find((r) => r.key === k));

let stations: unknown[] = [];
const fetchMock = vi.fn();
const posts = (part: string) =>
  fetchMock.mock.calls
    .filter(([u, i]) => (i as RequestInit)?.method === 'POST' && String(u).includes(part))
    .map(([, i]) => JSON.parse(String((i as RequestInit).body ?? '{}')));

beforeEach(() => {
  stations = [station([])];
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === '/api/agents' && method === 'POST') return json({ id: ID(90) }, 201);
    if (path === '/api/crews/hire' && method === 'POST')
      return json({ crewId: 'product', workstationId: WS, agents: [] }, 201);
    if (path === `/api/packs/${PACK}/hire` && method === 'POST') return json({ requestId: 'r1' }, 202);
    if (path === '/api/pack-hires/r1') return json({ status: 'done', agents: [{ id: ID(91) }] });
    if (path === `/api/packs/${PACK}/agents/hire` && method === 'POST')
      return json({ agents: [{ id: ID(92), key: 'arch', kind: 'persona', skills: [] }] }, 201);
    if (path === '/api/packs')
      return json({
        packs: [
          {
            id: PACK,
            name: 'sample',
            trusted: true,
            visibility: 'org',
            holders: [{ workstationId: WS, assignment: 'accepted' }],
          },
        ],
        workstationsOnline: 1,
        readableNow: true,
      });
    if (path === `/api/packs/${PACK}/team`)
      return json({
        packId: PACK,
        packName: 'sample',
        trusted: true,
        seats: roles.map((r) => ({ key: r?.key, name: r?.name })),
        agents: [
          {
            key: 'arch',
            kind: 'persona',
            name: 'Arch',
            description: 'Designs the change',
            icon: null,
            suggestedSeat: 'architect',
            skillRefs: [],
            defaultSkills: [],
            agentSkill: null,
            group: null,
            hiredAgentIds: [],
            marked: false,
          },
        ],
        skills: [],
        pendingPluginItems: 0,
        classification: { agents: [], playbooks: [] },
      });
    if (path === '/api/workstations') return json({ workstations: stations });
    if (path === '/api/ai-capacity') return json(fakeAiCapacity(stations as never));
    if (path === '/api/agents') return json({ agents: [] });
    if (path === '/api/agents/name-suggestions') return json({ names: ['Ada'] });
    if (path === '/api/roles') return json({ roles: roles.map((definition) => ({ definition })) });
    if (path === '/api/projects')
      return json({
        projects: [{ id: PROJ, key: 'APP', name: 'App', orgId: USER, orgName: null, myRole: 'owner' }],
      });
    if (path === `/api/packs/${PACK}/personas`)
      return json({
        packId: PACK,
        packName: 'sample',
        trusted: true,
        readableNow: true,
        personas: [
          {
            key: 'analyst',
            name: 'Mary, Analyst',
            description: 'Digs into the problem.',
            icon: 'M',
            declaredTools: ['read'],
            permissions: {
              allowedTools: ['read'],
              deniedShellPatterns: [],
              writableGlobs: [],
              mayCommit: false,
              browser: false,
              riskTiers: ['small', 'large'],
              readOrgRepos: false,
              repoIds: null,
            },
            withheld: [],
            provenanceLabel: 'sample · analyst · v1',
            roleKey: 'sample-analyst',
            role: null,
            hiredAgentIds: [],
          },
        ],
      });
    if (path === '/api/auth/me' || path === '/api/me')
      return json({
        user: { id: USER, email: 'o@x.test', displayName: 'Olga', kind: 'user' },
        account: { kind: 'user' },
        isAdmin: true,
        orgs: [{ id: USER, name: 'Olga org', role: 'owner', status: 'active' }],
        activeOrg: { id: USER, name: 'Olga org', role: 'owner', status: 'active', features: {}, banners: [] },
        guestIn: [],
        guestProjectIds: [],
        visibleProjectIds: [],
        features: { mockUi: false },
      });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('HireDialog on every runtime', () => {
  for (const roleKey of ['architect', 'writer'])
    it.each(RUNTIMES)(
      `${roleKey} on %s: placeable (path-limited edit), the warning follows the runtime`,
      async (rt) => {
        // only the chosen runtime is unsandboxed: the warning names it; the others never gate the hire
        stations = [station([rt])];
        const user = userEvent.setup();
        wrap(<HireDialog open onOpenChange={() => undefined} prefill={{ roleKey, projectId: PROJ }} />);
        const select = await screen.findByRole('combobox', { name: 'Runtime' });
        await waitFor(() => expect(within(select).getByRole('option', { name: rt })).toBeInTheDocument());
        await user.selectOptions(select, rt);
        expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
        const warning = await screen.findByTestId('hire-sandbox-warning');
        expect(warning).toHaveTextContent('Runs without a private space on Desk');
        // another runtime that has its sandbox: no warning
        const other = RUNTIMES.find((r) => r !== rt) as Runtime;
        await user.selectOptions(select, other);
        expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
        expect(screen.queryByTestId('hire-sandbox-warning')).toBeNull();
        // back on the unsandboxed one: the hire needs the confirmation and carries the runtime
        await user.selectOptions(select, rt);
        await user.type(screen.getByLabelText('Name'), 'Ada');
        await user.click(screen.getByRole('checkbox', { name: /runs without a private space on Desk/ }));
        await user.click(screen.getByRole('button', { name: 'Hire' }));
        await waitFor(() => expect(posts('/api/agents')).toHaveLength(1));
        expect(posts('/api/agents')[0]).toMatchObject({ roleKey, runtime: rt, acknowledgeUnsandboxed: true });
      },
    );

  it.each(RUNTIMES)('%s with its sandbox: no warning, no runtime problem for the architect', async (rt) => {
    stations = [station([])];
    const user = userEvent.setup();
    wrap(
      <HireDialog open onOpenChange={() => undefined} prefill={{ roleKey: 'architect', projectId: PROJ }} />,
    );
    const select = await screen.findByRole('combobox', { name: 'Runtime' });
    await waitFor(() => expect(within(select).getByRole('option', { name: rt })).toBeInTheDocument());
    await user.selectOptions(select, rt);
    expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
    expect(screen.queryByTestId('hire-sandbox-warning')).toBeNull();
  });
});

describe('HireDialog, from a pack, on every runtime', () => {
  const openPackTab = async (user: ReturnType<typeof userEvent.setup>) => {
    wrap(<HireDialog open onOpenChange={() => undefined} />);
    await user.click(await screen.findByRole('button', { name: 'From a pack' }));
    const form = await screen.findByTestId('hire-from-pack-form');
    await waitFor(() => expect(within(form).getByLabelText('Pack agent')).toHaveValue('arch'));
    // the pack agent sits on the architect seat: path-limited edit
    expect(within(form).getByLabelText('Seat')).toHaveValue('architect');
    const select = within(form).getByRole('combobox', { name: 'Runtime' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'opencode' })).toBeInTheDocument());
    return { form, select };
  };

  it.each(RUNTIMES)(
    'only %s unsandboxed: the warning follows the chosen runtime, the hire carries the confirmation',
    async (rt) => {
      stations = [station([rt])];
      const user = userEvent.setup();
      const { form, select } = await openPackTab(user);
      // another runtime that has its sandbox: no warning
      const other = RUNTIMES.find((r) => r !== rt) as Runtime;
      await user.selectOptions(select, other);
      expect(screen.queryByTestId('pack-hire-sandbox-warning')).toBeNull();
      // the unsandboxed one: the warning names the workstation
      await user.selectOptions(select, rt);
      const warning = await screen.findByTestId('pack-hire-sandbox-warning');
      expect(warning).toHaveTextContent('Runs without a private space on Desk');
      // without the confirmation the hire is held back
      await user.click(within(form).getByRole('button', { name: 'Hire' }));
      expect(await within(form).findByText(/Confirm that you accept hiring/)).toBeInTheDocument();
      expect(posts('/agents/hire')).toHaveLength(0);
      await user.click(within(form).getByRole('checkbox', { name: /runs without a private space on Desk/ }));
      await user.click(within(form).getByRole('button', { name: 'Hire' }));
      await waitFor(() => expect(posts(`/api/packs/${PACK}/agents/hire`)).toHaveLength(1));
      expect(posts(`/api/packs/${PACK}/agents/hire`)[0]).toMatchObject({
        workstationId: WS,
        runtime: rt,
        acknowledgeUnsandboxed: true,
        items: [{ key: 'arch', seat: 'architect', count: 1 }],
      });
    },
  );

  it.each(RUNTIMES)('%s with its sandbox: no warning, no confirmation on the hire', async (rt) => {
    stations = [station([])];
    const user = userEvent.setup();
    const { form, select } = await openPackTab(user);
    await user.selectOptions(select, rt);
    expect(screen.queryByTestId('pack-hire-sandbox-warning')).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Hire' }));
    await waitFor(() => expect(posts(`/api/packs/${PACK}/agents/hire`)).toHaveLength(1));
    const body = posts(`/api/packs/${PACK}/agents/hire`)[0];
    expect(body).toMatchObject({ runtime: rt, items: [{ key: 'arch', seat: 'architect' }] });
    expect(body).not.toHaveProperty('acknowledgeUnsandboxed');
  });
});

describe('CrewHireDialog on every runtime', () => {
  it.each(RUNTIMES)(
    'only %s unsandboxed: the warning shows only when that is Claude Code (crews hire on it)',
    async (rt) => {
      stations = [station([rt])];
      wrap(<CrewHireDialog open onOpenChange={() => undefined} />);
      await screen.findByTestId('crew-option-full');
      if (rt === 'claude-code') expect(await screen.findByTestId('crew-sandbox-warning')).toBeInTheDocument();
      else {
        await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toBeInTheDocument());
        expect(screen.queryByTestId('crew-sandbox-warning')).toBeNull();
      }
    },
  );
});

describe('HirePackDialog on every runtime', () => {
  const HIRE = `/api/packs/${PACK}/hire`;
  const openPicked = async (user: ReturnType<typeof userEvent.setup>) => {
    wrap(<HirePackDialog packId={PACK} packName="sample" onClose={() => undefined} />);
    await user.click(await screen.findByRole('checkbox', { name: 'Hire Mary, Analyst' }));
    return screen.findByRole('combobox', { name: 'Model' });
  };
  const optionOf = (select: HTMLElement, rt: string) =>
    waitFor(() => {
      const o = within(select)
        .getAllByRole<HTMLOptionElement>('option')
        .find((x) => x.value.startsWith(`${rt}/`));
      expect(o).toBeDefined();
      return (o as HTMLOptionElement).value;
    });

  it.each(RUNTIMES)(
    '%s unsandboxed and picked: the warning shows, the hire waits for the confirmation and then sends it',
    async (rt) => {
      stations = [station([rt])];
      const user = userEvent.setup();
      const select = await openPicked(user);
      const value = await optionOf(select, rt);
      await user.selectOptions(select, value);
      expect(await screen.findByTestId('persona-hire-sandbox-warning')).toBeInTheDocument();
      expect(screen.getByTestId('confirm-hire')).toBeDisabled();
      await user.click(within(screen.getByTestId('persona-hire-unsandboxed')).getByRole('checkbox'));
      expect(screen.getByTestId('confirm-hire')).toBeEnabled();
      await user.click(screen.getByTestId('confirm-hire'));
      await waitFor(() => expect(posts(HIRE)).toHaveLength(1));
      expect(posts(HIRE)[0]).toMatchObject({
        items: [{ key: 'analyst', name: 'Mary, Analyst' }],
        workstationId: WS,
        runtime: rt,
        model: value.slice(rt.length + 1),
        acknowledgeUnsandboxed: true,
      });
    },
  );

  it('switching to another unsandboxed runtime and back clears the confirmation', async () => {
    stations = [station(['codex', 'gemini'])];
    const user = userEvent.setup();
    const select = await openPicked(user);
    await user.selectOptions(select, await optionOf(select, 'codex'));
    await user.click(within(await screen.findByTestId('persona-hire-unsandboxed')).getByRole('checkbox'));
    expect(screen.getByTestId('confirm-hire')).toBeEnabled();
    await user.selectOptions(select, await optionOf(select, 'gemini'));
    expect(within(screen.getByTestId('persona-hire-unsandboxed')).getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByTestId('confirm-hire')).toBeDisabled();
    await user.click(within(screen.getByTestId('persona-hire-unsandboxed')).getByRole('checkbox'));
    await user.selectOptions(select, await optionOf(select, 'codex'));
    expect(within(screen.getByTestId('persona-hire-unsandboxed')).getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByTestId('confirm-hire')).toBeDisabled();
  });

  it.each(RUNTIMES)('%s with its sandbox: no warning, hires without a confirmation', async (rt) => {
    stations = [station([])];
    const user = userEvent.setup();
    const select = await openPicked(user);
    await user.selectOptions(select, await optionOf(select, rt));
    expect(document.querySelector('[data-testid$="sandbox-warning"]')).toBeNull();
    await user.click(screen.getByTestId('confirm-hire'));
    await waitFor(() => expect(posts(HIRE)).toHaveLength(1));
    expect(posts(HIRE)[0]).toMatchObject({ runtime: rt });
    expect(posts(HIRE)[0]).not.toHaveProperty('acknowledgeUnsandboxed');
  });

  it("no model picked: the role's default runtime (Claude Code) is checked", async () => {
    stations = [station(['claude-code'])];
    const user = userEvent.setup();
    await openPicked(user);
    expect(await screen.findByTestId('persona-hire-sandbox-warning')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-hire')).toBeDisabled();
    await user.click(within(screen.getByTestId('persona-hire-unsandboxed')).getByRole('checkbox'));
    await user.click(screen.getByTestId('confirm-hire'));
    await waitFor(() => expect(posts(HIRE)).toHaveLength(1));
    expect(posts(HIRE)[0]).toMatchObject({ acknowledgeUnsandboxed: true });
  });
});

describe('write limit (path-limited edit) in the hire dialogs', () => {
  /** The workstation with the given runtimes reporting their write limit. */
  const withWriteLimit = (
    limits: Partial<Record<Runtime, 'proven' | 'not_working' | 'unknown' | undefined>>,
  ) => {
    const s = station([]);
    return {
      ...s,
      runtimes: s.runtimes.map((r) => {
        const state = limits[r.id as Runtime];
        return state
          ? {
              ...r,
              writeLimit: state,
              ...(state === 'not_working'
                ? { writeLimitReason: 'path-limited edit cannot be enforced here: test' }
                : {}),
            }
          : r;
      }),
    };
  };
  const openHire = async (roleKey: string, rt: Runtime) => {
    const user = userEvent.setup();
    wrap(<HireDialog open onOpenChange={() => undefined} prefill={{ roleKey, projectId: PROJ }} />);
    const select = await screen.findByRole('combobox', { name: 'Runtime' });
    // a runtime with no working write limit is a disabled option: it cannot be picked, only already selected
    await waitFor(() =>
      expect(within(select).getByRole('option', { name: new RegExp(`^${rt}`) })).toBeInTheDocument(),
    );
    const option = within(select).getByRole('option', { name: new RegExp(`^${rt}`) });
    if (!(option as HTMLOptionElement).disabled) await user.selectOptions(select, rt);
    return user;
  };

  for (const roleKey of ['architect', 'writer'])
    it(`${roleKey} on a runtime with no working write limit: reason shown, hire blocked`, async () => {
      stations = [withWriteLimit({ 'claude-code': 'not_working' })];
      const user = await openHire(roleKey, 'claude-code');
      expect(await screen.findByTestId('hire-write-limit-problem')).toHaveTextContent(
        'path-limited edit cannot be enforced here',
      );
      const hireButton = screen.getByRole('button', { name: 'Hire' });
      expect(hireButton).toBeDisabled();
      await user.click(hireButton);
      expect(posts('/api/agents')).toHaveLength(0);
      // the runtime option itself is disabled, with the reason as its tooltip
      const option = screen.getByRole('option', { name: /claude-code \(no write limit here\)/ });
      expect(option).toBeDisabled();
      expect(option).toHaveAttribute('title', expect.stringContaining('cannot be enforced here'));
    });

  for (const roleKey of ['architect', 'writer'])
    it.each(RUNTIMES)(
      `${roleKey}: %s with no working write limit cannot be picked, the other runtimes can`,
      async (rt) => {
        stations = [withWriteLimit({ [rt]: 'not_working' })];
        await openHire(roleKey, rt);
        const select = screen.getByRole('combobox', { name: 'Runtime' });
        const option = within(select).getByRole('option', { name: `${rt} (no write limit here)` });
        expect(option).toBeDisabled();
        expect(option).toHaveAttribute('title', expect.stringContaining('cannot be enforced here'));
        for (const other of RUNTIMES.filter((r) => r !== rt))
          expect(within(select).getByRole('option', { name: other })).toBeEnabled();
      },
    );

  it('the same computer takes a builder, and the architect on a runtime that proved it', async () => {
    stations = [withWriteLimit({ codex: 'not_working', gemini: 'proven' })];
    roles.push(BUILTIN_ROLES.find((r) => r.key === 'builder'));
    try {
      await openHire('builder', 'codex');
      expect(screen.queryByTestId('hire-write-limit-problem')).toBeNull();
      expect(screen.getByRole('button', { name: 'Hire' })).toBeEnabled();
    } finally {
      roles.pop();
    }
  });

  it('an architect on a computer that has not reported: a note, and the hire is not blocked', async () => {
    stations = [station([])];
    await openHire('architect', 'gemini');
    expect(await screen.findByTestId('hire-write-limit-unknown')).toBeInTheDocument();
    expect(screen.queryByTestId('hire-write-limit-problem')).toBeNull();
    expect(screen.getByRole('button', { name: 'Hire' })).toBeEnabled();
  });

  it('the crew (it includes an architect) is blocked on a computer whose Claude Code write limit is not working', async () => {
    stations = [withWriteLimit({ 'claude-code': 'not_working' })];
    wrap(<CrewHireDialog open onOpenChange={() => undefined} />);
    expect(await screen.findByTestId('crew-write-limit-problem')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^hire/i })).toBeDisabled();
  });
});
