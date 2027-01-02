import { type AppChecks, type AppStatus, INVOLVEMENT_WORDS } from '@aom/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AppApiClient, type Fetch } from '../src/core/app-api-client.ts';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import {
  AppInvolvementSchema,
  computerNoun,
  devopsOfferShown,
  involvementFailure,
  involvementSetLine,
  involvementViewOf,
  involvementWords,
} from '../src/core/involvement-step.ts';
import { InvolvementChoice } from '../src/renderer/InvolvementChoice.tsx';

const ORG = '11111111-1111-4111-8111-111111111111';
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: true,
  computerName: 'desk',
  organizations: [{ name: 'Acme', connected: true }],
};
const CHECKS: AppChecks = { report: { version: 1, checks: [] }, fixes: {} };
const LINK = { version: 1 as const, port: 47711, token: 'T'.repeat(40), instance: null };

function setup(
  o: { involvement?: { status: number; body: unknown }; choose?: { status: number; body: unknown } } = {},
) {
  let involvement = o.involvement ?? {
    status: 200,
    body: { state: 'ask', orgId: ORG, orgName: 'Acme', level: 'check_ins' },
  };
  const posts: unknown[] = [];
  const fetch: Fetch = async (url, init) => {
    let r: { status: number; body: unknown } = { status: 404, body: {} };
    if (url.endsWith('/app/v1/status')) r = { status: 200, body: STATUS };
    else if (url.endsWith('/app/v1/checks?states=2')) r = { status: 200, body: CHECKS };
    else if (url.endsWith('/app/v1/involvement')) r = involvement;
    else if (init.method === 'POST' && url.endsWith('/app/v1/involvement/choose')) {
      posts.push(JSON.parse(init.body ?? '{}'));
      r = o.choose ?? { status: 202, body: { state: 'saving', level: 'hands_off' } };
      if (r.status === 202)
        involvement = {
          status: 200,
          body: { state: 'saving', orgId: ORG, orgName: 'Acme', level: 'hands_off' },
        };
    }
    return { status: r.status, json: async () => r.body };
  };
  const deps: ControllerDeps = {
    os: 'linux',
    adminTool: 'x',
    elevate: vi.fn(),
    readService: vi.fn(async () => ({ state: 'running' as const })),
    api: () => new AppApiClient(LINK, fetch),
    prepareInstall: vi.fn(),
    readProgress: vi.fn(),
    openUrl: vi.fn(),
    sleep: async () => {},
  };
  return { c: new Controller(deps), posts, set: (r: { status: number; body: unknown }) => (involvement = r) };
}

