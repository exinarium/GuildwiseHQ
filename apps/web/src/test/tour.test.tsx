import type { MeResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTourAt, setupKey, useSetupChecklist } from '../api/queries/setup.ts';
import { buildNav } from '../components/shell/nav-config.ts';
import { TOUR_RUNNING_KEY, TOUR_SETTLE_MS, TourProvider } from '../components/tour/Tour.tsx';
import { useTour } from '../components/tour/TourContext.tsx';
import { Dialog, ToastProvider } from '../components/ui.tsx';
import { type TourRole, tourSteps } from '../lib/tour.ts';
import { resetVideoManifest } from '../lib/video-manifest.ts';
import { Help } from '../pages/Help.tsx';
import { manifestOf } from './video-fixtures.ts';
import { markOld, withCurrentVideos } from './video-screens-helper.ts';

// the tour is tested with the getting-started video marked current (its first step); the hidden case has its own tests
withCurrentVideos();

/** The entries the shell renders (main menu and Settings) plus the health line, as AppShell passes them. */
const navIdsOf = (canManage: boolean) => [
  ...buildNav({ projectKey: 'P', hasResearch: true, hasEnvironments: true, canManage }).sections.flatMap(
    (x) => x.items.map((i) => i.id),
  ),
  'health',
  ...buildNav({ projectKey: 'P', canManage }).footer.map((i) => i.id),
];
const ALL_NAV = navIdsOf(true);
const MEMBER_NAV = navIdsOf(false);
const ids = (role: TourRole, nav: string[]) => tourSteps(role, new Set(nav)).map((s) => s.id);

