import {
  type CeoPolicy,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  INVOLVEMENT_KIND_WORDS,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVEL_WORDS,
  INVOLVEMENT_LEVELS,
  type InvolvementKind,
  type InvolvementLevel,
  involvementOf,
  involvementPreset,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { SettingsAda } from '../pages/settings/SettingsAda.tsx';
import { meKey } from '../api/queries/auth.ts';
import { Fail, jsonRes, meFor, stubApi } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const SWITCHABLE = INVOLVEMENT_KINDS.filter((k) => k !== 'release_production');

const at = (level: InvolvementLevel, over: Partial<CeoPolicy> = {}): CeoPolicy => ({
  ...clonePolicy(DEFAULT_CEO_POLICY),
  involvement: involvementPreset(level),
  ...over,
});

interface PutBody {
  policy: CeoPolicy;
  confirmDelegation?: boolean;
}

/** A stored policy that a PUT replaces, as the server does. */
function setup(initial: CeoPolicy, role: 'owner' | 'admin' | 'member' = 'owner', canEdit = role === 'owner') {
  let stored = initial;
  const calls = stubApi(role, [
    ['GET /api/ceo/policy', () => ({ policy: stored, defaults: DEFAULT_CEO_POLICY, canEdit })],
    [
      'PUT /api/ceo/policy',
      (c) => {
        stored = (c.body as PutBody).policy;
        return { policy: stored, defaults: DEFAULT_CEO_POLICY, canEdit };
      },
    ],
  ]);
  // An organization whose CEO has no name of its own: the page says Ada (the named case is in ceo-name-settings).
  const me = meFor(role);
  const noName = { ...me, activeOrg: { ...me.activeOrg, ceoName: null } };
  const served = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url === '/api/auth/me' ? Promise.resolve(jsonRes(noName)) : served(url, init),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(meKey, noName);
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/settings/ada']}>
          <Routes>
            <Route path="/settings/ada" element={<SettingsAda />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  const puts = () => calls.filter((c) => c.method === 'PUT').map((c) => c.body as PutBody);
  return { calls, puts, stored: () => stored };
}

const row = (k: InvolvementKind) => screen.getByTestId(`involvement-kind-${k}`);
const pressed = (k: InvolvementKind, name: string) =>
  within(row(k)).getByRole('button', { name }).getAttribute('aria-pressed');

describe('Settings > Ada: the words and the stored values', () => {
  it('shows the three levels, every switch with its line and value, and go-with, in the GW2-07 words', async () => {
    setup(at('check_ins'));
    await screen.findByTestId('involvement-tab');
    for (const l of INVOLVEMENT_LEVELS) {
      expect(screen.getByText(INVOLVEMENT_LEVEL_WORDS[l].title)).toBeInTheDocument();
      expect(screen.getByText(INVOLVEMENT_LEVEL_WORDS[l].line)).toBeInTheDocument();
    }
    expect(screen.getByRole('radio', { name: /^Check-ins/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /^Hands-off/ })).not.toBeChecked();
    expect(screen.getByRole('heading', { name: 'How involved do you want to be?' })).toBeInTheDocument();
    expect(screen.getAllByText('What comes to you').length).toBeGreaterThan(0);
    for (const k of INVOLVEMENT_KINDS) {
      expect(row(k)).toHaveTextContent(INVOLVEMENT_KIND_WORDS[k].label);
      expect(row(k)).toHaveTextContent(INVOLVEMENT_KIND_WORDS[k].line);
    }
    expect(INVOLVEMENT_KINDS).toHaveLength(11);
    expect(pressed('design_approval', 'Ask me')).toBe('true');
    expect(pressed('design_approval', 'Ada decides')).toBe('false');
    expect(pressed('card_cancel', 'Ada decides')).toBe('true');
    expect(pressed('sensitive_code', 'Ask me')).toBe('true');
    expect(screen.getAllByText('Go with your recommendations').length).toBeGreaterThan(0);
    expect(screen.getByTestId('involvement-go-with')).toHaveTextContent(
      'When Ada would only suggest something, she does it instead of waiting for you. Everything she does this way is in her daily report, where you can correct it.',
    );
    expect(screen.getByRole('button', { name: 'Off', pressed: true })).toBeInTheDocument();
    expect(screen.queryByText('This is how Guildwise has worked for you so far.')).toBeNull();
  });

  it('reads an absent block as Hands-on and says so', async () => {
    setup(clonePolicy(DEFAULT_CEO_POLICY));
    await screen.findByTestId('involvement-tab');
    expect(screen.getByRole('radio', { name: /^Hands-on/ })).toBeChecked();
    expect(screen.getByText('This is how Guildwise has worked for you so far.')).toBeInTheDocument();
    for (const k of SWITCHABLE) expect(pressed(k, 'Ask me')).toBe('true');
  });

  it('marks a hand-set switch "Changed by you" only when it differs from the level', async () => {
    const p = at('check_ins');
    (p.involvement as NonNullable<CeoPolicy['involvement']>).kinds.hiring = 'ada';
    (p.involvement as NonNullable<CeoPolicy['involvement']>).handSet = ['hiring', 'card_cancel'];
    setup(p);
    await screen.findByTestId('involvement-tab');
    expect(row('hiring')).toHaveTextContent('Changed by you');
    expect(row('card_cancel')).not.toHaveTextContent('Changed by you');
  });

  it('lists the always-yours rows with no control, and shows release to production without a toggle', async () => {
    setup(at('hands_off'));
    await screen.findByTestId('involvement-tab');
    const list = screen.getByTestId('involvement-always-yours');
    expect(within(list).getAllByText('Always yours').length).toBeGreaterThanOrEqual(5);
    expect(within(list).getByText('Secrets, sign-ins and provider keys')).toBeInTheDocument();
    expect(within(list).getByText('Deleting projects or data')).toBeInTheDocument();
    for (const role of ['radio', 'radiogroup', 'checkbox', 'button', 'switch'])
      expect(within(list).queryByRole(role)).toBeNull();
    const release = row('release_production');
    expect(within(release).queryByRole('radiogroup')).toBeNull();
    expect(release).toHaveTextContent('Ask me');
    expect(within(release).getByRole('link', { name: 'Hand to Ada...' })).toHaveAttribute(
      'href',
      '/org/ceo?tab=authority',
    );
  });

  it('shows release to production as handed over when release_publish is delegated', async () => {
    setup(at('hands_off', { delegated: ['working_branch', 'release_publish'] }));
    await screen.findByTestId('involvement-tab');
    expect(row('release_production')).toHaveTextContent('Ada decides');
    expect(within(row('release_production')).getByRole('link', { name: 'Change...' })).toBeInTheDocument();
  });
});

describe('Settings > Ada: each switch saves', () => {
  it.each(SWITCHABLE)('%s: "Ada decides" confirms first, then saves with the confirmation', async (k) => {
    const t = setup(at('hands_on'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(within(row(k)).getByRole('button', { name: 'Ada decides' }));
    expect(t.puts()).toHaveLength(0);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Let Ada decide this on her own?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Let Ada decide' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBe(true);
    const inv = involvementOf(body.policy);
    expect(inv.kinds[k]).toBe('ada');
    expect(inv.handSet).toEqual([k]);
    for (const other of SWITCHABLE) if (other !== k) expect(inv.kinds[other]).toBe('owner');
    expect(body.policy.classes).toEqual(DEFAULT_CEO_POLICY.classes);
    await waitFor(() => expect(pressed(k, 'Ada decides')).toBe('true'));
    expect(row(k)).toHaveTextContent('Changed by you');
  });

  it.each(SWITCHABLE)('%s: "Ask me" saves at once without the confirmation', async (k) => {
    const t = setup(at('hands_off'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(within(row(k)).getByRole('button', { name: 'Ask me' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBeUndefined();
    expect(involvementOf(body.policy).kinds[k]).toBe('owner');
    expect(involvementOf(body.policy).handSet).toEqual([k]);
    await waitFor(() => expect(pressed(k, 'Ask me')).toBe('true'));
  });

  it('keeps the value when the owner backs out of the confirmation', async () => {
    const t = setup(at('check_ins'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(within(row('hiring')).getByRole('button', { name: 'Ada decides' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Back' }));
    expect(t.puts()).toHaveLength(0);
    expect(pressed('hiring', 'Ask me')).toBe('true');
  });

  it('offers Undo, which puts the previous values back with the confirmation', async () => {
    const t = setup(at('hands_off'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(within(row('card_cancel')).getByRole('button', { name: 'Ask me' }));
    await screen.findByText('Saved. Ada now asks you first: Cancel a card.');
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(t.puts()).toHaveLength(2));
    const undo = t.puts()[1] as PutBody;
    expect(undo.confirmDelegation).toBe(true);
    expect(involvementOf(undo.policy)).toEqual(involvementPreset('hands_off'));
  });

  it('shows the server text when a save is refused', async () => {
    stubApi('owner', [
      [
        'GET /api/ceo/policy',
        () => ({ policy: at('hands_off'), defaults: DEFAULT_CEO_POLICY, canEdit: true }),
      ],
      [
        'PUT /api/ceo/policy',
        () => new Fail(409, 'Confirm what you hand to Ada.', 'involvement_unconfirmed'),
      ],
    ]);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SettingsAda />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByTestId('involvement-tab');
    await userEvent.click(within(row('card_cancel')).getByRole('button', { name: 'Ask me' }));
    expect(await screen.findByText(/Confirm what you hand to Cora\./)).toBeInTheDocument();
  });
});

describe('Settings > Ada: go with your recommendations', () => {
  it('turns on after a confirmation, marked as set by hand, with the confirmation flag', async () => {
    const t = setup(at('check_ins'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(
      within(screen.getByTestId('involvement-go-with')).getByRole('button', { name: 'On' }),
    );
    expect(t.puts()).toHaveLength(0);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent("Go with Ada's recommendations?");
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBe(true);
    expect(involvementOf(body.policy).goWithRecommendations).toBe(true);
    expect(involvementOf(body.policy).goWithRecommendationsSet).toBe(true);
    expect(involvementOf(body.policy).kinds).toEqual(involvementPreset('check_ins').kinds);
  });

  it('turns off at once, without the confirmation flag', async () => {
    const t = setup(at('hands_off'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(
      within(screen.getByTestId('involvement-go-with')).getByRole('button', { name: 'Off' }),
    );
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBeUndefined();
    expect(involvementOf(body.policy).goWithRecommendations).toBe(false);
    expect(involvementOf(body.policy).goWithRecommendationsSet).toBe(true);
    await screen.findByText('Saved. Ada now waits for you on her recommendations.');
  });
});

describe('Settings > Ada: changing the level', () => {
  it('moving to Hands-off shows the sheet and saves the preset with the confirmation', async () => {
    const t = setup(at('check_ins'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(screen.getByRole('radio', { name: /^Hands-off/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Change to Hands-off?');
    expect(within(dialog).getByTestId('sheet-now-decides')).toHaveTextContent(
      'Design approval, Hiring and new roles, Changes to sensitive code',
    );
    expect(dialog).toHaveTextContent('"Go with your recommendations" turns on.');
    expect(dialog).toHaveTextContent('Release to production stays yours.');
    expect(dialog).toHaveTextContent("Ada's past decisions and the rules you taught her stay as they are.");
    expect(t.puts()).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change to Hands-off' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBe(true);
    expect(involvementOf(body.policy)).toEqual(involvementPreset('hands_off'));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Hands-off/ })).toBeChecked());
  });

  it('moving towards Hands-on lists what asks you, keeps a hand-set "Ask me" and sends no confirmation', async () => {
    const p = at('hands_off');
    (p.involvement as NonNullable<CeoPolicy['involvement']>).kinds.environment_problem = 'owner';
    (p.involvement as NonNullable<CeoPolicy['involvement']>).handSet = ['environment_problem'];
    const t = setup(p);
    await screen.findByTestId('involvement-tab');
    await userEvent.click(screen.getByRole('radio', { name: /^Check-ins/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('sheet-now-ask')).toHaveTextContent(
      'Design approval, Hiring and new roles, Changes to sensitive code',
    );
    expect(within(dialog).getByTestId('sheet-stay')).toHaveTextContent('Environment problems: Ask me');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change to Check-ins' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.confirmDelegation).toBeUndefined();
    expect(involvementOf(body.policy).level).toBe('check_ins');
    expect(involvementOf(body.policy).kinds.environment_problem).toBe('owner');
    expect(involvementOf(body.policy).handSet).toEqual(['environment_problem']);
  });

  it('lists the owner\'s own hand-over, takes it back unless "Keep" is ticked', async () => {
    const p = at('check_ins', { delegated: ['working_branch', 'release_publish', 'production_deploy'] });
    const t = setup(p);
    await screen.findByTestId('involvement-tab');
    await userEvent.click(screen.getByRole('radio', { name: /^Hands-on/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Guildwise will ask you as it does today.');
    const keep = within(dialog).getByRole('checkbox', { name: 'Release to production' });
    expect(keep).not.toBeChecked();
    await userEvent.click(keep);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change to Hands-on' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    const body = t.puts()[0] as PutBody;
    expect(body.policy.delegated).toEqual(['working_branch', 'release_publish', 'production_deploy']);
    expect(body.confirmDelegation).toBeUndefined();
  });

  it('removes the hand-over when it is not kept', async () => {
    const t = setup(
      at('check_ins', { delegated: ['working_branch', 'release_publish', 'production_deploy'] }),
    );
    await screen.findByTestId('involvement-tab');
    await userEvent.click(screen.getByRole('radio', { name: /^Hands-on/ }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change to Hands-on' }));
    await waitFor(() => expect(t.puts()).toHaveLength(1));
    expect((t.puts()[0] as PutBody).policy.delegated).toEqual(['working_branch']);
  });

  it('sends nothing when the sheet is cancelled, and the radio stays on the saved level', async () => {
    const t = setup(at('check_ins'));
    await screen.findByTestId('involvement-tab');
    await userEvent.click(screen.getByRole('radio', { name: /^Hands-on/ }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(t.puts()).toHaveLength(0);
    expect(screen.getByRole('radio', { name: /^Check-ins/ })).toBeChecked();
  });
});

describe('Settings > Ada: who can change it', () => {
  it('shows an admin the values read-only', async () => {
    const t = setup(at('check_ins'), 'admin');
    await screen.findByTestId('involvement-tab');
    expect(screen.getByTestId('involvement-readonly')).toHaveTextContent(
      'Only the owner can change how involved you are. You can read it here.',
    );
    const tab = screen.getByTestId('involvement-tab');
    expect(within(tab).queryByRole('radio')).toBeNull();
    expect(within(tab).queryByRole('radiogroup')).toBeNull();
    expect(within(tab).queryByRole('button')).toBeNull();
    expect(row('design_approval')).toHaveTextContent('Ask me');
    expect(row('card_cancel')).toHaveTextContent('Ada decides');
    expect(tab).toHaveTextContent('Check-ins');
    expect(t.puts()).toHaveLength(0);
  });

  it('gives a member an empty state and never fetches the policy', async () => {
    const t = setup(at('check_ins'), 'member');
    expect(await screen.findByText("Ada's settings are for owners and admins")).toBeInTheDocument();
    expect(screen.getByText('Ask the owner if something Ada does needs to change.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Settings' })).toHaveAttribute('href', '/settings');
    expect(screen.queryByTestId('involvement-tab')).toBeNull();
    expect(t.calls.filter((c) => c.url.includes('/ceo/policy'))).toHaveLength(0);
  });

  it('says the CEO is being set up when there is none', async () => {
    stubApi('owner', [['GET /api/ceo/policy', () => new Fail(404, 'No CEO', 'not_found')]]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SettingsAda />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Cora is being set up.')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