describe('the involvement line of the app', () => {
  it('asks while the runner says the question is open, and keeps the app off the connected screen', async () => {
    const t = setup();
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ state: 'choose', orgId: ORG, level: 'check_ins' });
    expect(t.c.get().view.connected).toBe(false);
    expect(t.posts).toEqual([]);
  });

  it.each([
    [{ level: 'hands_off' }],
    [{ level: 'check_ins' }],
    [{ level: 'hands_on' }],
    [{ level: 'hands_off', kinds: { hiring: 'owner' } }],
  ])('sends the answer %j with the organization and shows it as saving', async (answer) => {
    const t = setup();
    await t.c.refresh();
    await t.c.chooseInvolvement(answer);
    expect(t.posts).toEqual([{ ...answer, orgId: ORG }]);
    expect(t.c.get().involvement.state).toBe('saving');
  });

  it('leaves saving once the runner reports the stored level, and the connected screen comes back', async () => {
    const plain = setup({ involvement: { status: 200, body: { state: 'none' } } });
    await plain.c.refresh();
    const t = setup();
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'hands_off' });
    await t.c.refresh();
    // the runner still waits for the server: the line keeps saving
    expect(t.c.get().involvement.state).toBe('saving');
    expect(t.c.get().view.connected).toBe(false);
    t.set({ status: 200, body: { state: 'set', orgId: ORG, orgName: 'Acme', level: 'hands_off' } });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ state: 'set', level: 'hands_off' });
    expect(t.c.get().view.connected).toBe(plain.c.get().view.connected);
  });

  it('a question asked again while saving means the server did not take the answer: failed, try again', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'hands_off' });
    t.set({ status: 200, body: { state: 'ask', orgId: ORG, orgName: 'Acme', level: 'check_ins' } });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ state: 'failed', orgId: ORG });
    await t.c.chooseInvolvement({ level: 'hands_on' });
    expect(t.posts).toHaveLength(2);
  });

  it('nothing left to ask while saving releases the line', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'check_ins' });
    t.set({ status: 200, body: { state: 'none' } });
    await t.c.refresh();
    expect(t.c.get().involvement.state).toBe('unknown');
  });

  it('"Not now" hides the question for this window and sends nothing', async () => {
    const t = setup();
    await t.c.refresh();
    t.c.dismissInvolvement();
    expect(t.c.get().involvement.state).toBe('dismissed');
    await t.c.refresh();
    expect(t.c.get().involvement.state).toBe('dismissed');
    expect(t.posts).toEqual([]);
  });

  it('a refused answer shows the failed state and can be tried again', async () => {
    const t = setup({ choose: { status: 409, body: { reason: 'closed' } } });
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'hands_off' });
    expect(t.c.get().involvement).toMatchObject({ state: 'failed' });
    await t.c.refresh();
    expect(t.c.get().involvement.state).toBe('failed');
  });

  it('shows the stored level once the organization has one, and is not asked again', async () => {
    const t = setup({
      involvement: { status: 200, body: { state: 'set', orgId: ORG, orgName: 'Acme', level: 'hands_off' } },
    });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ state: 'set', level: 'hands_off' });
    await t.c.chooseInvolvement({ level: 'hands_on' });
    expect(t.posts).toEqual([]);
    expect(
      renderToStaticMarkup(
        createElement(InvolvementChoice, {
          view: t.c.get().involvement,
          onChoose: () => {},
          onNotNow: () => {},
        }),
      ),
    ).toContain(INVOLVEMENT_WORDS.setLine('hands_off', 'Acme').replace('>', '&gt;'));
  });

  it('an older runner without the route, or nothing to ask, leaves the app as before', async () => {
    const old = setup({ involvement: { status: 404, body: {} } });
    await old.c.refresh();
    expect(old.c.get().involvement.state).toBe('unknown');
    const none = setup({ involvement: { status: 200, body: { state: 'none' } } });
    await none.c.refresh();
    expect(none.c.get().involvement.state).toBe('unknown');
    expect(none.c.get().view.connected).toBe(old.c.get().view.connected);
  });

  it('the view of a report: ask, saving, set, and dismissed only for the asked organization', () => {
    const ask = { state: 'ask' as const, orgId: ORG, orgName: 'Acme', level: 'check_ins' as const };
    expect(involvementViewOf(ask).state).toBe('choose');
    expect(involvementViewOf(ask, ORG).state).toBe('dismissed');
    expect(involvementViewOf(ask, 'other').state).toBe('choose');
    expect(involvementViewOf({ ...ask, state: 'saving' }, ORG).state).toBe('saving');
    expect(involvementViewOf({ ...ask, state: 'set' }, ORG).state).toBe('set');
  });
});

