import { type AppChecks, type AppStatus, INVOLVEMENT_WORDS } from '@aom/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AppApiClient, type Fetch } from '../src/core/app-api-client.ts';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import {
  type InvolvementStepView,
  involvementViewOf,
  laterOfferShown,
  withInvolvement,
} from '../src/core/involvement-step.ts';
import type { SetupView } from '../src/core/setup-steps.ts';
import { InvolvementChoice } from '../src/renderer/InvolvementChoice.tsx';

/** "Start without asking" for DevOps on a later computer: the offer under the set line (GWP-569). */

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
const ROW = { id: 'devopsRequests', n: '2', label: 'DevOps requests', value: 'Ask me first' };
const SET = { state: 'set' as const, orgId: ORG, orgName: 'Acme' };

function setup(o: { involvement: unknown; answer?: { status: number; body: unknown } }) {
  let involvement: unknown = o.involvement;
  const posts: { url: string; body: unknown }[] = [];
  const fetch: Fetch = async (url, init) => {
    let r: { status: number; body: unknown } = { status: 404, body: {} };
    if (url.endsWith('/app/v1/status')) r = { status: 200, body: STATUS };
    else if (url.endsWith('/app/v1/checks?states=2')) r = { status: 200, body: CHECKS };
    else if (url.endsWith('/app/v1/involvement')) r = { status: 200, body: involvement };
    else if (init.method === 'POST') {
      posts.push({ url: url.slice(url.indexOf('/app/v1/')), body: JSON.parse(init.body ?? '{}') });
      if (url.endsWith('/app/v1/involvement/devops-offer'))
        r = o.answer ?? { status: 200, body: { devopsOffer: 'auto' } };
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
  return { c: new Controller(deps), posts, set: (b: unknown) => (involvement = b) };
}

const html = (view: InvolvementStepView, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(InvolvementChoice, { view, os: 'linux', onChoose: () => {}, onNotNow: () => {}, ...extra }),
  );

describe('the view of a later computer', () => {
  it.each(['hands_off', 'check_ins'] as const)('%s: the set view carries the offer and its rows', (level) => {
    const v = involvementViewOf({ ...SET, level, devopsOffer: 'offer', rows: [ROW] });
    expect(v).toEqual({ ...SET, level, devopsOffer: 'offer', rows: [ROW] });
    expect(laterOfferShown(v)).toBe(true);
  });

  it('is not shown for Hands-on, without the field, or for a strict report', () => {
    expect(laterOfferShown(involvementViewOf({ ...SET, level: 'hands_on', devopsOffer: 'offer' }))).toBe(
      false,
    );
    expect(laterOfferShown(involvementViewOf({ ...SET, level: 'check_ins' }))).toBe(false);
    const strict = involvementViewOf({ ...SET, level: 'check_ins', devopsOffer: 'strict', rows: [ROW] });
    expect(strict).toEqual({ ...SET, level: 'check_ins' });
    expect(laterOfferShown(strict)).toBe(false);
  });

  it('keeps the app off the connected screen only while the offer is shown', () => {
    const view = { connected: true } as SetupView;
    expect(withInvolvement(view, { ...SET, level: 'hands_off', devopsOffer: 'offer' }).connected).toBe(false);
    expect(withInvolvement(view, { ...SET, level: 'hands_off' }).connected).toBe(true);
    expect(withInvolvement(view, { ...SET, level: 'hands_on', devopsOffer: 'offer' }).connected).toBe(true);
  });
});

describe('the offer under the set line', () => {
  it.each([
    ['hands_off', 'Hands-off'],
    ['check_ins', 'Check-ins'],
  ] as const)(
    '%s: the same callout, 12-settings link and default as the first computer, with one Continue',
    (level, title) => {
      const later = html({ ...SET, level, devopsOffer: 'offer', rows: [ROW] });
      expect(later).toContain('data-testid="involvement-set"');
      expect(later).toContain('data-testid="devops-offer"');
      expect(later).toContain(
        INVOLVEMENT_WORDS.devopsOffer
          .callout(INVOLVEMENT_WORDS.levels[level].title, 'this computer')
          .replaceAll("'", '&#x27;'),
      );
      expect(later).toContain(title);
      expect(later).toContain('See the 12 settings behind this choice');
      expect(later).toContain(`>${INVOLVEMENT_WORDS.continue}<`);
      expect(later).not.toContain(INVOLVEMENT_WORDS.notNow);
      expect(later).not.toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote);
      // the first computer's callout is the same markup
      const first = html({
        state: 'choose',
        orgId: ORG,
        orgName: 'Acme',
        level: 'check_ins',
        devopsOffer: 'offer',
      });
      const callout = (h: string) =>
        h.slice(h.indexOf('<div class="callout" data-testid="devops-offer">')).split('</div>')[0];
      if (level === 'check_ins') expect(callout(later)).toBe(callout(first));
    },
  );

  it('shows only the set line for other levels and without an offer', () => {
    for (const v of [
      { ...SET, level: 'hands_on' as const, devopsOffer: 'offer' as const },
      { ...SET, level: 'hands_off' as const },
    ]) {
      const h = html(v);
      expect(h).toContain('data-testid="involvement-set"');
      expect(h).not.toContain('devops-offer');
    }
  });

  it('shows a refused answer with its reason', () => {
    const h = html({
      ...SET,
      level: 'hands_off',
      devopsOffer: 'offer',
      detail: 'DevOps cannot start without asking at this level.',
    });
    expect(h).toContain('Your choice was not saved.');
    expect(h).toContain('DevOps cannot start without asking at this level.');
  });
});

describe('the controller on a later computer', () => {
  it('sends only the row-2 value to the runner, never to involvement/choose, and refreshes', async () => {
    const t = setup({ involvement: { ...SET, level: 'check_ins', devopsOffer: 'offer', rows: [ROW] } });
    await t.c.refresh();
    expect(t.c.get().view.connected).toBe(false);
    t.set({ ...SET, level: 'check_ins' });
    await t.c.answerDevopsOffer('auto');
    expect(t.posts).toEqual([{ url: '/app/v1/involvement/devops-offer', body: { devopsRequests: 'auto' } }]);
    expect(t.c.get().devopsTooLate).toBe(false);
    await t.c.refresh();
    expect(laterOfferShown(t.c.get().involvement)).toBe(false);
  });

  it('an accept that came too late keeps the note; a decline never shows it', async () => {
    const late = setup({
      involvement: { ...SET, level: 'hands_off', devopsOffer: 'offer', rows: [ROW] },
      answer: { status: 200, body: { devopsOffer: 'closed' } },
    });
    await late.c.refresh();
    await late.c.answerDevopsOffer('auto');
    expect(late.c.get().devopsTooLate).toBe(true);
    const no = setup({
      involvement: { ...SET, level: 'hands_off', devopsOffer: 'offer', rows: [ROW] },
      answer: { status: 200, body: { devopsOffer: 'closed' } },
    });
    await no.c.refresh();
    await no.c.answerDevopsOffer('ask');
    expect(no.posts).toEqual([{ url: '/app/v1/involvement/devops-offer', body: { devopsRequests: 'ask' } }]);
    expect(no.c.get().devopsTooLate).toBe(false);
  });

  it('sends nothing when the offer is not shown (no offer, Hands-on, or the first computer question)', async () => {
    for (const involvement of [
      { ...SET, level: 'hands_off' },
      { ...SET, level: 'hands_on', devopsOffer: 'offer' },
      { state: 'ask', orgId: ORG, orgName: 'Acme', level: 'check_ins', devopsOffer: 'offer', rows: [ROW] },
    ]) {
      const t = setup({ involvement });
      await t.c.refresh();
      await t.c.answerDevopsOffer('auto');
      expect(t.posts).toEqual([]);
    }
  });

  it('a refused answer shows its reason, which stays while the offer is open', async () => {
    const t = setup({
      involvement: { ...SET, level: 'hands_off', devopsOffer: 'offer', rows: [ROW] },
      answer: { status: 400, body: { reason: 'devops_offer_not_for_level' } },
    });
    await t.c.refresh();
    await t.c.answerDevopsOffer('auto');
    expect(t.c.get().involvement).toMatchObject({
      state: 'set',
      detail: 'DevOps cannot start without asking at this level.',
    });
    await t.c.refresh();
    expect(t.c.get().involvement).toMatchObject({
      detail: 'DevOps cannot start without asking at this level.',
    });
  });

  it('an older runner without the route answers not saved', async () => {
    const t = setup({
      involvement: { ...SET, level: 'hands_off', devopsOffer: 'offer', rows: [ROW] },
      answer: { status: 404, body: {} },
    });
    await t.c.refresh();
    await t.c.answerDevopsOffer('auto');
    expect(t.c.get().involvement).toMatchObject({ state: 'set', detail: INVOLVEMENT_WORDS.failed });
  });
});
