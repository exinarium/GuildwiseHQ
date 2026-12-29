import {
  type CeoPolicy,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  type DeskItemDto,
  involvementPreset,
  ORG_TERMS,
  type SetupHubStep,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { ApprovalDeskItem } from '../components/ApprovalDeskItem.tsx';
import { AuthorityTab } from '../components/ceo/AuthorityTab.tsx';
import { UserBubble } from '../components/chat/AgentTurn.tsx';
import { waitBadge } from '../components/DependenciesPanel.tsx';
import { DesignApprovalHistory } from '../components/DesignGatePanel.tsx';
import { HomeEmpty } from '../components/home/sections.tsx';
import { CommandPalette } from '../components/palette/CommandPalette.tsx';
import { QaDeskItem } from '../components/QaDeskItem.tsx';
import { Breadcrumbs, crumbsFor } from '../components/shell/Breadcrumbs.tsx';
import { MobileTabBar } from '../components/shell/MobileTabBar.tsx';
import { SidebarBody } from '../components/shell/Sidebar.tsx';
import { AdaSuggestion } from '../components/team/AdaSuggestion.tsx';
import { activityOf } from '../components/team/activity.ts';
import { ToastProvider } from '../components/ui.tsx';
import { memoryKindLabel, memorySourceLabel } from '../lib/ceo.ts';
import { triageBadge } from '../pages/Backlog.tsx';
import { approvalLineWithName } from '../pages/ConsultationDetail.tsx';
import { AdaRecommends, RecommendedLine, ToolDeskItem } from '../pages/Desk.tsx';
import { ApprovalBadge, DocumentProvenance } from '../pages/Documents.tsx';
import { failureWords } from '../pages/new-project/words.ts';
import { SetupInvolvement } from '../pages/SetupInvolvement.tsx';
import { SettingsAda } from '../pages/settings/SettingsAda.tsx';
import { SettingsLayout } from '../pages/settings/SettingsLayout.tsx';
import { ceoStatus, deskItem, jsonRes, meFor } from './ceo-fixtures.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Role = 'owner' | 'admin' | 'member';

const meWith = (ceoName: string | null, role: Role = 'owner') => {
  const me = meFor(role);
  return { ...me, activeOrg: { ...me.activeOrg, ceoName } };
};

const policy = (): CeoPolicy => ({
  ...clonePolicy(DEFAULT_CEO_POLICY),
  involvement: involvementPreset('check_ins'),
});

const involvementStep = (over: Partial<SetupHubStep> = {}): SetupHubStep => ({
  id: 'involvement',
  optional: true,
  state: 'todo',
  reason: null,
  actionable: true,
  link: '/start/involvement',
  values: {},
  ...over,
});

/** Serves the CEO policy and the setup hub; `/api/auth/me` never answers, so only the seeded name is used. */
function stubFetch(step: SetupHubStep = involvementStep()) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const u = String(url);
      if (u === '/api/auth/me') return new Promise(() => {});
      if (u.startsWith('/api/ceo/policy'))
        return Promise.resolve(jsonRes({ policy: policy(), defaults: DEFAULT_CEO_POLICY, canEdit: true }));
      if (u.startsWith('/api/setup-checklist'))
        return Promise.resolve(
          jsonRes({
            steps: [],
            doneCount: 0,
            complete: false,
            dismissed: false,
            hub: {
              steps: [step],
              doneCount: 0,
              requiredCount: 0,
              allRequiredDone: true,
              resumeAt: null,
              landOnStart: false,
            },
          }),
        );
      return Promise.resolve(jsonRes({}));
    }),
  );
}

