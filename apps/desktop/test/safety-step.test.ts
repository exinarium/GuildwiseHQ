import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppChecks, AppStatus, PreflightCheck } from '@aom/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AppApiClient, type Fetch } from '../src/core/app-api-client.ts';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import { type AppSafety, safetyWords } from '../src/core/safety-step.ts';
import { SafetyChoice } from '../src/renderer/SafetyChoice.tsx';

const rec = (id: string, state: PreflightCheck['state']): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
});
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: true,
  computerName: 'desk',
  organizations: [{ name: 'Acme', connected: true }],
};
const CHECKS: AppChecks = {
  report: { version: 1, checks: [rec('sandbox', 'ok'), rec('approval-passkey', 'needs_you')] },
  fixes: {},
};
const ROWS = Array.from({ length: 12 }, (_, i) => ({
  id: `r${i}`,
  n: String(i),
  label: `Setting ${i}`,
  value: 'v',
}));
const OPEN: AppSafety = {
  choiceOpen: true,
  paired: true,
  preset: 'strict',
  rows: ROWS,
  preview: {
    balanced: ROWS.map((r) => ({ ...r, value: 'B' })),
    strict: ROWS.map((r) => ({ ...r, value: 'S' })),
  },
  canChange: 'terminal',
};
const LINK = { version: 1 as const, port: 47711, token: 'T'.repeat(40), instance: null };

function setup(
  o: { safety?: { status: number; body: unknown }; choose?: { status: number; body: unknown } } = {},
) {
  let safety = o.safety ?? { status: 200, body: OPEN };
  const posts: unknown[] = [];
  const fetch: Fetch = async (url, init) => {
    let r: { status: number; body: unknown } = { status: 404, body: {} };
    if (url.endsWith('/app/v1/status')) r = { status: 200, body: STATUS };
    else if (url.endsWith('/app/v1/checks')) r = { status: 200, body: CHECKS };
    else if (url.endsWith('/app/v1/safety')) r = safety;
    else if (init.method === 'POST' && url.endsWith('/app/v1/safety/choose')) {
      posts.push(JSON.parse(init.body ?? '{}'));
      r = o.choose ?? { status: 200, body: { preset: 'strict', rows: ROWS } };
      if (r.status === 200) safety = { status: 200, body: { ...OPEN, choiceOpen: false } };
    }
    return { status: r.status, json: async () => r.body };
  };
  const client = new AppApiClient(LINK, fetch);
  const deps: ControllerDeps = {
    os: 'linux',
    adminTool: 'x',
    elevate: vi.fn(),
    readService: vi.fn(async () => ({ state: 'running' as const })),
    api: () => client,
    prepareInstall: vi.fn(),
    readProgress: vi.fn(),
    openUrl: vi.fn(),
    sleep: async () => {},
  };
  const c = new Controller(deps);
  const line = (step: string) => c.get().view.steps.find((s) => s.step === step);
  return { c, posts, line };
}

describe('A6: the safety line of the app', () => {
  it('asks for the choice while it is open: nothing chosen, not connected, the passkey line waits', async () => {
    const t = setup();
    await t.c.refresh();
    expect(t.c.get().safety.state).toBe('choose');
    expect(t.line('safety')?.state).toBe('needs_you');
    expect(t.line('passkey')?.state).toBe('waiting');
    expect(t.line('passkey')?.button).toBeUndefined();
    expect(t.c.get().view.connected).toBe(false);
    expect(t.posts).toEqual([]);
  });

  it('sends only the clicked preset and shows it as done', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.chooseSafety('strict');
    expect(t.posts).toEqual([{ preset: 'strict' }]);
    expect(t.line('safety')?.state).toBe('ok');
    expect(t.line('safety')?.detail).toBe('Strict');
  });

  it('a refused choice shows the failed state and nothing changed', async () => {
    const t = setup({ choose: { status: 409, body: { reason: 'closed' } } });
    await t.c.refresh();
    await t.c.chooseSafety('balanced');
    expect(t.c.get().safety.state).toBe('failed');
    expect(t.line('safety')?.state).toBe('failed');
    expect(t.line('safety')?.callout?.title).toBe(safetyWords.failedTitle);
    expect(t.line('safety')?.callout?.body).toContain('Nothing changed on this computer.');
  });

  it('waits for pairing before the choice is offered', async () => {
    const t = setup({ safety: { status: 200, body: { ...OPEN, paired: false, preview: undefined } } });
    await t.c.refresh();
    expect(t.line('safety')?.state).toBe('waiting');
    expect(t.line('safety')?.detail).toBe(safetyWords.waitingPairing);
  });

  it('an older runner without the safety route keeps the line as before', async () => {
    const t = setup({ safety: { status: 404, body: {} } });
    await t.c.refresh();
    expect(t.c.get().safety.state).toBe('unknown');
  });

  it('a closed choice shows the preset the computer has', async () => {
    const t = setup({ safety: { status: 200, body: { ...OPEN, choiceOpen: false, preset: 'balanced' } } });
    await t.c.refresh();
    expect(t.line('safety')?.state).toBe('ok');
    expect(t.line('safety')?.detail).toBe('Balanced');
  });
});

describe('A6: the choice block (fr-06)', () => {
  it('two presets, none selected, no focus taken, Continue disabled until a click', () => {
    const html = renderToStaticMarkup(
      createElement(SafetyChoice, { view: { state: 'choose', safety: OPEN }, onChoose: () => {} }),
    );
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(html).not.toContain('aria-pressed="true"');
    expect(html).not.toContain('autofocus');
    expect(html).toContain('Balanced');
    expect(html).toContain('Most people choose this');
    expect(html).toContain('Strict');
    expect(html).toContain('See the 12 settings behind this choice');
    expect(html).toMatch(/<button type="button" class="primary" disabled="">Continue<\/button>/);
    expect(html).not.toMatch(/I accept|type the sentence/i);
  });

  it('the stylesheet shows the clicked preset as chosen and puts the 12 settings over the window', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'app.css'), 'utf8');
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
    };
    // only aria-pressed="true" looks chosen: the plain option has no brand colour, the pressed one has
    expect(rule('.safety-option')).not.toContain('var(--brand)');
    expect(rule('.safety-option[aria-pressed="true"]')).toContain('border-color: var(--brand)');
    expect(rule('.safety-option[aria-pressed="true"]')).toContain('background: var(--brand-soft)');
    expect(rule('.safety-option[aria-pressed="true"] .rad')).toContain('var(--brand)');
    // the dialog sits on a fixed scrim over the window, not inline in the step
    expect(rule('.scrim')).toContain('position: fixed');
    expect(rule('.scrim')).toContain('inset: 0');
    expect(rule('.modal')).toContain('background: var(--surface)');
    expect(rule('.modal th.chosen')).toContain('var(--brand');
    expect(rule('.safety-choice > button.primary:disabled')).toContain('cursor: not-allowed');
  });

  it('renders nothing once the choice is done', () => {
    const html = renderToStaticMarkup(
      createElement(SafetyChoice, { view: { state: 'done', preset: 'strict' }, onChoose: () => {} }),
    );
    expect(html).toBe('');
  });
});