describe('the tour steps', () => {
  it('Owner and Admin see every main menu entry, from Home to Settings, then the palette and Help', () => {
    const steps = ids('manager', ALL_NAV);
    expect(steps).toEqual([
      'video',
      'welcome',
      'home',
      'desk',
      'projects',
      'agents',
      'journeys',
      'forms',
      'health',
      'settings',
      'palette',
      'page-help',
      'help',
      'done',
    ]);
  });

  it('has no step about an Ask DevOps button, and every step points at an element the shell has', () => {
    const shell = new Set(['palette', 'page-help', 'user-menu']);
    const tours: Array<[TourRole, string[]]> = [
      ['manager', ALL_NAV],
      ['member', MEMBER_NAV],
      ['guest', MEMBER_NAV],
      ['platform', []],
    ];
    for (const [role, nav] of tours) {
      for (const s of tourSteps(role, new Set(nav))) {
        expect(s.id).not.toBe('ask-devops');
        expect(s.target).not.toBe('ask-devops');
        expect(`${s.title} ${s.body}`).not.toMatch(/Ask DevOps/i);
        if (!s.target) continue;
        const ok =
          shell.has(s.target) ||
          (s.target.startsWith('nav-') && nav.includes(s.target.slice(4))) ||
          (role === 'platform' && s.target.startsWith('platform-'));
        expect(ok, `${role}: ${s.id} -> ${s.target}`).toBe(true);
      }
    }
  });

  it('pages that left the main menu have no step of their own; the Help step points at the account menu that holds Help', () => {
    const steps = tourSteps('manager', new Set(ALL_NAV));
    for (const gone of ['board', 'workstations', 'releases', 'ledger', 'intake', 'ceo'])
      expect(steps.map((s) => s.id)).not.toContain(gone);
    expect(steps.find((s) => s.id === 'help')?.target).toBe('user-menu');
    expect(steps.filter((s) => s.target === 'nav-settings').map((s) => s.id)).toEqual(['settings']);
    expect(steps.find((s) => s.id === 'agents')?.title).toBe('Team');
    expect(steps.find((s) => s.id === 'forms')?.title).toBe('Apps & forms');
  });

  it('the first step of the Owner, Admin, Member and Guest tours is the training video; the platform tour has none', () => {
    for (const role of ['manager', 'member', 'guest'] as const) {
      const first = tourSteps(role, new Set(ALL_NAV))[0];
      expect(first).toMatchObject({ id: 'video', video: true, nextLabel: 'Next: take the tour' });
      expect(first?.title).toBe('Watch the 3-minute getting-started video');
    }
    expect(tourSteps('platform', new Set()).some((s) => s.video)).toBe(false);
  });

  it('a Member gets the same main menu steps, and no Intake, CEO, Costs or Vaults step', () => {
    const steps = ids('member', MEMBER_NAV);
    expect(steps).toContain('agents');
    expect(steps).toContain('health');
    for (const gone of ['intake', 'ceo', 'costs', 'vaults']) expect(steps).not.toContain(gone);
  });

  it('a Guest gets the short tour', () => {
    const steps = ids('guest', MEMBER_NAV);
    expect(steps).toEqual([
      'video',
      'welcome',
      'home',
      'desk',
      'projects',
      'health',
      'settings',
      'palette',
      'page-help',
      'help',
      'done',
    ]);
    expect(tourSteps('guest', new Set(MEMBER_NAV))[1]?.body).toMatch(/invited/);
  });

  it('a platform administrator gets the platform area, not the work sidebar', () => {
    const steps = tourSteps('platform', new Set());
    expect(steps.map((s) => s.id)).toEqual([
      'welcome',
      'platform-orgs',
      'platform-invitations',
      'platform-users',
      'platform-billing',
      'platform-support',
      'platform-blog',
      'platform-api-keys',
      'platform-runners',
      'platform-team',
      'platform-inbound',
      'platform-audit',
      'page-help',
      'platform-help',
      'done',
    ]);
    expect(steps.some((s) => s.target?.startsWith('nav-'))).toBe(false);
  });

  it('every sidebar entry of an Owner has a step, in sidebar order', () => {
    const sidebar = ALL_NAV.filter((n) => n !== 'help');
    const steps = ids('manager', ALL_NAV).filter((id) => sidebar.includes(id));
    expect(steps).toEqual(sidebar);
  });

  it('every nav step targets a sidebar entry that buildNav can produce', () => {
    const real = new Set([...ALL_NAV, ...MEMBER_NAV]);
    for (const role of ['manager', 'member', 'guest'] as const)
      for (const s of tourSteps(role, real))
        if (s.target?.startsWith('nav-')) expect(real.has(s.target.slice(4))).toBe(true);
  });

  it('every platform step targets an entry of the platform navigation', () => {
    const platformNav = [
      'orgs',
      'invitations',
      'users',
      'billing',
      'support',
      'blog',
      'api-keys',
      'runners',
      'team',
      'inbound',
      'audit',
    ];
    for (const s of tourSteps('platform', new Set()))
      if (s.target?.startsWith('platform-nav-')) expect(platformNav).toContain(s.target.slice(13));
  });

  it('never points at an area the user does not have', () => {
    const only = ids('manager', ['home', 'desk', 'settings']);
    expect(only).not.toContain('agents');
    expect(only).toContain('home');
  });

  it('every step has a title and text, and the health step names the Add a computer button', () => {
    for (const role of ['manager', 'member', 'guest', 'platform'] as const)
      for (const s of tourSteps(role, new Set(ALL_NAV))) {
        expect(s.title.length).toBeGreaterThan(2);
        expect(s.body.length).toBeGreaterThan(20);
      }
    const health = tourSteps('manager', new Set(ALL_NAV)).find((s) => s.id === 'health')?.body;
    expect(health).toMatch(/Add a computer/);
    expect(health).not.toMatch(/Add a workstation/);
  });

  it('the texts describe the 2.0 screens: Home, Settings and Help', () => {
    const by = (id: string) => tourSteps('manager', new Set(ALL_NAV)).find((s) => s.id === id);
    const home = by('home')?.body ?? '';
    expect(home).not.toMatch(/board of the project/);
    expect(home).toMatch(/Desk/);
    expect(home).toMatch(/current project/);
    expect(by('settings')?.body).toMatch(/More pages/);
    expect(by('settings')?.body).toMatch(/Computers, AI accounts/);
    expect(by('ask-devops')).toBeUndefined();
    const help = by('help');
    expect(help?.body).toMatch(/account menu/);
    expect(help?.body).not.toMatch(/Help is under Settings/);
    // the guest tour shares the same steps
    const guest = tourSteps('guest', new Set(ALL_NAV));
    expect(guest.find((s) => s.id === 'help')?.target).toBe('user-menu');
  });
});