describe('the involvement block', () => {
  const view = { state: 'choose' as const, orgId: ORG, orgName: 'Acme', level: 'check_ins' as const };
  const html = (v = view) =>
    renderToStaticMarkup(
      createElement(InvolvementChoice, { view: v, onChoose: () => {}, onNotNow: () => {} }),
    );

  it('shows the question, the three levels with Check-ins preselected, Always yours and Not now', () => {
    const h = html();
    expect(h).toContain(INVOLVEMENT_WORDS.question);
    for (const l of ['hands_off', 'check_ins', 'hands_on'] as const)
      expect(h).toContain(INVOLVEMENT_WORDS.levels[l].title);
    expect(h).toContain(INVOLVEMENT_WORDS.mostStartHere);
    expect(h).toContain(INVOLVEMENT_WORDS.alwaysYours);
    expect(h).toContain(INVOLVEMENT_WORDS.notNow);
    // only Check-ins is pressed when it opens
    expect(h.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(h.indexOf('aria-pressed="true"')).toBeGreaterThan(
      h.indexOf(INVOLVEMENT_WORDS.levels.hands_off.title),
    );
  });

  it('says it is saving while the answer is on its way', () => {
    expect(html({ ...view, state: 'saving' } as never)).toContain(involvementWords.saving);
    expect(html()).not.toContain(involvementWords.saving);
  });

  it('renders nothing while there is nothing to ask', () => {
    expect(html({ state: 'unknown' } as never)).toBe('');
    expect(html({ state: 'dismissed', orgId: ORG } as never)).toBe('');
  });
});

describe('the DevOps offer on this computer (GW2-07 8.1)', () => {
  const ask = { state: 'ask' as const, orgId: ORG, orgName: 'Acme', level: 'check_ins' as const };
  const ROW = { id: 'devopsRequests', n: '2', label: 'DevOps requests', value: 'Ask me first' };
  const choose = { state: 'choose' as const, orgId: ORG, orgName: 'Acme', level: 'check_ins' as const };
  const html = (v: Parameters<typeof InvolvementChoice>[0]['view'], os = 'win32') =>
    renderToStaticMarkup(
      createElement(InvolvementChoice, { view: v, os, onChoose: () => {}, onNotNow: () => {} }),
    );

  it('the view carries the offer and its rows only while it is open', () => {
    expect(involvementViewOf({ ...ask, devopsOffer: 'offer', rows: [ROW] })).toMatchObject({
      state: 'choose',
      devopsOffer: 'offer',
      rows: [ROW],
    });
    expect(involvementViewOf({ ...ask, devopsOffer: 'strict', rows: [ROW] })).not.toHaveProperty('rows');
    expect(involvementViewOf(ask)).not.toHaveProperty('devopsOffer');
  });

  it('shows the callout only for Hands-off and Check-ins with switch 7 at Ada decides', () => {
    expect(devopsOfferShown('offer', 'check_ins')).toBe('offer');
    expect(devopsOfferShown('offer', 'hands_off')).toBe('offer');
    expect(devopsOfferShown('offer', 'hands_on')).toBeNull();
    expect(devopsOfferShown('offer', 'check_ins', { devops_outside: 'owner' })).toBeNull();
    expect(devopsOfferShown('strict', 'check_ins')).toBe('strict');
    expect(devopsOfferShown('strict', 'hands_on')).toBeNull();
    expect(devopsOfferShown(undefined, 'check_ins')).toBeNull();
  });

  it('draws the inv-01 callout with the computer noun and the 12-settings link', () => {
    const h = html({ ...choose, devopsOffer: 'offer', rows: [ROW] });
    expect(h).toContain('DevOps on this PC starts what the website asks without asking you');
    expect(h).toContain('See the 12 settings behind this choice');
    expect(html({ ...choose, devopsOffer: 'offer' }, 'linux')).toContain('DevOps on this computer starts');
    expect(computerNoun('darwin')).toBe('this computer');
  });

  it('draws the inv-01s note for Strict and nothing without an offer', () => {
    const h = html({ ...choose, devopsOffer: 'strict' });
    expect(h).toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote);
    expect(h).not.toContain('starts what the website asks');
    expect(html(choose)).not.toContain('devops-offer');
  });

  it('the controller sends devopsRequests as clicked and keeps a note when the accept came too late', async () => {
    const t = setup({
      involvement: { status: 200, body: { ...ask, devopsOffer: 'offer', rows: [ROW] } },
      choose: { status: 202, body: { state: 'saving', level: 'check_ins', devopsOffer: 'closed' } },
    });
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'check_ins', devopsRequests: 'auto' });
    expect(t.posts).toEqual([{ level: 'check_ins', devopsRequests: 'auto', orgId: ORG }]);
    expect(t.c.get().devopsTooLate).toBe(true);
  });

  it('an answer without the field sends none and shows no note', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.chooseInvolvement({ level: 'hands_on' });
    expect(t.posts).toEqual([{ level: 'hands_on', orgId: ORG }]);
    expect(t.c.get().devopsTooLate).toBe(false);
  });
});

