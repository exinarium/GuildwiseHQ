import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import type { ControllerState } from '../../apps/desktop/src/core/controller.ts';
import type { CheckLine, StepLine } from '../../apps/desktop/src/core/setup-steps.ts';
import { E2E_DIR, ROOT } from '../support/env.ts';

// GWP-913: the look of the desktop setup window (dist/renderer) at 460 x 640, light and dark: title alignment, no
// sideways overflow, the marks, reduced motion, local-only requests, contrast and keyboard focus. A fixed state is
// pushed through a fake bridge; nothing here talks to the app.
const RENDERER = join(ROOT, 'apps/desktop/dist/renderer');
const SHOTS = process.env.LOOK_SHOTS ?? join(E2E_DIR, 'desktop-look');
let server: Server;
let origin = '';

const LABEL: Record<string, string> = {
  ok: 'Done',
  running: 'Running',
  waiting: 'Waiting',
  failed: 'Failed',
  warning: 'Needs a look',
};

function chk(
  id: string,
  title: string,
  state: CheckLine['state'],
  extra: Partial<CheckLine> = {},
): CheckLine {
  return {
    id,
    title,
    detail: `${title} sentence that is long enough to wrap onto a second line in a narrow window.`,
    state,
    stateLabel: LABEL[state] ?? state,
    ...extra,
  };
}

function stepOf(
  id: string,
  title: string,
  state: CheckLine['state'],
  extra: Partial<StepLine> = {},
): StepLine {
  return {
    ...chk(id, title, state),
    step: id as StepLine['step'],
    sentence: `About ${title}.`,
    open: false,
    checks: [],
    ...extra,
  };
}

function makeState(): ControllerState {
  const steps: StepLine[] = [
    stepOf('system', 'First step', 'ok'),
    stepOf('user', 'Second step', 'running'),
    stepOf('sandbox', 'Third step', 'warning'),
    stepOf('tools', 'Fourth step', 'failed', {
      open: true,
      checks: [
        chk('a', 'A failed check', 'failed', {
          button: 'fix',
          callout: { title: 'It did not work', body: 'Try again.' },
        }),
        chk('b', 'A good check', 'ok'),
      ],
    }),
    stepOf('connect', 'Fifth step', 'waiting'),
  ];
  return {
    phase: 'ready',
    service: { state: 'running' },
    checks: null,
    status: null,
    memory: { results: {}, refused: [], inFlight: [] },
    view: { steps, more: [], moreOpen: false, fixAll: false, connected: false },
    banner: null,
    busy: false,
    install: null,
    link: null,
    passkey: { state: 'empty' },
    safety: { state: 'unknown' },
    involvement: { state: 'unknown' },
    devopsTooLate: false,
    windows: null,
  } as unknown as ControllerState;
}

async function open(page: Page, scheme: 'light' | 'dark', reduced = false): Promise<string[]> {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await page.setViewportSize({ width: 460, height: 640 });
  const state = makeState();
  await page.addInitScript((s) => {
    Object.assign(window, {
      guildwise: {
        getState: async () => ({
          state: s,
          os: 'linux',
          defaultServer: 'http://localhost',
          version: '0.0.0',
        }),
        subscribe: () => () => undefined,
        fix: async () => undefined,
        runner: async () => undefined,
        install: async () => undefined,
        pair: async () => undefined,
        refresh: async () => undefined,
      },
    });
  }, state);
  await page.goto(`${origin}/index.html`);
  await expect(page.locator('li.step').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return requests;
}

test.beforeAll(async () => {
  test.skip(
    !existsSync(join(RENDERER, 'index.html')),
    'apps/desktop is not built (pnpm -C apps/desktop build)',
  );
  mkdirSync(SHOTS, { recursive: true });
  server = createServer((req, res) => {
    const file = normalize(join(RENDERER, (req.url ?? '/').split('?')[0] ?? '/'));
    if (!file.startsWith(RENDERER) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const type =
      {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2',
      }[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise((r) => server?.close(r));
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(scheme, () => {
    test('titles share one left edge and the page does not scroll sideways', async ({ page }) => {
      const requests = await open(page, scheme);
      const xs = await page.$$eval('ul.steps > li.step > details > summary > .title', (els) =>
        els.map((e) => e.getBoundingClientRect().left),
      );
      expect(xs.length).toBe(5);
      for (const x of xs) expect(Math.abs(x - (xs[0] as number))).toBeLessThanOrEqual(0.5);
      const o = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
      }));
      expect(o.sw).toBeLessThanOrEqual(o.cw);
      // the title is above its sentence
      const t = await page.locator('li.step').first().locator('.title').boundingBox();
      const d = await page.locator('li.step').first().locator('.detail').first().boundingBox();
      expect((d?.y ?? 0) >= (t?.y ?? 0) + (t?.height ?? 0) - 1).toBe(true);
      // local resources only, Geist loaded
      for (const u of requests) expect(u.startsWith(origin) || u.startsWith('data:')).toBe(true);
      expect(await page.evaluate(() => document.fonts.check('14px "Geist Variable"'))).toBe(true);
      await page.screenshot({ path: join(SHOTS, `steps-${scheme}.png`), fullPage: true });
      await page.setViewportSize({ width: 1000, height: 800 });
      await page.screenshot({ path: join(SHOTS, `steps-large-${scheme}.png`) });
    });

    test('marks are 24px circles and the running ring stops under reduced motion', async ({ page }) => {
      await open(page, scheme);
      const mark = page.locator('ul.steps > li.step > details > summary > .icon').first();
      const box = await mark.boundingBox();
      expect(Math.round(box?.width ?? 0)).toBe(24);
      expect(Math.round(box?.height ?? 0)).toBe(24);
      expect(await mark.evaluate((e) => getComputedStyle(e).borderRadius)).toMatch(/50%|12px/);
      const running = page
        .locator('li.line-running > details > summary > .icon, li.line-running > .icon')
        .first();
      expect(await running.evaluate((e) => getComputedStyle(e).animationName)).not.toBe('none');
      const p2 = await page.context().newPage();
      await open(p2, scheme, true);
      const still = p2
        .locator('li.line-running > details > summary > .icon, li.line-running > .icon')
        .first();
      expect(await still.evaluate((e) => getComputedStyle(e).animationName)).toBe('none');
      await p2.close();
    });

    test('no serious accessibility violations and every control shows focus', async ({ page }) => {
      await open(page, scheme);
      const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual([]);
      const controls = await page.locator('button, input, summary').count();
      expect(controls).toBeGreaterThan(0);
      for (let i = 0; i < controls; i++) {
        await page.keyboard.press('Tab');
        const shown = await page.evaluate(() => {
          const s = getComputedStyle(document.activeElement as Element);
          return s.outlineStyle !== 'none' || s.boxShadow !== 'none';
        });
        expect(shown).toBe(true);
      }
    });
  });
}