// ---------------------------------------------------------------- the component

const U = '0192f3a0-0000-7000-8000-000000000001';
let me: MeResponse;
let workstations: unknown[];
const puts: Array<{ status: string; step: number }> = [];
const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });

const makeMe = (tour: unknown, over: Record<string, unknown> = {}) =>
  ({
    user: {
      id: U,
      email: 'me@example.test',
      displayName: 'Me',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: null,
      ...(tour ? { tour } : {}),
    },
    account: { kind: 'user' },
    isAdmin: true,
    activeOrg: { id: U, name: 'Acme', role: 'owner', status: 'active' },
    visibleProjectIds: [],
    features: { mockUi: false },
    ...over,
  }) as unknown as MeResponse;

beforeEach(() => {
  sessionStorage.clear();
  landOnStart = false;
  puts.length = 0;
  videoInfo = null;
  mediaUp = true;
  resetVideoManifest();
  workstations = [{ id: U, status: 'active' }];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/auth/me') return json(me);
      if (url === '/api/auth/tour' && init.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        me = { ...me, user: { ...me.user, tour: body } } as MeResponse;
        return json(me);
      }
      if (url === '/api/workstations') return json({ workstations });
      if (url === '/api/setup-checklist')
        return json({
          steps: [],
          doneCount: 0,
          complete: false,
          dismissed: false,
          hub: {
            steps: [],
            doneCount: 0,
            requiredCount: 0,
            allRequiredDone: !landOnStart,
            resumeAt: null,
            landOnStart,
          },
        });
      if (url === '/api/support/tickets') return json({ tickets: [] });
      if (url === '/videos/manifest.json')
        return mediaUp ? json(manifestOf('getting-started')) : new Response('down', { status: 503 });
      if (url.split('?')[0] === '/videos/getting-started.json')
        return videoInfo ? json(videoInfo) : new Response('<html></html>', { status: 200 });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** What the setup checklist says: setup is still the organization's next step. */
let landOnStart = false;
let videoInfo: unknown = null;
/** False: the media service is down, so the manifest cannot be loaded. */
let mediaUp = true;
const NAV = new Set(['home', 'desk', 'projects', 'settings']);

function Where() {
  return <p data-testid="where">{useLocation().pathname + useLocation().search}</p>;
}
function Replay() {
  const t = useTour();
  return (
    <>
      <button type="button" onClick={t.start}>
        replay
      </button>
      <button type="button" onClick={t.resume}>
        resume
      </button>
      <p data-testid="state">{`${t.status}:${t.step}`}</p>
    </>
  );
}

function mount(opts: { mobile?: boolean; onDrawer?: (o: boolean) => void } = {}) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TourProvider
          navIds={NAV}
          mobile={opts.mobile ?? false}
          {...(opts.onDrawer ? { onDrawer: opts.onDrawer } : {})}
        >
          <a href="/x" data-tour="nav-home">
            Home
          </a>
          <Replay />
          <Where />
        </TourProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('the first-login tour', () => {
  it('opens for a user who never saw it, steps with Next and Back, and remembers the step', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    const dlg = await screen.findByRole('dialog');
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Watch the 3-minute getting-started video');
    expect(screen.getByTestId('tour-progress')).toHaveTextContent(/Step 1 of \d+/);
    expect(dlg).toHaveAccessibleName('Watch the 3-minute getting-started video');
    expect(screen.getByTestId('tour-next')).toHaveTextContent('Next: take the tour');
    expect(screen.queryByTestId('tour-back')).toBeNull();
    await waitFor(() => expect(puts[0]).toEqual({ status: 'in_progress', step: 0 }));

    await user.click(screen.getByTestId('tour-next'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Home');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 });
    await user.click(screen.getByTestId('tour-back'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome');
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 1 });
  });

  it('Skip dismisses it for good and Esc does the same; Resume carries on from the saved step', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('tour-next'));
    await user.click(screen.getByTestId('tour-next'));
    await user.click(screen.getByTestId('tour-skip'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)).toEqual({ status: 'dismissed', step: 2 });
    expect(screen.getByTestId('state')).toHaveTextContent('dismissed:2');

    await user.click(screen.getByText('resume'));
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(/Step 3 of/);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(puts.at(-1)).toEqual({ status: 'dismissed', step: 2 });

    await user.click(screen.getByText('replay'));
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(/Step 1 of/);
  });

  it('waits while held (the shell on `/` before the redirect) and opens, recorded as started, once released', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (hold: boolean) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TourProvider navIds={NAV} mobile={false} hold={hold}>
            <a href="/x" data-tour="nav-board">
              Board
            </a>
            <Replay />
          </TourProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree(true));
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('new:0'));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts).toEqual([]);

    view.rerender(tree(false));
    await screen.findByRole('dialog');
    await waitFor(() => expect(puts[0]).toEqual({ status: 'in_progress', step: 0 }));
  });

  it('does not open for a user who completed or skipped it, nor when the server sends no tour state', async () => {
    for (const tour of [{ status: 'completed', step: 5 }, { status: 'dismissed', step: 1 }, null]) {
      me = makeMe(tour);
      const view = mount();
      await screen.findByTestId('state');
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByRole('dialog')).toBeNull();
      view.unmount();
    }
    expect(puts).toHaveLength(0);
  });

  it('does not pop up again for an interrupted tour (new login, other device); Help resumes it', async () => {
    me = makeMe({ status: 'in_progress', step: 3 });
    const user = userEvent.setup();
    mount();
    await screen.findByTestId('state');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts).toHaveLength(0);
    await user.click(screen.getByText('resume'));
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(/Step 4 of/);
  });

  it('ends with Finish, stored as completed, and offers Add a workstation to a user who has none', async () => {
    me = makeMe({ status: 'in_progress', step: 100 });
    workstations = [];
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByText('resume'));
    expect(await screen.findByTestId('tour-offer')).toHaveTextContent('Add a workstation');
    await user.click(screen.getByTestId('tour-offer'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/computers?add=1');
    expect(puts.at(-1)?.status).toBe('completed');
  });

  it('finishes quietly when there is a workstation', async () => {
    me = makeMe({ status: 'in_progress', step: 100 });
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByText('resume'));
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('tour-offer')).toBeNull();
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)).toEqual({ status: 'completed', step: expect.any(Number) });
    expect(screen.getByTestId('state')).toHaveTextContent(/^completed:/);
  });

  it('opens the menu drawer on a phone for the steps that point into the sidebar', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const onDrawer = vi.fn();
    const user = userEvent.setup();
    mount({ mobile: true, onDrawer });
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('tour-next'));
    await user.click(screen.getByTestId('tour-next'));
    await waitFor(() => expect(onDrawer).toHaveBeenLastCalledWith(true));
    await user.click(screen.getByTestId('tour-skip'));
    await waitFor(() => expect(onDrawer).toHaveBeenLastCalledWith(false));
  });

  it('the guest tour is chosen from the role of the tab (after the video step)', async () => {
    const user = userEvent.setup();
    me = makeMe({ status: 'new', step: 0 }, { activeOrg: null });
    mount();
    expect(await screen.findByRole('dialog')).toHaveTextContent(/getting-started video/);
    await user.click(screen.getByTestId('tour-next'));
    expect(await screen.findByRole('dialog')).toHaveTextContent(/invited to work on someone else/);
  });

  it('the first step shows the training video with captions and chapters, and pauses it when moving on', async () => {
    videoInfo = {
      title: 'Getting started with Guildwise HQ',
      src: '/videos/getting-started.webm',
      type: 'video/webm',
      captions: '/videos/getting-started.vtt',
      duration: 180,
      chapters: [
        { t: 0, title: 'Create your first project' },
        { t: 30, title: 'Hire your agents' },
      ],
    };
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    const player = (await screen.findByTestId('getting-started-player')) as HTMLVideoElement;
    expect(screen.getByTestId('tour-video')).toContainElement(player);
    expect(player.querySelector('track')).toHaveAttribute('kind', 'captions');
    expect(screen.getByTestId('video-chapter-2')).toBeInTheDocument();
    const pause = vi.fn();
    player.pause = pause;
    await user.click(screen.getByTestId('tour-next'));
    expect(pause).toHaveBeenCalled();
    expect(screen.queryByTestId('getting-started-player')).toBeNull();
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
  });

  it('shows the text intro only when the video file is missing, and the tour carries on', async () => {
    videoInfo = null; // an HTML fallback page instead of the JSON
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    await screen.findByRole('dialog');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('getting-started-player')).toBeNull();
    expect(screen.getByRole('dialog')).toHaveTextContent(/from an empty organization to a team at work/);
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
  });

  it('shows the text intro only when the media service is down, and the tour carries on', async () => {
    videoInfo = {
      title: 'x',
      src: '/videos/getting-started.webm',
      type: 'video/webm',
      duration: 1,
      chapters: [],
    };
    mediaUp = false;
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    await screen.findByRole('dialog');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('tour-video')).toBeNull();
    expect(screen.queryByTestId('getting-started-player')).toBeNull();
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
  });

  it('Skip tour on the video step closes the tour as skipped', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('tour-skip'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)).toEqual({ status: 'dismissed', step: 0 });
  });
});