describe("the CEO's name the organization chose", () => {
  const ask = { state: 'ask' as const, orgId: ORG, orgName: 'Acme', level: 'check_ins' as const };
  const html = (v: Parameters<typeof InvolvementChoice>[0]['view']) =>
    renderToStaticMarkup(
      createElement(InvolvementChoice, { view: v, onChoose: () => {}, onNotNow: () => {} }),
    );
  const choose = (extra: Record<string, unknown> = {}) =>
    involvementViewOf(AppInvolvementSchema.parse({ ...ask, ...extra }));

  it('the involvement step says Max where it said Ada', () => {
    const h = html(choose({ ceoName: 'Max', devopsOffer: 'strict' }));
    expect(h).toContain('Settings &gt; Max');
    expect(h).toContain('Max asks you first about the kinds');
    expect(h).toContain('hand them to Max');
    expect(h).toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote.replace('Ada', 'Max'));
    expect(h).not.toMatch(/\bAda\b/);
  });

  it('says Ada exactly as before without a name (an older runner)', () => {
    const h = html(choose({ devopsOffer: 'strict' }));
    expect(h).toContain(INVOLVEMENT_WORDS.subline.replace('>', '&gt;'));
    expect(h).toContain(INVOLVEMENT_WORDS.levels.check_ins.line);
    expect(h).toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote);
  });

  it('the set line names the CEO, never the organization', () => {
    const set = involvementViewOf({ ...ask, state: 'set', orgName: 'Ada Labs', ceoName: 'Max' });
    expect(involvementSetLine(set as never)).toBe(
      'Involvement: Check-ins (set for Ada Labs). Change in Settings > Max.',
    );
    expect(involvementSetLine({ level: 'check_ins', orgName: 'Acme' })).toBe(
      INVOLVEMENT_WORDS.setLine('check_ins', 'Acme'),
    );
  });

  it('the failure text names the CEO, the runner detail is never renamed', () => {
    expect(involvementFailure('closed', undefined, 'Max')).toBe(
      'This question was already answered. Change it in Settings > Max.',
    );
    expect(involvementFailure('closed')).toBe(
      'This question was already answered. Change it in Settings > Ada.',
    );
    expect(involvementFailure('other', 'Ada Labs refused', 'Max')).toBe('Ada Labs refused');
  });

  it('a bad name from the runner drops only the name; an older app ignores the field', () => {
    const r = AppInvolvementSchema.parse({ ...ask, ceoName: 'x'.repeat(201) });
    expect(r.orgName).toBe('Acme');
    expect(r.ceoName).toBeUndefined();
    const older = AppInvolvementSchema.omit({ ceoName: true }).safeParse({ ...ask, ceoName: 'Max' });
    expect(older.success && !('ceoName' in older.data)).toBe(true);
  });

  it('the controller keeps the name while saving and after a refusal', async () => {
    const t = setup({
      involvement: { status: 200, body: { ...ask, ceoName: 'Max' } },
      choose: { status: 409, body: { reason: 'closed' } },
    });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ state: 'choose', ceoName: 'Max' });
    await t.c.chooseInvolvement({ level: 'hands_off' });
    expect(t.c.get().involvement).toMatchObject({
      state: 'failed',
      ceoName: 'Max',
      detail: 'This question was already answered. Change it in Settings > Max.',
    });
  });

  it('a rename, a cleared name and another organization show on the next report', async () => {
    const t = setup({ involvement: { status: 200, body: { ...ask, ceoName: 'Max' } } });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ ceoName: 'Max' });
    t.set({ status: 200, body: { ...ask, ceoName: 'Rex' } });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ ceoName: 'Rex' });
    t.set({ status: 200, body: ask });
    await t.c.refresh();
    expect(t.c.get().involvement).not.toHaveProperty('ceoName');
    expect(html(t.c.get().involvement)).toContain('Settings &gt; Ada');
    const OTHER = '22222222-2222-4222-8222-222222222222';
    t.set({ status: 200, body: { ...ask, orgId: OTHER, orgName: 'Beta', ceoName: 'Cora' } });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({ orgId: OTHER, ceoName: 'Cora' });
    expect(html(t.c.get().involvement)).not.toContain('Max');
  });
});