/** Renders `ui` at `path`; `me` seeds the signed-in person (undefined: it is still loading). */
function renderAt(path: string, ui: ReactNode, me?: unknown, route = path) {
  stubFetch();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (me !== undefined) qc.setQueryData(meKey, me);
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={route} element={ui} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const ADA = /\bAda\b/;

const renderSettings = (me?: unknown) =>
  renderAt(
    '/settings',
    <Routes>
      <Route element={<SettingsLayout />}>
        <Route index element={<p>overview</p>} />
      </Route>
    </Routes>,
    me,
    '/settings/*',
  );

describe('Settings menu: the CEO entry', () => {
  it("reads the CEO's configured name on the computer and on the phone, and links to /settings/ada", () => {
    renderSettings(meWith('Morgana'));
    for (const name of ['Settings sections', 'Settings sections on a phone']) {
      const nav = screen.getByRole('navigation', { name });
      const link = within(nav).getByRole('link', { name: 'Morgana' });
      expect(link).toHaveAttribute('href', '/settings/ada');
      expect(within(nav).queryByRole('link', { name: 'Ada' })).toBeNull();
    }
  });

  it('reads Ada without a CEO name, with a blank name, and while the name loads', () => {
    for (const me of [meWith(null), meWith('   '), undefined]) {
      renderSettings(me);
      const nav = screen.getByRole('navigation', { name: 'Settings sections on a phone' });
      expect(within(nav).getByRole('link', { name: 'Ada' })).toHaveAttribute('href', '/settings/ada');
      for (const link of within(nav).getAllByRole('link')) expect(link.textContent?.trim()).not.toBe('');
      cleanup();
    }
  });
});

describe('Breadcrumb on /settings/ada', () => {
  it('names the CEO when a name is given, and stays Ada without one', () => {
    expect(crumbsFor('/settings/ada', '', [], undefined, ORG_TERMS.dev, 'Morgana').at(-1)?.label).toBe(
      'Morgana',
    );
    expect(crumbsFor('/settings/ada', '', []).at(-1)?.label).toBe('Ada');
  });

  it('shows the configured name, or Ada', () => {
    renderAt('/settings/ada', <Breadcrumbs projects={[]} />, meWith('Morgana'));
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('SettingsMorgana');
    cleanup();
    renderAt('/settings/ada', <Breadcrumbs projects={[]} />, meWith(null));
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('SettingsAda');
  });
});

describe('The CEO settings page', () => {
  it('names the CEO in the title and every text, never Ada', async () => {
    renderAt('/settings/ada', <SettingsAda />, meWith('Morgana'));
    await screen.findByTestId('involvement-tab');
    expect(screen.getByRole('heading', { name: 'Morgana' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Morgana decides' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'See what Morgana did' })).toBeInTheDocument();
    const page = screen.getByTestId('settings-ada');
    expect(page).toHaveTextContent('What Morgana does on her own');
    expect(page.textContent).not.toMatch(ADA);

    // The level sheet names the CEO too.
    fireEvent.click(screen.getByRole('radio', { name: /^Hands-off/ }));
    const sheet = await screen.findByTestId('level-change-sheet');
    expect(sheet.textContent).toMatch(/Morgana/);
    expect(sheet.textContent).not.toMatch(ADA);
  });

  it('asks before handing a decision over, in the CEO name', async () => {
    renderAt('/settings/ada', <SettingsAda />, meWith('Morgana'));
    await screen.findByTestId('involvement-tab');
    const row = screen.getByTestId('involvement-kind-design_approval');
    fireEvent.click(within(row).getByRole('button', { name: 'Morgana decides' }));
    expect(
      await screen.findByRole('heading', { name: 'Let Morgana decide this on her own?' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Let Morgana decide' })).toBeInTheDocument();
  });

  it('names the CEO for a member', () => {
    renderAt('/settings/ada', <SettingsAda />, meWith('Morgana', 'member'));
    expect(screen.getByText("Morgana's settings are for owners and admins")).toBeInTheDocument();
    expect(screen.getByTestId('settings-ada').textContent).not.toMatch(ADA);
  });

  it('says Ada without a name', async () => {
    renderAt('/settings/ada', <SettingsAda />, meWith(null));
    await screen.findByTestId('involvement-tab');
    expect(screen.getByRole('heading', { name: 'Ada' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See what Ada did' })).toBeInTheDocument();
  });
});

describe('The involvement setup page', () => {
  it('names the CEO in every text, never Ada', async () => {
    renderAt('/start/involvement', <SetupInvolvement />, meWith('Morgana'));
    const page = await screen.findByTestId('setup-involvement');
    expect(page).toHaveTextContent('Settings > Morgana');
    fireEvent.click(screen.getByRole('button', { name: /^Change/ }));
    expect(screen.getAllByRole('button', { name: /: Morgana$/ }).length).toBeGreaterThan(0);
    expect(page.textContent).not.toMatch(ADA);
  });

  it('says Ada without a name', async () => {
    renderAt('/start/involvement', <SetupInvolvement />, meWith(null));
    expect(await screen.findByTestId('setup-involvement')).toHaveTextContent('Settings > Ada');
  });
});

describe('Other places that name the CEO', () => {
  const sidebar = (
    <SidebarBody
      sections={[]}
      footer={[]}
      counts={{ open: 0, blocking: 0 }}
      project={null}
      user={{ name: 'Pieter', email: 'p@x.test', roleLabel: 'Owner' }}
      onSignOut={() => {}}
      onSearch={() => {}}
    />
  );

  it('the sidebar search asks the CEO by name', () => {
    renderAt('/', sidebar, meWith('Morgana'));
    expect(screen.getByRole('button', { name: 'Ask Morgana or search (Ctrl K)' })).toBeInTheDocument();
    cleanup();
    renderAt('/', sidebar, meWith(null));
    expect(screen.getByRole('button', { name: 'Ask Ada or search (Ctrl K)' })).toBeInTheDocument();
  });

  it('the Desk recommendation lines name the CEO', () => {
    const recommended = deskItem({
      decision: {
        choices: [{ id: 'yes', label: 'Approve' }],
        recommended: { choiceId: 'yes', by: 'ada', reason: 'Ada Lovelace wrote it.' },
      },
    } as unknown as Partial<DeskItemDto>);
    renderAt('/', <RecommendedLine item={recommended} />, meWith('Morgana'));
    const line = screen.getByTestId('desk-recommended');
    expect(line).toHaveTextContent('Morgana recommends: Approve.');
    // The reason is the asker's text and keeps its words.
    expect(line).toHaveTextContent('Ada Lovelace wrote it.');
  });

  it('the Desk says the CEO has no recommendation, by name', () => {
    renderAt('/', <AdaRecommends item={deskItem()} />, meWith('Morgana'));
    expect(screen.getByTestId('desk-no-recommendation').textContent).toMatch(
      /^Morgana has no recommendation/,
    );
  });

  it('the Backlog triage badge names the CEO, and says Ada without a name', () => {
    const t = { state: 'suggested', verdict: 'park' } as never;
    expect(triageBadge(t, 'Morgana')).toBe('Morgana suggests: parked');
    expect(triageBadge(t)).toBe('Ada suggests: parked');
  });

  it('a dependency decision waits for the CEO by name', () => {
    const w = { awaited: 'decision', rebuildFailed: false } as never;
    expect(waitBadge(w, 'Morgana')).toBe('Waits for Morgana');
    expect(waitBadge(w)).toBe('Waits for Ada');
  });

  it('the memory source and the decisions group name the CEO', () => {
    expect(memorySourceLabel('ceo_decision', 'Morgana')).toBe('decided by Morgana');
    expect(memoryKindLabel('decision', 'Morgana')).toBe("Morgana's decisions");
    expect(memorySourceLabel('ceo_decision')).toBe('decided by Ada');
  });

  it('the Team tile of an agent the CEO paused names the CEO', () => {
    const agent = {
      status: 'active',
      workstationState: 'online',
      pausedAt: '2026-12-01T00:00:00Z',
      pausedByCeo: true,
    };
    const input = { agent: agent as never, blockedOn: [], shift: undefined, now: new Date() };
    expect(activityOf({ ...input, ceoName: 'Morgana' }).text).toBe('Paused by Morgana');
    expect(activityOf(input).text).toBe('Paused by Ada');
  });

  it('the new-project failures name the CEO; the computer name keeps its words', () => {
    expect(failureWords('offline', 'Ada-laptop', null, 'Morgana').headline).toBe(
      'Morgana could not reach Ada-laptop.',
    );
    expect(failureWords('error', 'pc', null, 'Morgana').headline).toBe('Morgana could not draft the plan.');
    expect(failureWords('ada_paused', 'pc', null, 'Morgana').headline).toBe('Morgana is paused.');
    expect(failureWords('ada_paused', 'pc', null).headline).toBe('Ada is paused.');
  });

  it('a group approval names the CEO; a refusal reason keeps its words', () => {
    expect(
      approvalLineWithName("Asked for a group; waiting for Ada's approval until 1 Dec.", 'Morgana'),
    ).toBe("Asked for a group; waiting for Morgana's approval until 1 Dec.");
    expect(approvalLineWithName('Ada refused the group: Ada Lovelace says no', 'Morgana')).toBe(
      'Morgana refused the group: Ada Lovelace says no',
    );
    expect(
      approvalLineWithName('A late approval by Ada at 2 Dec was ignored (already decided).', 'Morgana'),
    ).toBe('A late approval by Ada at 2 Dec was ignored (already decided).');
  });

  it('the design approval says the CEO decides, by name', () => {
    const approval = {
      route: 'ada',
      state: 'pending',
      sendBacks: 0,
      limit: 2,
      decidedBy: null,
      lastSendBack: { role: 'ada', name: 'Morgana', reasons: ['too big'], at: '2026-12-01T00:00:00Z' },
    } as never;
    renderAt('/', <DesignApprovalHistory approval={approval} />, meWith('Morgana'));
    const history = screen.getByTestId('design-approval-history');
    expect(history).toHaveTextContent('Morgana decides the design.');
    expect(history).toHaveTextContent('(Morgana)');
    expect(history.textContent).not.toMatch(ADA);
  });

  it('the Team suggestion and its avatar name the CEO', () => {
    renderAt(
      '/',
      <AdaSuggestion
        face={undefined}
        loading={false}
        error={false}
        onRetry={() => {}}
        items={[]}
        projectNames={[]}
        testerNames={() => []}
        onHireTester={() => {}}
      />,
      meWith('Morgana'),
    );
    const panel = screen.getByTestId('ada-suggestion');
    expect(panel).toHaveTextContent('Morgana suggests: nobody else yet');
    expect(panel.textContent).not.toMatch(ADA);
  });

  it('the empty home and a chat message the CEO gave up on name the CEO', () => {
    renderAt('/', <HomeEmpty />, meWith('Morgana'));
    expect(screen.getByTestId('home-empty')).toHaveTextContent('Tell Morgana what you want to build.');
    cleanup();
    renderAt(
      '/',
      <ul>
        <UserBubble body="Ada, can you help?" failed />
      </ul>,
      meWith('Morgana'),
    );
    expect(screen.getByTestId('chat-message-failed')).toHaveTextContent('Not answered: Morgana gave up');
    // The person's own message keeps its words.
    expect(screen.getByText('Ada, can you help?')).toBeInTheDocument();
  });

  it('a document waiting for approval shows the CEO by name', () => {
    const doc = {
      approval: { state: 'awaiting' },
      ceoRecommendation: {
        verdict: 'approve',
        why: 'Ada Lovelace wrote it',
        confidence: 0.9,
        at: '2026-12-01T00:00:00Z',
        agentName: null,
      },
      ownerDecides: true,
      createdAt: '2026-12-01T00:00:00Z',
    } as never;
    renderAt('/', <ApprovalBadge doc={doc} />, meWith('Morgana'));
    expect(screen.getByTestId('document-ceo-chip')).toHaveTextContent('Morgana: approve');
    cleanup();
    renderAt('/', <DocumentProvenance doc={doc} />, meWith('Morgana'));
    expect(screen.getByTestId('document-ceo-recommendation')).toHaveTextContent(
      'Morgana recommends approving: Ada Lovelace wrote it',
    );
    expect(screen.getByTestId('document-owner-decides')).toHaveTextContent(
      "You took Morgana's decision back",
    );
  });
});

describe('More places that name the CEO', () => {
  const CARD = '0192f3a0-0000-7000-8000-0000000000c1';
  const CEO = '0192f3a0-0000-7000-8000-0000000000c2';

  /** Serves `routes` by prefix (first match wins) and the signed-in person; records every request. */
  function serve(routes: Array<[string, unknown]>, me: unknown = meWith('Morgana')) {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u === '/api/auth/me') return jsonRes(me);
        calls.push({
          method: init?.method ?? 'GET',
          url: u,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        const hit = routes.find(([prefix]) => u.startsWith(prefix));
        return jsonRes(hit ? hit[1] : {});
      }),
    );
    return calls;
  }

  function show(ui: ReactNode, me: unknown = meWith('Morgana'), path = '/') {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    qc.setQueryData(meKey, me);
    return render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  it('the phone tab and its working dot name the CEO', async () => {
    serve([
      [
        '/api/ceo/status',
        {
          hired: true,
          state: 'active',
          agent: { id: CEO, name: 'Morgana' },
          running: { since: '2026-12-01T00:00:00Z', purpose: 'chat' },
        },
      ],
      ['/api/chats', { chats: [] }],
    ]);
    show(
      <MobileTabBar
        counts={{ open: 0, blocking: 0 } as never}
        intake={{ to: '/cards/new', label: 'New' }}
        chatsOpen={false}
        onChats={() => {}}
      />,
    );
    const tab = await screen.findByTestId('tab-ada');
    expect(tab).toHaveTextContent('Morgana');
    expect(tab.textContent).not.toMatch(ADA);
    expect(await screen.findByTestId('tab-ada-working')).toHaveAccessibleName('Morgana is working');
  });

  it('the phone tab says Ada without a name', async () => {
    serve(
      [
        ['/api/ceo/status', { hired: true, state: 'active', agent: { id: CEO, name: 'Ada' } }],
        ['/api/chats', { chats: [] }],
      ],
      meWith(null),
    );
    show(
      <MobileTabBar
        counts={{ open: 0, blocking: 0 } as never}
        intake={{ to: '/cards/new', label: 'New' }}
        chatsOpen={false}
        onChats={() => {}}
      />,
      meWith(null),
    );
    expect(await screen.findByTestId('tab-ada')).toHaveTextContent('Ada');
  });

  it('the authority tab points to the CEO settings by name', async () => {
    serve([['/api/ceo/policy', { policy: policy(), defaults: DEFAULT_CEO_POLICY, canEdit: true }]]);
    show(<AuthorityTab status={ceoStatus()} />);
    const note = await screen.findByTestId('ceo-authority-involvement');
    expect(note).toHaveTextContent(
      'How much comes to you, and what Morgana decides for you, is set in Settings > Morgana.',
    );
    expect(within(note).getByRole('link', { name: 'Open Settings > Morgana' })).toHaveAttribute(
      'href',
      '/settings/ada',
    );
    expect(note.textContent).not.toMatch(ADA);
  });

  it('the command palette lists the CEO by name', async () => {
    serve([
      ['/api/agents', { agents: [] }],
      ['/api/desk', { items: [], counts: { open: 0, blocking: 0, urgent: 0 } }],
      ['/api/search', { cards: [] }],
    ]);
    show(
      <CommandPalette
        open
        onOpenChange={() => {}}
        ctx={{
          sections: [],
          footer: [],
          ada: { to: '/ceo-chat' },
          projects: [],
          projectKey: null,
          onChat: () => {},
          onHelp: () => {},
        }}
      />,
    );
    const palette = await screen.findByTestId('command-palette');
    expect(within(palette).getByRole('option', { name: 'Morgana' })).toBeInTheDocument();
    expect(within(palette).queryByRole('option', { name: 'Ada' })).toBeNull();
  });

  const sendBackItem = (subkind: string) =>
    ({
      id: 'd1',
      kind: 'approval',
      subkind,
      status: 'open',
      canAnswer: true,
      title: 'Check TOY-1',
      card: { id: CARD, ref: 'TOY-1' },
      ceo: { recommendation: { option: 'send_back', reason: 'Ada Lovelace finds the export empty' } },
    }) as unknown as DeskItemDto;

  it('going with the CEO on a test sends it back in the CEO name; the reason keeps its words', async () => {
    const calls = serve([]);
    show(<QaDeskItem item={sendBackItem('manual_qa')} />);
    fireEvent.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe(`/api/cards/${CARD}/qa/send-back`);
    expect(post?.body).toEqual({
      comment: 'Morgana recommended sending it back: Ada Lovelace finds the export empty',
    });
  });

  it('going with the CEO on an approval sends it back in the CEO name; the reason keeps its words', async () => {
    const calls = serve([]);
    show(<ApprovalDeskItem item={sendBackItem('approval_step')} />);
    fireEvent.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe(`/api/cards/${CARD}/approval/send-back`);
    expect(post?.body).toEqual({
      comment: 'Morgana recommended sending it back: Ada Lovelace finds the export empty',
    });
  });

  it('the send-back says Ada without a name', async () => {
    const calls = serve([], meWith(null));
    show(<QaDeskItem item={sendBackItem('manual_qa')} />, meWith(null));
    fireEvent.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      comment: 'Ada recommended sending it back: Ada Lovelace finds the export empty',
    });
  });

  it('a trusted-list tool is recommended by the CEO, by name', () => {
    serve([]);
    const tool = {
      id: 'd2',
      kind: 'tool',
      subkind: 'on_list',
      title: 'Install Node.js 22',
      body: '',
      status: 'open',
      canAnswer: true,
      data: { onList: true, needsPasskey: false },
    } as never;
    show(<ToolDeskItem item={tool} />);
    expect(screen.getByTestId('desk-tool-recommendation')).toHaveTextContent('Morgana recommends: approve');
  });
});