/** Every target of the manager tour on the page except the ones listed (a feature this server does not have). */
function mountWithout(absent: string[]) {
  const targets = ['nav-home', 'nav-desk', 'nav-projects', 'nav-settings', 'palette', 'page-help'];
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TourProvider navIds={NAV} mobile={false}>
          {targets
            .filter((t) => !absent.includes(t))
            .map((t) => (
              <button key={t} type="button" data-tour={t} style={{ width: 10, height: 10 }}>
                {t}
              </button>
            ))}
          <Replay />
        </TourProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const title = () => screen.getByTestId('tour-title').textContent;
const progress = () => screen.getByTestId('tour-progress').textContent;

describe('a step whose element is not on the page', () => {
  it('is skipped going forward, left out of the counter, and passed over by Back once known', async () => {
    me = makeMe({ status: 'completed', step: 0 });
    const user = userEvent.setup();
    mountWithout(['nav-desk']);
    await user.click(await screen.findByText('replay'));
    await screen.findByRole('dialog');
    const total = Number(/of (\d+)/.exec(progress() ?? '')?.[1]);
    await user.click(screen.getByTestId('tour-next'));
    await user.click(screen.getByTestId('tour-next'));
    expect(title()).toBe('Home');
    expect(progress()).toBe(`Step 3 of ${total}`);
    await user.click(screen.getByTestId('tour-next'));
    expect(title()).toBe('Desk'); // shown until the grace period runs out
    await waitFor(() => expect(title()).toBe('Projects and phases'), { timeout: 3000 });
    expect(progress()).toBe(`Step 4 of ${total - 1}`);
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 4 });
    await user.click(screen.getByTestId('tour-back'));
    expect(title()).toBe('Home');
    expect(progress()).toBe(`Step 3 of ${total - 1}`);
    await user.click(screen.getByTestId('tour-next'));
    expect(title()).toBe('Projects and phases');
    // and it still runs to the end: Next until Finish, then completed
    for (let i = 0; i < 20 && screen.queryByRole('dialog'); i++)
      await user.click(screen.getByTestId('tour-next'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)?.status).toBe('completed');
  });

  it('is skipped going back as well, without ending the tour or bouncing forward', async () => {
    me = makeMe({ status: 'dismissed', step: 4 }); // Projects
    const user = userEvent.setup();
    mountWithout(['nav-desk']);
    await user.click(await screen.findByText('resume'));
    await screen.findByRole('dialog');
    expect(title()).toBe('Projects and phases');
    await user.click(screen.getByTestId('tour-back'));
    expect(title()).toBe('Desk');
    await waitFor(() => expect(title()).toBe('Home'), { timeout: 3000 });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 });
  });
});

