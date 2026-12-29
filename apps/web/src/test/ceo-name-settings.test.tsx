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
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { UserBubble } from '../components/chat/AgentTurn.tsx';
import { waitBadge } from '../components/DependenciesPanel.tsx';
import { DesignApprovalHistory } from '../components/DesignGatePanel.tsx';
import { HomeEmpty } from '../components/home/sections.tsx';
import { Breadcrumbs, crumbsFor } from '../components/shell/Breadcrumbs.tsx';
import { SidebarBody } from '../components/shell/Sidebar.tsx';
import { AdaSuggestion } from '../components/team/AdaSuggestion.tsx';
import { activityOf } from '../components/team/activity.ts';
import { ToastProvider } from '../components/ui.tsx';
import { memoryKindLabel, memorySourceLabel } from '../lib/ceo.ts';
import { triageBadge } from '../pages/Backlog.tsx';
import { approvalLineWithName } from '../pages/ConsultationDetail.tsx';
import { AdaRecommends, RecommendedLine } from '../pages/Desk.tsx';
import { ApprovalBadge, DocumentProvenance } from '../pages/Documents.tsx';
import { failureWords } from '../pages/new-project/words.ts';
import { SetupInvolvement } from '../pages/SetupInvolvement.tsx';
import { SettingsAda } from '../pages/settings/SettingsAda.tsx';
import { SettingsLayout } from '../pages/settings/SettingsLayout.tsx';
import { deskItem, jsonRes, meFor } from './ceo-fixtures.tsx';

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