describe('progress saved before the Ask DevOps step was removed', () => {
  it('a user saved on the old Ask DevOps step resumes on Help and can finish', async () => {
    // The old step sat just before Help, so its saved index is Help's index now.
    const old = tourSteps('manager', NAV).findIndex((s) => s.id === 'help');
    me = makeMe({ status: 'dismissed', step: old });
    const user = userEvent.setup();
    mountWithout([]);
    await user.click(await screen.findByText('resume'));
    await screen.findByRole('dialog');
    expect(title()).toBe('Help centre');
    await user.click(screen.getByTestId('tour-next'));
    expect(title()).toBe('You are set');
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)?.status).toBe('completed');
  });

  it('no shown step title is Ask DevOps or empty, from the first step to Finish', async () => {
    me = makeMe({ status: 'dismissed', step: 0 });
    const user = userEvent.setup();
    mountWithout([]);
    await user.click(await screen.findByText('resume'));
    await screen.findByRole('dialog');
    const titles: string[] = [];
    while (screen.queryByRole('dialog')) {
      titles.push(title() ?? '');
      await user.click(screen.getByTestId('tour-next'));
    }
    expect(titles.length).toBeGreaterThan(1);
    for (const t of titles) {
      expect(t.trim()).not.toBe('');
      expect(t).not.toMatch(/Ask DevOps/i);
    }
    expect(puts.at(-1)?.status).toBe('completed');
  });

  it('a saved step past the end resumes on the last step and Finish completes', async () => {
    me = makeMe({ status: 'in_progress', step: 99 });
    const user = userEvent.setup();
    mountWithout([]);
    await user.click(await screen.findByText('resume'));
    await screen.findByRole('dialog');
    expect(title()).toBe('You are set');
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts.at(-1)?.status).toBe('completed');
  });
});

// ---------------------------------------------------------------- when the tour opens on its own, and after a reload

/** Long enough for the settle delay and the fetches around it. */
const settled = () => new Promise((r) => setTimeout(r, TOUR_SETTLE_MS + 150));

/** The shell's own wiring: the setup checklist decides `hold` on the current address. */
function ShellTour({ children }: { children?: React.ReactNode }) {
  const setup = useSetupChecklist();
  const hold = holdTourAt(useLocation().pathname, setup);
  return (
    <TourProvider navIds={NAV} mobile={false} hold={hold}>
      <a href="/x" data-tour="nav-home">
        Home
      </a>
      <Replay />
      {children}
    </TourProvider>
  );
}

/** A fresh query client each time: a remount with one is what a reload of the page looks like to the tour. */
function mountAt(path: string, children?: React.ReactNode, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <ShellTour>{children}</ShellTour>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  };
}

function AddWindow() {
  const [open, setOpen] = useState(true);
  return (
    <Dialog open={open} onOpenChange={setOpen} title="Add a computer">
      <button type="button" onClick={() => setOpen(false)}>
        close window
      </button>
    </Dialog>
  );
}

describe('the first tour opens only on the normal menu', () => {
  it('does not open on /settings/computers?add=1 while setup is still the next step; it opens once setup is done', async () => {
    me = makeMe({ status: 'new', step: 0 });
    landOnStart = true;
    const { qc } = mountAt('/settings/computers?add=1');
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('new:0'));
    await settled();
    expect(screen.queryByTestId('tour')).toBeNull();
    expect(puts).toEqual([]);

    landOnStart = false;
    await qc.refetchQueries({ queryKey: setupKey });
    expect(await screen.findByTestId('tour')).toBeInTheDocument();
    await waitFor(() => expect(puts).toEqual([{ status: 'in_progress', step: 0 }]));
  });

  it('does not open while a window is open, and opens once it is closed', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mountAt('/settings/computers?add=1', <AddWindow />);
    expect(await screen.findByRole('dialog', { name: 'Add a computer' })).toBeInTheDocument();
    await settled();
    expect(screen.queryByTestId('tour')).toBeNull();
    expect(puts).toEqual([]);

    await user.click(screen.getByText('close window'));
    expect(await screen.findByTestId('tour')).toBeInTheDocument();
    await waitFor(() => expect(puts).toEqual([{ status: 'in_progress', step: 0 }]));
  });

  it('a window that opens during the settle delay stops the start until it closes', async () => {
    me = makeMe({ status: 'new', step: 0 });
    mountAt('/desk');
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('new:0'));
    const late = document.createElement('div');
    late.setAttribute('role', 'dialog');
    document.body.appendChild(late);
    await settled();
    expect(screen.queryByTestId('tour')).toBeNull();
    late.remove();
    expect(await screen.findByTestId('tour')).toBeInTheDocument();
  });

  it('opens once on the normal menu; a new sign-in after that shows neither the tour nor an offer', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const first = mountAt('/desk');
    expect(await screen.findByTestId('tour')).toBeInTheDocument();
    await waitFor(() => expect(puts).toHaveLength(1));
    first.unmount();
    sessionStorage.clear(); // a new tab or sign-in: nothing of this tab is left

    mountAt('/desk');
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('in_progress:0'));
    await settled();
    expect(screen.queryByTestId('tour')).toBeNull();
    expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
    expect(puts).toHaveLength(1);
  });

  it('after Finish or Skip, a reload shows nothing', async () => {
    for (const end of ['skip', 'finish'] as const) {
      sessionStorage.clear();
      me = makeMe({ status: end === 'skip' ? 'new' : 'in_progress', step: end === 'skip' ? 0 : 100 });
      const user = userEvent.setup();
      const first = mountAt('/desk');
      if (end === 'skip') {
        await screen.findByTestId('tour');
        await user.click(screen.getByTestId('tour-skip'));
      } else {
        await user.click(await screen.findByText('resume'));
        await user.click(await screen.findByTestId('tour-next'));
      }
      expect(screen.queryByTestId('tour')).toBeNull();
      first.unmount();

      mountAt('/desk');
      await screen.findByTestId('state');
      await settled();
      expect(screen.queryByTestId('tour')).toBeNull();
      expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
      cleanup();
    }
  });

  it('Help starts it again at any time, also while setup is still the next step', async () => {
    me = makeMe({ status: 'completed', step: 5 });
    landOnStart = true;
    const user = userEvent.setup();
    mountAt('/help', <Help />);
    await user.click(await screen.findByTestId('help-replay-tour'));
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(/Step 1 of/);
    await waitFor(() => expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 0 }));
  });
});

describe('a reload in the middle of the tour', () => {
  /** Start the tour, go to the third step, then reload (the tab keeps its session storage). */
  async function reloadAtStep2() {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    const first = mountAt('/desk');
    await screen.findByTestId('tour');
    await user.click(screen.getByTestId('tour-next'));
    await user.click(screen.getByTestId('tour-next'));
    await waitFor(() => expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 }));
    first.unmount();
    mountAt('/desk');
    return user;
  }

  it('offers to continue at the same step; Continue carries on there', async () => {
    const user = await reloadAtStep2();
    const offer = await screen.findByTestId('tour-continue-offer');
    expect(offer).toHaveTextContent('You were at step 3 of');
    expect(screen.queryByTestId('tour')).toBeNull();
    await user.click(screen.getByTestId('tour-continue'));
    expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(/Step 3 of/);
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 });
  });

  it('Stop ends it as skipped, and the next reload shows nothing', async () => {
    const user = await reloadAtStep2();
    await user.click(await screen.findByTestId('tour-stop'));
    expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
    expect(screen.queryByTestId('tour')).toBeNull();
    await waitFor(() => expect(puts.at(-1)).toEqual({ status: 'dismissed', step: 2 }));
    expect(sessionStorage.getItem(TOUR_RUNNING_KEY)).toBeNull();
    cleanup();

    mountAt('/desk');
    await screen.findByTestId('state');
    await settled();
    expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
    expect(screen.queryByTestId('tour')).toBeNull();
  });

  it('the offer waits while a window is open, and the tour context says it is offering', async () => {
    me = makeMe({ status: 'in_progress', step: 1 });
    sessionStorage.setItem(TOUR_RUNNING_KEY, U);
    const user = userEvent.setup();
    function Offering() {
      return <p data-testid="offering">{String(useTour().offering)}</p>;
    }
    mountAt(
      '/desk',
      <>
        <AddWindow />
        <Offering />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId('offering')).toHaveTextContent('true'));
    await settled();
    expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
    await user.click(screen.getByText('close window'));
    expect(await screen.findByTestId('tour-continue-offer')).toHaveTextContent('You were at step 2 of');
  });

  it('no offer when the tour has ended since, or the tab belonged to another user; the marker is dropped', async () => {
    for (const [tour, who] of [
      [{ status: 'dismissed', step: 2 }, U],
      [{ status: 'in_progress', step: 2 }, 'someone-else'],
    ] as const) {
      me = makeMe(tour);
      sessionStorage.setItem(TOUR_RUNNING_KEY, who);
      mountAt('/desk');
      await screen.findByTestId('state');
      await settled();
      expect(screen.queryByTestId('tour-continue-offer')).toBeNull();
      expect(screen.queryByTestId('tour')).toBeNull();
      expect(sessionStorage.getItem(TOUR_RUNNING_KEY)).toBeNull();
      cleanup();
    }
  });
});

describe('while the getting-started video shows the screens before 2.0 (hidden)', () => {
  beforeEach(() => markOld());
  /** The tour of `mount()`: video, welcome, home, desk, projects, settings, palette, page help, Help, done. */
  const shownTotal = tourSteps('manager', NAV).length - 1;

  const expectNoVideo = () => {
    expect(screen.queryByTestId('tour-video')).toBeNull();
    expect(screen.queryByTestId('getting-started-player')).toBeNull();
    expect(screen.getByTestId('tour')).not.toHaveTextContent(/video/i);
  };

  it('opens on Welcome as step 1, with no Back, and keeps the saved step a list index', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    mount();
    await screen.findByTestId('tour');
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
    expect(screen.getByTestId('tour-progress')).toHaveTextContent(`Step 1 of ${shownTotal}`);
    expect(screen.queryByTestId('tour-back')).toBeNull();
    expectNoVideo();
    await waitFor(() => expect(puts[0]).toEqual({ status: 'in_progress', step: 1 }));
    await user.click(screen.getByTestId('tour-next'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Home');
    expect(screen.getByTestId('tour-progress')).toHaveTextContent(`Step 2 of ${shownTotal}`);
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 });
    // Back stops at Welcome: the hidden video is passed over
    await user.click(screen.getByTestId('tour-back'));
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome');
    expect(screen.queryByTestId('tour-back')).toBeNull();
  });

  it('Help starts it again on Welcome', async () => {
    me = makeMe({ status: 'completed', step: 10 });
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: 'replay' }));
    expect(await screen.findByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
    expect(screen.getByTestId('tour-progress')).toHaveTextContent(`Step 1 of ${shownTotal}`);
    expectNoVideo();
    await waitFor(() => expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 1 }));
  });

  it('resumes a saved step at the same step, counted without the video', async () => {
    me = makeMe({ status: 'dismissed', step: 3 });
    const user = userEvent.setup();
    mount();
    // what Help shows: "You stopped at step 3"
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('dismissed:2'));
    await user.click(screen.getByRole('button', { name: 'resume' }));
    const card = await screen.findByTestId('tour');
    expect(card).toHaveAttribute('data-step', tourSteps('manager', NAV)[3]?.id);
    expect(screen.getByTestId('tour-progress')).toHaveTextContent(`Step 3 of ${shownTotal}`);
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 3 });
  });

  it('a saved step on the hidden video resumes on Welcome', async () => {
    me = makeMe({ status: 'dismissed', step: 0 });
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: 'resume' }));
    expect(await screen.findByTestId('tour-title')).toHaveTextContent('Welcome to Guildwise HQ');
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 1 });
  });

  it('after a reload the continue offer counts the steps the way the card does', async () => {
    me = makeMe({ status: 'new', step: 0 });
    const user = userEvent.setup();
    const first = mountAt('/desk');
    await screen.findByTestId('tour');
    await user.click(screen.getByTestId('tour-next'));
    await waitFor(() => expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 }));
    first.unmount();
    mountAt('/desk');
    const offer = await screen.findByTestId('tour-continue-offer');
    expect(offer).toHaveTextContent(`You were at step 2 of ${shownTotal}.`);
    await user.click(screen.getByTestId('tour-continue'));
    expect(await screen.findByTestId('tour-progress')).toHaveTextContent(`Step 2 of ${shownTotal}`);
    expect(screen.getByTestId('tour')).toHaveAttribute('data-step', 'home');
    expect(puts.at(-1)).toEqual({ status: 'in_progress', step: 2 });
  });
});
